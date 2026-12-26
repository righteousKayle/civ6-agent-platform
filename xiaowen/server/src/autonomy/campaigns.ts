import { randomInt, randomUUID } from 'node:crypto'
import { pool, queryAll, queryOne } from '../db.js'
import { updateRuntime } from '../agentGraph.js'
import {
  checkpoint,
  performanceAt,
  play,
  validateRestore,
  type Branch,
  type Checkpoint,
  type GameEnd,
  type GameIO,
  type Focus,
} from './game.js'
import { liveAdapter, type SessionAdapter } from './bridge.js'
import { bindGame, endGame, event, liveIO, type Scheduled } from './live.js'
import {
  baseline,
  completed,
  deityGate,
  evaluate,
  fit,
  preference,
  report,
  rankValue,
  type Comparison,
  type GameResult,
  type Model,
  type Preference,
} from './model.js'
import { initialMemory, type Choice } from './policy.js'
import { scopeFor, verifyOpening, type Settings } from './settings.js'

const shortId = () => randomUUID().replaceAll('-', '').slice(0, 20)
type Played = { end: GameEnd; result: GameResult; opening?: Checkpoint }
export interface Driver {
  adapter: SessionAdapter
  io: (g: Scheduled, c: Settings, adapter: SessionAdapter, cancelled: () => boolean) => GameIO
}

export async function stable(scope: string): Promise<Model> {
  const record = await queryOne<{ model: Model }>(
    "SELECT model FROM autonomy_models WHERE scope=$1 AND state='stable'",
    [scope],
  )
  return record?.model ?? baseline
}

async function replace(scope: string, oldId: string, newId: string, rollback: boolean) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope])
    const {
      rows: [current],
    } = await client.query("SELECT id,parent FROM autonomy_models WHERE scope=$1 AND state='stable' FOR UPDATE", [
      scope,
    ])
    if ((current?.id ?? baseline.version) !== oldId || (rollback && current?.parent !== newId))
      throw new Error('稳定版本已变化')
    await client.query('UPDATE autonomy_models SET state=$2 WHERE id=$1', [
      oldId,
      rollback ? 'rolled_back' : 'archived',
    ])
    if (newId !== baseline.version) {
      const updated = await client.query(
        `UPDATE autonomy_models SET state='stable' WHERE id=$1 AND scope=$2
        AND state=$3 AND ($4 OR parent=$5)`,
        [newId, scope, rollback ? 'archived' : 'candidate', rollback, oldId],
      )
      if (!updated.rowCount) throw new Error('找不到匹配的候选版本')
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}
export async function rollback(id: string) {
  const row = await queryOne<{ scope: string; parent: string; campaign: string }>(
    "SELECT scope,parent,campaign FROM autonomy_models WHERE id=$1 AND state='stable'",
    [id],
  )
  if (!row) throw new Error('该版本已不是当前稳定版')
  await replace(row.scope, id, row.parent, true)
  await event(row.campaign, 'rollback', { from: id, to: row.parent })
  return row.parent
}

export function schedule(
  campaign: string,
  round: number,
  first: number,
  n: number,
  role: Scheduled['role'],
  model: Model,
  peer?: Model,
): Scheduled[] {
  const rows: Scheduled[] = []
  const add = (seed: number, arm: Scheduled['role'], version: string) => {
    rows.push({ id: 'xw-' + shortId(), campaign, seq: first + rows.length, round, seed, role: arm, version })
  }
  for (let i = 0; i < n; i++) {
    const seed = randomInt(1, 2147483645)
    if (role === 'control' && peer && i % 2 === 1) add(seed, 'candidate', peer.version)
    add(seed, role, model.version)
    if (role === 'train') add(seed, 'alternative', model.version)
    if (role === 'control' && peer && i % 2 === 0) add(seed, 'candidate', peer.version)
  }
  return rows
}

async function register(rows: Scheduled[]) {
  await pool.query(
    `INSERT INTO autonomy_games(id,campaign,seq,round,seed,role,version)
    SELECT id,campaign,seq,round,seed,role,version FROM jsonb_to_recordset($1) AS g(
      id text,campaign text,seq int,round int,seed int,role text,version text)`,
    [JSON.stringify(rows)],
  )
}

type Example = { sample: Preference; choices: [Choice, Choice]; ordinal: number }
export function replay(model: Model, examples: Example[]) {
  let loss = 0
  const actions: string[] = []
  for (const {
    sample,
    choices: [left, right],
  } of examples) {
    const diff =
      rankValue(model, left.prior, left.x, left.code) - rankValue(model, right.prior, right.x, right.code)
    const preferredLeft = JSON.stringify(left.x) === JSON.stringify(sample.preferred)
    loss += Math.log1p(Math.exp(preferredLeft ? -diff : diff))
    actions.push(diff > 0 || (diff === 0 && left.key.localeCompare(right.key) < 0) ? left.key : right.key)
  }
  return { loss: loss / examples.length, actions }
}

async function train(scope: string, campaign: string, parent: Model, added: number) {
  // Assign once, oldest first. A holdout must not move into the gradient set next round.
  const data = await queryAll<Example>(
    `SELECT sample,evidence->'choices' AS choices,
      (row_number() OVER (ORDER BY created_at,identity))::int AS ordinal FROM autonomy_preferences
    WHERE scope=$1 ORDER BY created_at DESC,identity DESC LIMIT 1000`,
    [scope],
  )
  const holdout = data.filter((d) => d.ordinal % 5 === 4)
  const training = data.filter((d) => d.ordinal % 5 !== 4).map((d) => d.sample)
  const model = added > 0 && holdout.length ? fit(parent, training, 'rank-' + shortId()) : null
  if (!model) {
    await event(campaign, 'insufficient', {
      maps: data.length,
      added,
      reason: added ? '至少需要四张有明确偏好的独立地图' : '本轮未产生新偏好，跳过重复训练',
    })
    return null
  }
  const old = replay(parent, holdout),
    next = replay(model, holdout)
  const before = old.loss,
    after = next.loss
  const changed = old.actions.filter((a, i) => a !== next.actions[i]).length
  const pass = Number.isFinite(after) && after < before && changed > 0
  const evidence = {
    training: training.map((p) => p.map),
    holdout: holdout.map((d) => d.sample.map),
    before,
    after,
    changed,
  }
  await pool.query(
    `INSERT INTO autonomy_models(id,parent,scope,campaign,model,state,training)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [model.version, parent.version, scope, campaign, model, pass ? 'candidate' : 'rejected', evidence],
  )
  await event(campaign, 'fit', { version: model.version, maps: model.maps, before, after, pass, changed })
  return pass ? model : null
}

// Only development losses may inform collection. Do not mine the paired evaluation or final exam.
async function trainingFocus(scope: string) {
  const rows = await queryAll<{ reason: string }>(
    `SELECT g.reason FROM autonomy_games g
    JOIN autonomy_campaigns c ON c.id=g.campaign WHERE c.scope=$1 AND g.result='lost'
    AND g.role IN ('train','play') AND c.config->>'source'='new' ORDER BY g.ended_at DESC LIMIT 50`,
    [scope],
  )
  return chooseFocus(rows.map((r) => r.reason))
}
export function chooseFocus(losses: string[]) {
  const votes: Record<Focus, number> = { defence: 0, expansion: 0, science: 0, open: 0 }
  for (const loss of losses) {
    if (/被淘汰|失去城市|CONQUEST|DOMINATION/.test(loss)) votes.defence++
    else if (loss.includes('城市不足')) votes.expansion++
    else if (/SCIENCE|TECHNOLOGY/.test(loss)) votes.science++
    else votes.open++
  }
  const top = (Object.keys(votes) as Focus[]).sort((a, b) => votes[b] - votes[a])[0]
  return { focus: votes[top] >= 2 ? top : ('open' as Focus), votes }
}

export class Campaign {
  readonly scope: string
  private next = 1
  private driver: Driver
  private previous?: GameEnd
  constructor(
    readonly id: string,
    readonly config: Settings,
    private cancelled: () => boolean,
    driver?: Driver,
  ) {
    this.scope = scopeFor(config)
    this.driver = driver ?? { adapter: liveAdapter(cancelled), io: liveIO }
  }
  private check() {
    if (this.cancelled()) throw new Error('用户停止运行')
  }
  private async batch(round: number, n: number, role: Scheduled['role'], model: Model, peer?: Model) {
    this.check()
    const rows = schedule(this.id, round, this.next, n, role, model, peer)
    this.next += rows.length
    await register(rows)
    return rows
  }
  private async runGame(
    g: Scheduled,
    model: Model,
    options: {
      load?: Checkpoint
      saveOpening?: boolean
      alternative?: Branch
      trainAt?: number
      focus?: Focus
    } = {},
  ): Promise<Played> {
    this.check()
    if (this.previous) {
      if (!completed(this.previous)) throw new Error('上一局未正常结束，已保留现场')
      await this.driver.adapter.close(this.previous.final)
      this.previous = undefined
    }
    this.check()
    const c = this.config
    const deadline = Date.now() + c.minutes * 60_000
    await pool.query("UPDATE autonomy_games SET started_at=now(), result='running' WHERE id=$1", [g.id])
    await pool.query('UPDATE autonomy_campaigns SET detail=$2,updated_at=now() WHERE id=$1', [
      this.id,
      `第 ${g.seq} 局 · ${g.role} · ${g.version}`,
    ])
    const start = await this.driver.adapter.open(c, g.seed, options.load)
    this.check()
    if (options.load) validateRestore(start, options.load)
    if (!options.alternative && c.source !== 'current') verifyOpening(start, c)
    const identity = await bindGame(g, start, c, Boolean(options.load))
    const io = this.driver.io(g, c, this.driver.adapter, this.cancelled)
    let opening: Checkpoint | undefined
    if (options.saveOpening) {
      opening = checkpoint(start, initialMemory())
      await io.save(opening, 'opening')
    }
    const end = await play(
      start,
      {
        model,
        goal: c.goal,
        focus: options.focus,
        trainAt: options.trainAt,
        alternative: options.alternative,
        deadline,
        useAdvisor: c.useAdvisor,
        saveEvery: c.saveEvery,
        maxRecoveries: c.maxRecoveries,
        start: opening ?? options.load,
      },
      io,
    )
    await endGame(g, end)
    this.previous = end
    const result = {
      map: identity,
      version: model.version,
      result: end.result,
      difficulty: start.world.matchMeta?.difficulty_type ?? 'unknown',
      recovered: end.recovered,
      reason: end.reason,
    }
    await event(this.id, 'finish', result, g.id)
    if (!completed(result)) throw new Error(result.reason)
    return { end, result, opening }
  }
  private async learn(round: number, parent: Model) {
    const plan = await trainingFocus(this.scope)
    // Reserve periodic exploration rounds even when the same symptom keeps dominating.
    if (round % 3 === 0) plan.focus = 'open'
    await event(this.id, 'focus', { ...plan, round })
    let added = 0
    const rows = await this.batch(round, this.config.training, 'train', parent)
    for (let i = 0; i < rows.length; i += 2) {
      const a = rows[i],
        b = rows[i + 1]
      const first = await this.runGame(a, parent, {
        trainAt: 1 + ((i / 2 + round - 1) % 4) * 15,
        focus: plan.focus,
      })
      const branch = first.end.branch
      if (!branch?.verified || first.end.recovered) {
        await pool.query("UPDATE autonomy_games SET result='skipped',reason='没有可信的分支点' WHERE id=$1", [
          b.id,
        ])
        continue
      }
      const second = await this.runGame(b, parent, { load: branch.checkpoint, alternative: branch })
      const other = second.end.branch
      if (!other?.verified || second.end.recovered || !branch.horizon || !other.horizon) continue
      const [x, y] = branch.choices
      const outcomesDiffer = first.end.result !== second.end.result
      const left = outcomesDiffer ? performanceAtEnd(first.end) : branch.horizon
      const right = outcomesDiffer ? performanceAtEnd(second.end) : other.horizon
      const sample = preference(first.result.map, left, right, x.x, y.x)
      const evidence = { point: branch.checkpoint, choices: branch.choices, left, right }
      await event(
        this.id,
        'pair',
        { map: first.result.map, source: sample?.source ?? 'undetermined', left, right },
        a.id,
      )
      if (sample) {
        sample.action = x.code
        sample.priorDelta = sample.preferred === x.x ? x.prior - y.prior : y.prior - x.prior
        await pool.query(
          `INSERT INTO autonomy_preferences(identity,scope,game_a,game_b,sample,evidence)
        VALUES($1,$2,$3,$4,$5,$6)`,
          [sample.map, this.scope, a.id, b.id, sample, evidence],
        )
        added++
      }
    }
    this.check()
    return train(this.scope, this.id, parent, added)
  }
  // Transfer weights only. No lower-difficulty games count as evaluation or local training data.
  private async challenger(parent: Model) {
    const id = this.config.challenge
    const direct = await queryOne<{ model: Model }>(
      `SELECT model FROM autonomy_models
      WHERE scope=$1 AND parent=$2 AND state='candidate' AND evaluation IS NULL
      AND ($3='' OR id=$3 OR training->>'transfer'=$3)
      ORDER BY created_at DESC LIMIT 1`,
      [this.scope, parent.version, id],
    )
    if (direct) return direct.model
    if (!id) throw new Error('当前条件下没有通过筛选的候选模型')
    const source = await queryOne<{
      model: Model
      scope: string
      config: Settings
      training: Record<string, unknown>
    }>(
      `SELECT m.model,m.scope,c.config,m.training
      FROM autonomy_models m JOIN autonomy_campaigns c ON c.id=m.campaign
      WHERE m.id=$1 AND m.state='stable' AND NOT EXISTS (
        SELECT 1 FROM autonomy_models t WHERE t.scope=$2 AND t.training->>'transfer'=$1)`,
      [id, this.scope],
    )
    if (
      !source ||
      source.scope === this.scope ||
      scopeFor({ ...this.config, difficulty: source.config.difficulty }) !== source.scope
    )
      throw new Error('跨难度对照要求其他设置一致，来源为仍生效且未在目标条件下挑战过的稳定版')
    const model = { ...source.model, version: 'rank-' + shortId() }
    await pool.query(
      `INSERT INTO autonomy_models(id,parent,scope,campaign,model,state,training)
        VALUES($1,$2,$3,$4,$5,'candidate',$6)`,
      [model.version, parent.version, this.scope, this.id, model, { ...source.training, transfer: id }],
    )
    return model
  }
  private async compare(round: number, parent: Model, model: Model) {
    const attempts = await queryOne<{ n: number }>(
      'SELECT count(*)::int n FROM autonomy_models WHERE scope=$1 AND evaluation IS NOT NULL',
      [this.scope],
    )
    const attempt = (attempts?.n ?? 0) + 1
    const minimum = Math.ceil(-Math.log2(evaluate([], this.config.pairs, attempt).alpha))
    if (this.config.pairs < minimum)
      throw new Error(`本次对照至少需要 ${minimum} 张图才可能达标，请提高验证图数。候选模型已保留。`)
    // Charge the trial before the first opening. Interrupted runs cannot be retried as fresh evidence.
    const trial = await pool.query(
      `UPDATE autonomy_models SET state='testing',evaluation=$2
      WHERE id=$1 AND state='candidate' AND evaluation IS NULL`,
      [model.version, { campaign: this.id, attempt, planned: this.config.pairs, passed: false }],
    )
    if (!trial.rowCount) throw new Error('候选版本已评测或不可用')
    const rows = await this.batch(round, this.config.pairs, 'control', parent, model)
    const pairs: Comparison[] = []
    for (let i = 0; i < rows.length; i += 2) {
      const a = rows[i],
        b = rows[i + 1]
      const first = await this.runGame(a, a.role === 'control' ? parent : model, { saveOpening: true })
      const second = await this.runGame(b, b.role === 'control' ? parent : model, { load: first.opening })
      pairs.push(
        a.role === 'control'
          ? { stable: first.result, candidate: second.result }
          : { stable: second.result, candidate: first.result },
      )
    }
    this.check()
    const evaluation = evaluate(pairs, this.config.pairs, attempt)
    await pool.query(`UPDATE autonomy_models SET evaluation=$2,state=$3 WHERE id=$1`, [
      model.version,
      { ...evaluation, campaign: this.id, attempt, pairs },
      evaluation.passed ? 'candidate' : 'rejected',
    ])
    if (evaluation.passed) await replace(this.scope, parent.version, model.version, false)
    await event(this.id, 'compare', { ...evaluation, version: model.version, parent: parent.version })
    return evaluation.passed
  }
  async run() {
    const c = this.config
    let misses = 0
    for (let round = 1; round <= c.rounds; round++) {
      this.check()
      const parent = c.source === 'current' ? baseline : await stable(this.scope)
      if (c.mode === 'play' || c.mode === 'deity') {
        const rows = await this.batch(round, c.games, c.mode, parent)
        for (const row of rows) await this.runGame(row, parent)
      } else if (c.mode === 'compare') {
        await this.compare(round, parent, await this.challenger(parent))
      } else {
        const next = await this.learn(round, parent)
        if (c.mode === 'cycle' && next) {
          misses = (await this.compare(round, parent, next)) ? 0 : misses + 1
          if (misses >= 2 && round < c.rounds) {
            await event(this.id, 'plateau', {
              round,
              reason: '连续两次整局对照未达晋级标准，保留稳定版并提前结束本批次',
            })
            break
          }
        }
      }
    }
  }
}

function performanceAtEnd(end: GameEnd) {
  return performanceAt(end.final.world, end.result)
}

export async function summarize(id: string, c: Settings) {
  const games = await queryAll<GameResult & { role: string }>(
    `SELECT identity AS map,version,result,reason,recovered,role,
    difficulty FROM autonomy_games WHERE campaign=$1 ORDER BY seq`,
    [id],
  )
  const full = c.source === 'current' ? [] : games.filter((g) => g.role !== 'alternative')
  const byRole = Object.fromEntries(
    [...new Set(games.map((g) => g.role))].map((role) => [role, report(games.filter((g) => g.role === role))]),
  )
  const autonomousTen =
    c.source === 'new' && c.mode === 'play' && c.games === 10
      ? full.length === 10 && full.every(completed) && new Set(full.map((g) => g.map)).size === 10
      : null
  return { ...report(full), byRole, autonomousTen, deity: c.mode === 'deity' ? deityGate(games) : null }
}

export async function finishCampaign(id: string, c: Settings, error?: string, stopped = false) {
  const abandoned = await queryAll<{ id: string }>(
    `UPDATE autonomy_games SET result=$2, reason=$3, ended_at=now()
    WHERE campaign=$1 AND result='running' RETURNING id`,
    [id, stopped ? 'intervened' : 'incomplete', error ?? '异常中断'],
  )
  for (const g of abandoned)
    updateRuntime(g.id, { running: false, paused: true, phase: 'paused', phaseDetail: error ?? '异常中断' })
  await pool.query(
    `UPDATE autonomy_games SET result='incomplete',reason='批次中断，未启动'
    WHERE campaign=$1 AND result='scheduled'`,
    [id],
  )
  await pool.query(
    `UPDATE autonomy_models SET state='rejected',evaluation=evaluation||'{"interrupted":true}'::jsonb
    WHERE state='testing' AND evaluation->>'campaign'=$1`,
    [id],
  )
  const plateau = await queryOne<{ reason: string }>(
    "SELECT data->>'reason' AS reason FROM autonomy_events WHERE campaign=$1 AND kind='plateau'",
    [id],
  )
  const summary = await summarize(id, c)
  await pool.query(`UPDATE autonomy_campaigns SET state=$2,detail=$3,report=$4,updated_at=now() WHERE id=$1`, [
    id,
    stopped ? 'stopped' : error ? 'failed' : 'finished',
    error ?? plateau?.reason ?? '批次运行完毕',
    summary,
  ])
}
