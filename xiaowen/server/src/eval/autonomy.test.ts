import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorldStateFromBridge, type WorldState } from '../domain/world.js'
import type { Snapshot } from '../agent/turnController.js'
import { candidates, initialMemory, updateStrategy } from '../autonomy/policy.js'
import {
  baseline,
  deityGate,
  evaluate,
  fit,
  preference,
  report,
  score,
  type GameResult,
} from '../autonomy/model.js'
import {
  checkpoint,
  performanceAt,
  play,
  validateRestore,
  type GameIO,
  type GameOptions,
} from '../autonomy/game.js'
import { settings, scopeFor, verifyOpening } from '../autonomy/settings.js'
import { chooseFocus, schedule } from '../autonomy/campaigns.js'

function snap(world: Partial<WorldState> = {}): Snapshot {
  const cfg = settings({ mode: 'play' })
  const obs = buildWorldStateFromBridge(
    {
      connection: 'connected',
      host: 'fake',
      game: {
        session: 's',
        turn: 1,
        player: 0,
        ruleset: 'RULESET_EXPANSION_2',
        save_identity: 'abcd-1-2-3',
        cities: [],
        units: {},
      },
    },
    {
      active: true,
      can_end: true,
      session: 's',
      turn: 1,
      blocker: 'NO_ENDTURN_BLOCKING',
      finished: false,
      civic: null,
      research: null,
      units: {},
      cities: { 1: { x: 0, y: 0, population: 2, turns_left: 0 } },
      combat_observed: true,
      match_meta: {
        map_size_type: cfg.size,
        map_script: cfg.map,
        difficulty_type: cfg.difficulty,
        game_speed_type: cfg.speed,
      },
    },
  )
  assert.ok(obs.ok)
  Object.assign(obs.world, world)
  return obs
}

function fixture(...observations: Snapshot[]) {
  const writes: string[] = []
  const io: GameIO = {
    capture: async () =>
      observations.shift() ?? { ok: false, code: 'disconnected', detail: 'lost', transition: false },
    persist: async () => {},
    report: () => {},
    paused: () => false,
    cancelled: () => false,
    wait: async () => {},
    save: async () => {},
    recover: async () => {
      throw new Error('unexpected recovery')
    },
    advise: async () => {
      throw new Error('timeout')
    },
    dismissExit: async () => ({ status: 'confirmed', verificationSummary: 'exit' }),
    act: async (_, __, s) => {
      writes.push(s.code)
      return {
        stepId: 'id',
        requestId: 'r',
        actionCode: s.code,
        status: 'confirmed',
        submitStatus: 'submitted',
        submitDetail: '',
        verificationStatus: 'confirmed',
        verificationSummary: 'ok',
        evidence: {},
        playerOverrideDetected: false,
        shouldHaltRemaining: false,
      }
    },
  }
  const config: GameOptions = {
    goal: 'science',
    model: baseline,
    deadline: Date.now() + 10000,
    saveEvery: 0,
    maxRecoveries: 2,
    useAdvisor: true,
  }
  return { writes, io, config }
}
const finished = () =>
  snap({
    finished: true,
    terminal: { winner_team: 0, own_team: 0, eliminated: false, victory_type: 'VICTORY_TECHNOLOGY' },
  })

test('base policy runs 300 simulated turns without the language model and honours a real ending', async () => {
  const f = fixture(
    ...Array.from({ length: 299 }, (_, i) => snap({ turn: i + 2 })),
    snap({ ...finished().world, turn: 301 }),
  )
  const result = await play(snap(), f.config, f.io)
  assert.equal(result.result, 'won')
  assert.equal(f.writes.length, 300)
  assert.ok(f.writes.every((x) => x === 'end_turn'))
})

test('reconnect uses a verified checkpoint and does not accept a modified save', async () => {
  const first = snap()
  const f = fixture()
  f.config.saveEvery = 5
  const terminal = finished()
  terminal.world.session = 'restored'
  f.io.recover = async () => {
    f.io.capture = async () => terminal
    return snap({ session: 'restored' })
  }
  const result = await play(first, f.config, f.io)
  assert.equal(result.recovered, 1)
  assert.equal(result.result, 'won')
  const point = checkpoint(first, initialMemory())
  assert.throws(() => validateRestore(snap({ turn: 2 }), point))
  const switched = snap()
  switched.rawState.game.save_identity = 'other'
  assert.throws(() => validateRestore(switched, point))
})

test('a stop request and an unknown blocker are not autonomous completions', async () => {
  const f = fixture()
  const s = snap({ canEnd: false, blocker: 'UNKNOWN' })
  assert.equal((await play(s, f.config, f.io)).result, 'incomplete')
  f.io.cancelled = () => true
  assert.equal((await play(s, f.config, f.io)).result, 'intervened')
  assert.equal(f.writes.length, 0)
})

test('a real diplomacy choice takes precedence and only offered replies are used', () => {
  const s = snap({
    active: false,
    dialogue: { type: 'offer', id: 5, other: 1, phase: '', serial: 4, choices: ['REFUSE', 'WELCOME'] },
  })
  const list = candidates(s.world, initialMemory(), baseline)
  assert.equal(list.length, 2)
  assert.equal(list[0].args.choice, 'REFUSE')
  assert.equal(list[0].args.statement_serial, 4)
})

test('city retention, artifact and spy actions are bound to the exact blocker', () => {
  for (const key of ['CONSIDER_RAZE_CITY', 'ARTIFACT', 'SPY_CHOOSE_ESCAPE_ROUTE', 'SPY_CHOOSE_DRAGNET_PRIORITY']) {
    const blocker = 'ENDTURN_BLOCKING_' + key
    const rows = candidates(snap({ blocker }).world, initialMemory(), baseline)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].code, 'resolve_mandatory')
    assert.deepEqual(rows[0].args, { blocker })
  }
})

test('district choices use legal placement coordinates even when absent from availableProduction', () => {
  const s = snap({
    placementCandidates: [
      {
        city_id: 1,
        items: [
          {
            item: 'DISTRICT_CAMPUS',
            kind: 'DISTRICT',
            turns: 6,
            valid_tiles: [
              { x: 1, y: 2, adjacency: 1 },
              { x: 2, y: 3, adjacency: 4 },
            ],
          },
        ],
      },
    ],
  })
  const row = candidates(s.world, initialMemory(), baseline)[0]
  assert.deepEqual(row.args, { city_id: 1, item: 'DISTRICT_CAMPUS', x: 2, y: 3 })
  s.world.cities[1].productionType = 'UNIT_SETTLER'
  assert.ok(!candidates(s.world, initialMemory(), baseline).some((c) => c.code === 'set_production'))
})

test('an invasion interrupts development, then clearing the threat restores the goal', () => {
  const s = snap({ availableProduction: { 1: ['UNIT_ARCHER', 'UNIT_SETTLER'] } })
  const m = initialMemory()
  updateStrategy(s.world, m, 'science')
  assert.equal(candidates(s.world, m, baseline)[0].args.item, 'UNIT_SETTLER')
  s.world.visibleHostiles = [{ x: 1, y: 1 }]
  updateStrategy(s.world, m, 'science')
  assert.equal(candidates(s.world, m, baseline)[0].args.item, 'UNIT_ARCHER')
  s.world.visibleHostiles = []
  updateStrategy(s.world, m, 'science')
  assert.equal(m.goal, 'growth')
})

test('government, dedication, religion, research, policy, production and units have executable fallbacks', () => {
  const options: [Partial<WorldState>, string][] = [
    [
      {
        blocker: 'ENDTURN_BLOCKING_CONSIDER_GOVERNMENT_CHANGE',
        availableGovernments: ['GOVERNMENT_CLASSICAL_REPUBLIC'],
      },
      'change_government',
    ],
    [
      { dedications: { choices: [{ item: 'DEDICATION', name: '' }], remaining: 1, active: [] } },
      'choose_dedication',
    ],
    [{ religion: { can_choose_pantheon: true, available_pantheons: ['BELIEF_SUN_GOD'] } }, 'choose_pantheon'],
    [{ availableResearch: ['TECH_MINING'] }, 'research'],
    [{ availableCivics: ['CIVIC_CODE_OF_LAWS'] }, 'civic'],
    [{ availablePolicies: { 0: ['POLICY_DISCIPLINE'] }, policies: ['-'] }, 'set_policy_slot'],
    [{ availableProduction: { 1: ['UNIT_SCOUT'] } }, 'set_production'],
    [
      {
        readyUnit: 10,
        readyUnitActions: ['found_city'],
        units: { 10: { type: 'UNIT_SETTLER', id: 10, x: 1, y: 1, moves: 2, damage: 0, activity: -1 } },
      },
      'found_city',
    ],
  ]
  for (const [world, code] of options)
    assert.equal(candidates(snap(world).world, initialMemory(), baseline)[0].code, code)
})

test('a map cannot supply three independent training labels, incomplete games never produce strong labels', () => {
  const sample = { map: 'one', preferred: { industry: 1 }, other: { science: 1 }, source: 'terminal' as const }
  assert.equal(fit(baseline, [sample, sample, sample], 'v1'), null)
  const model = fit(
    baseline,
    ['a', 'b', 'c'].map((map) => ({ ...sample, map })),
    'v1',
  )!
  assert.ok(score(model.weights, { industry: 1 }) > score(model.weights, { science: 1 }))
  const a = performanceAt(snap().world, 'incomplete')
  assert.equal(preference('a', a, { ...a, result: 'won' }, sample.preferred, sample.other), null)
  assert.equal(
    preference('a', { ...a, result: 'lost' }, { ...a, result: 'won' }, sample.preferred, sample.other)?.preferred
      .science,
    1,
  )
})

function result(map: string, version = 'v1'): GameResult {
  return { map, version, result: 'won', recovered: 0, difficulty: 'DIFFICULTY_DEITY', reason: '胜利' }
}
test('one failed map, duplicated save or mixed versions prevent promotion', () => {
  const pairs = Array.from({ length: 8 }, (_, i) => ({
    stable: { ...result('g' + i), result: 'lost' as const },
    candidate: result('g' + i, 'v2'),
  }))
  assert.ok(evaluate(pairs, 8, 1).passed)
  assert.equal(evaluate(pairs, 8, 1).p, 1 / 256)
  pairs[0].candidate.version = 'v3'
  assert.ok(!evaluate(pairs, 8, 1).passed)
  pairs[0].candidate.version = 'v2'
  pairs[0].candidate.result = 'unverified'
  assert.ok(!evaluate(pairs, 8, 1).passed)
  assert.ok(!evaluate(Array(8).fill(pairs[1]), 8, 1).passed)
})

test('deity acceptance is per group, and failures remain in the denominator', () => {
  const games = Array.from({ length: 60 }, (_, i) => result('g' + i))
  assert.ok(deityGate(games).passed)
  for (const g of games.slice(0, 5)) g.result = 'lost'
  assert.equal(report(games).wins, 55)
  assert.ok(!deityGate(games).passed)
  games[0].result = 'intervened'
  assert.equal(report(games).finished, 59)
  assert.equal(report(games).total, 60)
  assert.ok(!deityGate(games).passed)
})

test('A/B order alternates and a changed difficulty cannot enter the same cohort', () => {
  const plan = schedule('campaign', 1, 1, 2, 'control', baseline, { ...baseline, version: 'new' })
  assert.deepEqual(
    plan.map((x) => x.role),
    ['control', 'candidate', 'candidate', 'control'],
  )
  assert.equal(plan[0].seed, plan[1].seed)
  const c = settings({ mode: 'play' })
  verifyOpening(snap(), c)
  assert.throws(() => verifyOpening(snap(), settings({ mode: 'deity' })))
  assert.notEqual(scopeFor(c), scopeFor(settings({ mode: 'deity' })))
  assert.throws(() => settings({ source: 'current', mode: 'train' }))
  assert.throws(() => settings({ mode: 'play', minutes: -1 }))
})

test('unknown mandatory choices cannot be passed even if the game exposes the end-turn button', () => {
  const w = snap({ blocker: 'ENDTURN_BLOCKING_NEW_MOD', canEnd: true }).world
  assert.equal(candidates(w, initialMemory(), baseline).length, 0)
})

test('a late unchanged end-turn acknowledgement is never blindly resubmitted', async () => {
  const f = fixture(snap())
  const act = f.io.act
  f.io.act = async (s, ...args) => ({
    ...(await act(s, ...args)),
    status: 'waiting',
    afterWorld: s.world,
    shouldHaltRemaining: true,
  })
  const result = await play(snap(), f.config, f.io)
  assert.equal(result.result, 'incomplete')
  assert.equal(f.writes.length, 1)
  assert.match(result.reason, /停止重复/)
})

test('a changed city between verified actions is recorded as an intervention', async () => {
  const changed = snap()
  changed.world.cities[1].population = 5
  const f = fixture(changed)
  const act = f.io.act
  f.io.act = async (s, ...args) => ({ ...(await act(s, ...args)), afterWorld: s.world })
  const result = await play(snap({ availableResearch: ['TECH_WRITING'] }), f.config, f.io)
  assert.equal(result.result, 'intervened')
  assert.deepEqual(f.writes, ['research'])
})

test('new objectives are inferred from multiple development losses, not one unusual map', () => {
  assert.equal(chooseFocus(['早期被淘汰']).focus, 'open')
  assert.equal(chooseFocus(['早期被淘汰', '早期被淘汰', '战败时城市不足三座']).focus, 'defence')
  assert.equal(chooseFocus(['战败时城市不足三座', '战败时城市不足三座']).focus, 'expansion')
})

test('the learner respects its action coverage and never moves a hard priority', () => {
  const model = { version: 'strong', maps: 5, weights: { industry: 3, science: -3 }, actions: ['set_production'] }
  const w = snap({
    availableProduction: { 1: ['BUILDING_LIBRARY', 'BUILDING_WORKSHOP'] },
    availableResearch: ['TECH_WRITING', 'TECH_MINING'],
  }).world
  assert.equal(candidates(w, initialMemory(), model)[0].args.item, 'TECH_WRITING')
  w.availableResearch = []
  assert.equal(candidates(w, initialMemory(), model)[0].args.item, 'BUILDING_WORKSHOP')
  assert.equal(candidates(w, initialMemory(), baseline)[0].args.item, 'BUILDING_LIBRARY')
})

test('Congress accepts one proposal at a time before submitting', () => {
  const w = snap({
    blocker: 'ENDTURN_BLOCKING_WORLD_CONGRESS',
    worldCongress: {
      voting_open: true,
      favor: 10,
      resolutions: [{ hash: 22, type: 'RESOLUTION', name: 'Test', options: 2 }],
    },
  }).world
  const m = initialMemory()
  const a = candidates(w, m, baseline)[0]
  assert.equal(a.code, 'congress_vote')
  m.tried.push(a.key)
  assert.equal(candidates(w, m, baseline)[0].code, 'congress_submit')
})
