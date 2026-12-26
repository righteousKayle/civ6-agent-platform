import type http from 'node:http'
import { randomUUID } from 'node:crypto'
import { pool, queryAll, queryOne } from '../db.js'
import { readJsonBody, sendError, sendJson } from '../httpUtils.js'
import { Campaign, finishCampaign, rollback } from '../autonomy/campaigns.js'
import { features, baseline } from '../autonomy/model.js'
import { settings, scopeFor, release, type Settings } from '../autonomy/settings.js'
import { preview } from '../autonomy/preview.js'
import { hasLiveAgent } from '../agentGraph.js'

let running: { id: string; stop: boolean } | undefined
const lock = 825771643

async function exclusive<T>(work: () => Promise<T>) {
  const db = await pool.connect()
  let held = false
  try {
    held = (await db.query('SELECT pg_try_advisory_lock($1) AS held', [lock])).rows[0].held
    if (!held) throw new Error('另一进程正在使用实机')
    return await work()
  } finally {
    if (held) await db.query('SELECT pg_advisory_unlock($1)', [lock])
    db.release()
  }
}

// Only a supervisor that owned this active job may request automatic reattachment.
// A manual start, a changed release, or a pending stop always leaves the game alone.
export async function recoverCampaigns(ownedId?: string) {
  return new Promise<void>((ready, reject) => {
    void exclusive(async () => {
      const rows = await queryAll<{ id: string; config: Settings; state: string; scope: string }>(
        "SELECT id,config,state,scope FROM autonomy_campaigns WHERE state IN ('running','stopping')",
      )
      for (const row of rows) {
        const current = settings(row.config)
        if (
          ownedId === row.id &&
          row.state === 'running' &&
          row.scope === scopeFor(current) &&
          row.config.release === current.release &&
          current.maxRecoveries > 0 &&
          !hasLiveAgent()
        ) {
          await run({ id: row.id, stop: false }, current, true, ready)
        } else {
          await finishCampaign(row.id, row.config, '服务已停止，保留最近的检查点', row.state === 'stopping')
        }
      }
      ready()
    }).catch((e) => {
      console.error('[autonomy recovery]', e)
      reject(e)
    })
  })
}

async function run(job: { id: string; stop: boolean }, config: Settings, resume: boolean, ready: () => void) {
  running = job
  process.send?.({ type: 'job', id: job.id })
  ready()
  try {
    const campaign = new Campaign(job.id, config, () => job.stop)
    let error: string | undefined
    try {
      if (resume) await campaign.resume()
      else await campaign.run()
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    await finishCampaign(job.id, config, error, job.stop)
  } finally {
    running = undefined
    process.send?.({ type: 'job', id: '' })
  }
}

async function start(config: Settings) {
  if (running || hasLiveAgent()) throw new Error('请先停止正在运行的对局')
  const job = { id: randomUUID(), stop: false }
  running = job
  return new Promise<string>((resolve, reject) => {
    void exclusive(async () => {
      if (hasLiveAgent()) throw new Error('实机正被其他对局使用')
      await pool.query(`INSERT INTO autonomy_campaigns(id,scope,config,state) VALUES($1,$2,$3,'running')`, [
        job.id,
        scopeFor(config),
        config,
      ])
      await run(job, config, false, () => resolve(job.id))
    }).catch((err) => {
      if (running === job) running = undefined
      console.error('[autonomy]', err)
      reject(err)
    })
  })
}

async function dashboard(id: string | null) {
  const recent = await queryAll('SELECT * FROM autonomy_campaigns ORDER BY created_at DESC LIMIT 30')
  const selected = id || recent[0]?.id
  const games = selected
    ? await queryAll(
        `SELECT id,seq,role,turn,seed,version,result,reason,recovered,metrics,stage,diagnosis,
    opening->>'slot' AS opening_slot,checkpoint->>'turn' AS saved_turn,started_at,ended_at FROM autonomy_games WHERE campaign=$1 ORDER BY seq`,
        [selected],
      )
    : []
  const events = selected
    ? await queryAll(
        `SELECT kind,data,created_at FROM autonomy_events
    WHERE campaign=$1 AND kind IN ('compare','fit','insufficient','rollback','pair','recover','focus','restart','regression','screen')
    ORDER BY id DESC LIMIT 40`,
        [selected],
      )
    : []
  const coverage = selected
    ? await queryAll(
        `SELECT sample->>'action' AS action,count(*)::int AS maps,
      count(*) FILTER (WHERE sample->>'source'='terminal')::int AS terminal
      FROM autonomy_preferences WHERE scope=(SELECT scope FROM autonomy_campaigns WHERE id=$1)
      GROUP BY sample->>'action' ORDER BY maps DESC,action`,
        [selected],
      )
    : []
  const models = await queryAll(`SELECT m.id,m.parent,m.state,m.campaign,m.model,m.training->'before' AS before,
    m.training->'after' AS after,m.training->'checks' AS checks,m.training->'changed' AS changed,m.evaluation-'pairs' AS evaluation,c.config FROM autonomy_models m
    JOIN autonomy_campaigns c ON c.id=m.campaign ORDER BY m.created_at DESC LIMIT 40`)
  return { release, coverage, recent, games, events, models, active: running?.id ?? null }
}

/** Export only the development evidence used by this version, with original training order. */
export async function modelBundle(id: string) {
  const version = await queryOne(
    `SELECT m.*,c.config FROM autonomy_models m JOIN autonomy_campaigns c
    ON c.id=m.campaign WHERE m.id=$1`,
    [id],
  )
  if (!version) return null
  const training = version.training
  const maps = [...(training.training ?? []), ...(training.holdout ?? [])]
  const examples = await queryAll(
    `SELECT p.identity,p.sample,p.game_a,p.game_b,
    p.evidence->'choices' AS choices,p.evidence->'windows' AS windows
    FROM unnest($1::text[]) WITH ORDINALITY AS t(identity,idx)
    JOIN autonomy_preferences p ON p.identity=t.identity ORDER BY idx`,
    [maps],
  )
  const parent =
    version.parent === baseline.version
      ? baseline
      : (await queryOne('SELECT model FROM autonomy_models WHERE id=$1', [version.parent]))?.model
  return {
    ...version,
    training,
    parentModel: parent,
    features: version.config.release === release ? features : undefined,
    examples,
  }
}

export async function handleAutonomyRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const path = url.pathname
  if (running && path.startsWith('/api/matches') && req.method !== 'GET') {
    sendError(res, 409, '自主批次正在使用实机。请在自主训练面板停止本批次。')
    return true
  }
  if (!path.startsWith('/api/autonomy')) return false
  try {
    if (req.method === 'GET' && path === '/api/autonomy') {
      sendJson(res, 200, await dashboard(url.searchParams.get('id')))
    } else if (req.method === 'GET' && /^\/api\/autonomy\/models\/[a-zA-Z0-9_-]{1,80}$/.test(path)) {
      const id = path.split('/').at(-1)!
      const bundle = await modelBundle(id)
      if (!bundle) sendError(res, 404, '找不到模型版本')
      else {
        res.setHeader('Content-Disposition', `attachment; filename="${id}.json"`)
        sendJson(res, 200, bundle)
      }
    } else if (req.method === 'GET' && path === '/api/autonomy/preview') {
      if (running || hasLiveAgent()) throw new Error('运行中请直接查看批次记录')
      sendJson(
        res,
        200,
        await preview(settings({ mode: 'play', goal: url.searchParams.get('goal') ?? 'science' }).goal),
      )
    } else if (req.method === 'GET' && path === '/api/autonomy/decisions') {
      const game = url.searchParams.get('game')
      const turn = Number(url.searchParams.get('turn'))
      sendJson(res, 200, {
        decisions: await queryAll(
          `SELECT turn,goal,observation_id,choices,selected,receipt,context
        FROM autonomy_decisions WHERE game_id=$1 AND ($2::int=0 OR turn=$2) ORDER BY created_at DESC LIMIT 256`,
          [game, Number.isSafeInteger(turn) ? turn : 0],
        ),
      })
    } else if (req.method === 'POST') {
      if (
        !req.headers['content-type']?.startsWith('application/json') ||
        req.headers['sec-fetch-site'] === 'cross-site'
      ) {
        sendError(res, 403, '仅接受本地控制台 JSON 请求')
        return true
      }
      const body = await readJsonBody(req)
      if (path === '/api/autonomy/start') {
        sendJson(res, 202, { id: await start(settings(body)) })
      } else if (path === '/api/autonomy/stop' && running && running.id === body.id) {
        running.stop = true
        await pool.query("UPDATE autonomy_campaigns SET state='stopping' WHERE id=$1 AND state='running'", [
          running.id,
        ])
        sendJson(res, 200, { stopping: true })
      } else if (path === '/api/autonomy/rollback' && !running) {
        sendJson(res, 200, { version: await exclusive(() => rollback(String(body.id))) })
      } else sendError(res, 409, '当前没有符合条件的任务或操作')
    } else return false
  } catch (e) {
    sendError(res, 400, e instanceof Error ? e.message : String(e))
  }
  return true
}
