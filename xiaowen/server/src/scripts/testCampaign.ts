/** Run exclusively on the throwaway DB allocated by tests/test_campaign.sh. Never contacts the game. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { Settings } from '../autonomy/settings.js'
import type { Driver } from '../autonomy/campaigns.js'
import type { LiveInspectResult } from '../bridge/mcpClient.js'

if (!/^postgresql:\/\/postgres:[a-f0-9]+@127\.0\.0\.1:\d+\/xw_smoke$/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Use tests/test_campaign.sh to create an isolated test database')
}
const long = process.env.XIAOWEN_LONG_TEST === '1'
let session = 0
let state: { identity: string; turn: number; choice: string; due: number; config: Settings; extended: boolean }
const saves = new Map<string, typeof state>()
let submitted = 0
const terminal = () => !!state.choice && (!state.extended || state.turn > 80)
const inspect = (): LiveInspectResult => ({
  session: String(session),
  turn: state.turn,
  active: !terminal(),
  finished: terminal(),
  terminal: terminal()
    ? {
        own_team: 0,
        winner_team: state.choice === 'BUILDING_WORKSHOP' ? 0 : 1,
        victory_type: 'VICTORY_SCORE',
        eliminated: false,
      }
    : undefined,
  blocker: state.turn < state.due || state.choice ? 'NO_ENDTURN_BLOCKING' : 'ENDTURN_BLOCKING_PRODUCTION',
  can_end: state.turn < state.due || !!state.choice,
  economy: {
    gold: 100,
    gold_per_turn: 1,
    faith: 0,
    faith_per_turn: 0,
    science_per_turn: state.choice === 'BUILDING_WORKSHOP' ? 12 : 10,
    culture_per_turn: 1,
    iron: 0,
    iron_per_turn: 0,
    horses: 0,
    horses_per_turn: 0,
    envoys_available: 0,
    government: '',
    era_score: 0,
  },
  research: 'TECH_MINING',
  civic: 'CIVIC_CODE_OF_LAWS',
  units: {},
  cities: {
    1: {
      x: 1,
      y: 1,
      population: 2,
      production_yield: 5,
      production_type: state.choice || (state.turn < state.due ? 'BUILDING_MONUMENT' : ''),
      turns_left: state.turn < state.due ? state.due - state.turn : 0,
    },
  },
  available_production: { 1: ['BUILDING_LIBRARY', 'BUILDING_WORKSHOP'] },
  combat_observed: true,
  match_meta: {
    leader_type: 'LEADER_TEST',
    difficulty_type: state.config.difficulty,
    game_speed_type: state.config.speed,
    map_size_type: state.config.size,
    map_script: state.config.map,
  },
})
const server = createServer(async (req, res) => {
  let text = ''
  for await (const part of req) text += part
  const { params, id } = JSON.parse(text)
  const w = inspect()
  let content
  if (params.name === 'get_game_state')
    content = {
      host: 'fake',
      connection: 'connected',
      game: {
        session: w.session,
        save_identity: state.identity,
        turn: w.turn,
        player: 0,
        cities: [],
        units: {},
        ruleset: 'RULESET_EXPANSION_2',
      },
    }
  else if (params.name === 'inspect_game') content = w
  else {
    assert.equal(params.name, 'execute_game_action')
    const a = params.arguments
    assert.equal(a.turn, w.turn)
    assert.equal(a.session, w.session)
    if (!a.check_only) {
      submitted++
      if (a.action === 'end_turn') state.turn++
      else {
        assert.equal(a.action, 'set_production')
        state.choice = a.parameters.item
      }
    }
    content = { status: a.check_only ? 'ready' : 'submitted' }
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: content } }))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const addr = server.address()
assert.ok(addr && typeof addr !== 'string')
process.env.XIAOWEN_MCP_URL = 'http://127.0.0.1:' + addr.port
process.env.XIAOWEN_AUTO_LEARN = 'false'
const { pool, ensureSchema, queryOne } = await import('../db.js')
const { settings, scopeFor } = await import('../autonomy/settings.js')
const { captureTrustedWorldState } = await import('../domain/world.js')
const { Campaign, stable, rollback, finishCampaign } = await import('../autonomy/campaigns.js')
const { liveIO } = await import('../autonomy/live.js')
const { updateRuntime } = await import('../agentGraph.js')
const { recoverCampaigns, modelBundle } = await import('../routes/autonomy.js')
let openings = 0
const driver: Driver = {
  io: liveIO,
  adapter: {
    async open(config, seed, point) {
      session++
      state = point
        ? structuredClone(saves.get(point.slot)!)
        : {
            identity: seed.toString(16) + '-1-2-3',
            turn: 1,
            choice: '',
            extended: config.scienceScreen && openings >= 10 && openings < 21,
            due: openings < 4 ? 1 + 15 * openings : 1,
            config,
          }
      if (!point) openings++
      const obs = await captureTrustedWorldState()
      assert.ok(obs.ok)
      return obs
    },
    async close(snap) {
      assert.ok(snap.world.finished)
    },
    async save(point) {
      assert.ok(!saves.has(point.slot))
      saves.set(point.slot, structuredClone(state))
    },
  },
}
async function run(c: Settings, interruptAt?: number) {
  const id = randomUUID()
  await pool.query("INSERT INTO autonomy_campaigns(id,scope,config,state) VALUES($1,$2,$3,'running')", [
    id,
    scopeFor(c),
    c,
  ])
  if (interruptAt != null) {
    const crash: Driver = {
      ...driver,
      io(g, ...args) {
        const io = liveIO(g, ...args)
        const store = io.boundary!
        io.boundary = async (point) => {
          await store(point)
          if (point && g.seq === interruptAt && (!c.practiceTurns || point.turn > 1))
            throw new Error('simulated worker exit')
        }
        return io
      },
    }
    await assert.rejects(new Campaign(id, c, () => false, crash).run(), /simulated worker exit/)
    await new Campaign(id, c, () => false, driver).resume()
    const restored = await queryOne('SELECT recovered AS n FROM autonomy_games WHERE campaign=$1 AND seq=$2', [
      id,
      interruptAt,
    ])
    assert.equal(restored?.n, 1)
    await assert.rejects(new Campaign(id, c, () => false, driver).resume(), /缺少恢复点/)
  } else await new Campaign(id, c, () => false, driver).run()
  await finishCampaign(id, c)
  return (await queryOne('SELECT report FROM autonomy_campaigns WHERE id=$1', [id]))!.report
}
try {
  await ensureSchema()
  await ensureSchema()
  const config = settings({ mode: 'cycle', difficulty: 'DIFFICULTY_KING', pairs: 6, training: 4, saveEvery: 0 })
  // Simulate a process exit during a trial. Restart must close the whole original
  // schedule, reject that proposal, and never contact a live bridge.
  const interrupted = randomUUID()
  const trialConfig = settings({ ...config, mode: 'compare', difficulty: 'DIFFICULTY_PRINCE' })
  const scope = scopeFor(trialConfig)
  await pool.query("INSERT INTO autonomy_campaigns(id,scope,config,state) VALUES($1,$2,$3,'running')", [
    interrupted,
    scope,
    trialConfig,
  ])
  await pool.query(
    `INSERT INTO autonomy_games(id,campaign,seq,round,seed,role,version,result)
    VALUES ('interrupted-a',$1,1,1,0,'control','baseline-1','running'),
           ('interrupted-b',$1,2,1,0,'candidate','old','scheduled')`,
    [interrupted],
  )
  await pool.query(
    `INSERT INTO autonomy_models(id,parent,scope,campaign,model,state,training,evaluation)
    VALUES('old','baseline-1',$1,$2,'{"maps":3}','testing','{"before":0.6,"after":0.5}',$3)`,
    [scope, interrupted, { campaign: interrupted }],
  )
  await recoverCampaigns()
  const aborted = await queryOne('SELECT state,report,detail FROM autonomy_campaigns WHERE id=$1', [interrupted])
  assert.equal(aborted?.state, 'failed')
  assert.equal(aborted?.report.total, 2)
  assert.equal(aborted?.report.finished, 0)
  assert.equal((await queryOne("SELECT state FROM autonomy_models WHERE id='old'"))?.state, 'rejected')
  assert.equal(submitted, 0)
  console.log('Restart: interrupted trial rejected without a game command')
  // Only reattach if every persisted identifier still agrees. The mock MCP is the sole transport.
  for (const failure of ['ready', 'changed', 'in_flight'] as const) {
    const id = randomUUID()
    const c = settings({ ...trialConfig, mode: 'play', games: 1 })
    await pool.query("INSERT INTO autonomy_campaigns(id,scope,config,state) VALUES($1,$2,$3,'running')", [
      id,
      scopeFor(c),
      c,
    ])
    const before: number = submitted
    const crash: Driver = {
      ...driver,
      io(g, ...args) {
        const io = liveIO(g, ...args)
        const store = io.boundary!
        io.boundary = async (point) => {
          await store(point)
          if ((point === null) === (failure === 'in_flight')) throw new Error('simulated worker exit')
        }
        return io
      },
    }
    await assert.rejects(new Campaign(id, c, () => false, crash).run(), /simulated worker exit/)
    // A real process exit clears the in-memory live-agent flag as well.
    const stale = await queryOne('SELECT id FROM autonomy_games WHERE campaign=$1', [id])
    updateRuntime(stale!.id, { running: false })
    if (failure === 'changed') session++
    await recoverCampaigns(id)
    for (let i = 0; i < 300; i++) {
      const result = await queryOne('SELECT state,report,detail FROM autonomy_campaigns WHERE id=$1', [id])
      if (result?.state !== 'running') {
        assert.equal(result?.state, failure === 'ready' ? 'finished' : 'failed', result?.detail)
        assert.equal(result.report.finished, failure === 'ready' ? 1 : 0)
        break
      }
      if (i === 299) assert.fail('resume timeout')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(submitted - before, failure === 'ready' ? 1 : 0)
    openings = 0
  }
  console.log('Resume: verified boundary accepted, changed session and in-flight writes rejected')
  // Interrupt between turns, with the next production choice still far in the future.
  openings = 1
  const practiceConfig = settings({ mode: 'play', source: 'current', practiceTurns: 2, saveEvery: 0 })
  const practice = await run(practiceConfig, 1)
  const ended = await queryOne("SELECT id,opening,turn FROM autonomy_games WHERE result='practice'")
  assert.equal(ended?.turn, 3)
  assert.equal(saves.get(ended?.opening.slot)?.turn, 1)
  assert.equal(practice.total, 0)
  assert.deepEqual(practice.byRole, {})
  const { auditGame } = await import('../autonomy/audit.js')
  const beforeAudit = submitted
  const audit = await auditGame(ended!.id)
  assert.equal(audit.checked, 2)
  assert.equal(audit.changed, 0)
  assert.equal(submitted, beforeAudit)
  openings = 0
  console.log(
    'Practice: restored original turn budget, verified separate save, excluded from scoring and replayed offline',
  )
  const summary = await run(config, 12)
  const trial = await queryOne("SELECT id FROM autonomy_games WHERE role='candidate' AND result='won' LIMIT 1")
  assert.ok(trial)
  await assert.rejects(auditGame(trial.id), /不能使用评测数据/)
  assert.equal(summary.recoveries, 1)
  console.log('Resume: paired evaluation survived process loss in its second arm')
  assert.equal(summary.byRole.train.total, 4)
  assert.equal(summary.byRole.alternative.wins, 4)
  assert.equal(summary.byRole.control.wins, 0)
  assert.equal(summary.byRole.candidate.wins, 6)
  const model = await stable(scopeFor(config))
  assert.equal(model.maps, 3)
  assert.ok((model.weights.industry ?? 0) > 0)
  const bundle = await modelBundle(model.version)
  assert.ok(bundle)
  assert.equal(bundle.examples.length, 4)
  const { fit } = await import('../autonomy/model.js')
  const samples = bundle.examples.slice(0, 3).map((r) => r.sample)
  assert.deepEqual(
    samples.map((r) => r.map),
    bundle.training.training,
  )
  assert.deepEqual(fit(bundle.parentModel, samples, model.version), model)
  console.log('Export: local training reproduced the exact stored model')
  console.log('Campaign: 4 train pairs, 6 held-out pairs, local model promoted')
  const challenge = settings({
    ...config,
    mode: 'compare',
    scienceScreen: long,
    challenge: model.version,
    difficulty: 'DIFFICULTY_DEITY',
  })
  assert.equal((await stable(scopeFor(challenge))).version, 'baseline-1')
  const headToHead = await run(challenge)
  assert.equal(headToHead.byRole.candidate.wins, 6)
  if (long) {
    const gate = await queryOne("SELECT data FROM autonomy_events WHERE kind='screen' ORDER BY id DESC LIMIT 1")
    assert.equal(gate?.data.passed, true)
    assert.equal(gate?.data.wins, 8)
    assert.equal(headToHead.total, 12)
    console.log('T80: 3 baseline repeats and 8 new pairs, screening separate from final evaluation')
  }
  const promoted = await stable(scopeFor(challenge))
  assert.notEqual(promoted.version, model.version)
  assert.deepEqual(promoted.weights, model.weights)
  console.log('Transfer: 6 fresh pairs, independent Deity version promoted')
  const planning = settings({ ...config, difficulty: 'DIFFICULTY_EMPEROR', trainingAction: 'strategy' })
  const strategyReport = await run(planning)
  assert.equal(strategyReport.byRole.candidate?.wins, 6)
  const planner = await stable(scopeFor(planning))
  assert.deepEqual(planner.actions, ['strategy'])
  const exported = await modelBundle(planner.version)
  assert.ok(exported)
  assert.equal(exported.examples.length, 4)
  assert.ok(
    exported.examples.every(
      (e) => e.sample.action === 'strategy' && e.choices[0].args.order !== e.choices[1].args.order,
    ),
  )
  assert.deepEqual(
    fit(
      exported.parentModel,
      exported.examples.slice(0, 3).map((e) => e.sample),
      planner.version,
    ),
    planner,
  )
  assert.equal(
    (await queryOne("SELECT count(*)::int AS n FROM autonomy_decisions WHERE selected->>'code'='strategy'"))?.n,
    0,
  )
  console.log('Strategy: paired 16-turn plan selection, native orders only, weights reproduced')
  const final = await run(settings({ ...config, mode: 'deity' }), 31)
  assert.equal(final.deity.passed, true)
  assert.equal(final.finished, 60)
  assert.equal(final.recoveries, 1)
  assert.equal(openings, long ? 97 : 86) // 8 development maps, 18 paired maps and 60 independent acceptance maps
  assert.equal(
    (await queryOne('SELECT count(*)::int AS n FROM autonomy_decisions WHERE receipt IS NOT NULL'))?.n,
    submitted,
  )
  assert.equal(await rollback(promoted.version), 'baseline-1')
  assert.equal((await stable(scopeFor(config))).version, model.version)
  assert.equal(await rollback(model.version), 'baseline-1')
  assert.equal((await stable(scopeFor(config))).version, 'baseline-1')
  console.log('Synthetic acceptance: 3 x 20, all receipts tracked, rollback restored baseline')
} finally {
  server.close()
  await pool.end()
}
