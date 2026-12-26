import { context, regress, analyze, scienceScreen } from '../autonomy/review.js'
import { evaluateActionEvidence } from '../execution/executor.js'
import type { Continuation } from '../autonomy/game.js'
import { rankValue, branchWindow } from '../autonomy/model.js'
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
import { chooseFocus, targetDecision, schedule } from '../autonomy/campaigns.js'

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

test('remembered sightings expire, unknown observations never create attack targets', () => {
  const w = snap({ visibleHostiles: [{ id: 4, x: 1, y: 1 }] }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  assert.equal(m.plan?.stage, 'emergency')
  w.turn++
  w.visibleHostiles = []
  w.combatObserved = false
  updateStrategy(w, m, 'science')
  assert.equal(m.intel?.threats[0].seen, 1)
  assert.ok(m.intel?.uncertain.includes('combat'))
  assert.ok(!candidates(w, m, baseline).some((a) => a.code.endsWith('_attack')))
  w.turn = 5
  updateStrategy(w, m, 'science')
  assert.equal(m.intel?.threats.length, 0)
})

test('an invasion suspends construction, reserves emergency gold and restores the original queue', () => {
  const w = snap({
    turn: 110,
    purchaseOptions: { 1: [{ currency: 'gold', cost: 90, item: 'UNIT_ARCHER' }] },
  }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  assert.equal(m.plan?.agendas[1].queue[0], 'DISTRICT_CAMPUS')
  w.visibleHostiles = [{ x: 1, y: 0 }]
  w.turn++
  updateStrategy(w, m, 'science')
  assert.equal(m.plan?.reserve, 90)
  assert.equal(m.plan?.agendas[1].paused?.goal, 'science')
  w.visibleHostiles = []
  w.turn++
  w.cityDistricts = { 1: ['DISTRICT_CAMPUS'] }
  updateStrategy(w, m, 'science')
  assert.equal(m.plan?.agendas[1].queue[0], 'BUILDING_LIBRARY')
  assert.equal(m.plan?.reserve, 0)
})

test('technology planner traverses prerequisites, tolerates a cycle and only offers researchable choices', () => {
  const w = snap({
    availableResearch: ['TECH_A', 'TECH_B'],
    techPrerequisites: {
      TECH_ROCKETRY: ['TECH_MIDDLE'],
      TECH_MIDDLE: ['TECH_B', 'TECH_ROCKETRY'],
    },
  }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  assert.equal(candidates(w, m, baseline)[0].args.item, 'TECH_B')
  assert.equal(m.plan?.route.TECH_ROCKETRY, undefined)
})

test('policy allocation leaves restricted cards for slots without alternatives', () => {
  const w = snap({
    availablePolicies: { 0: ['POLICY_DISCIPLINE', 'POLICY_TRADE'], 1: ['POLICY_DISCIPLINE'] },
    policies: ['-', '-'],
  }).world
  const list = candidates(w, initialMemory(), baseline).filter((a) => a.code === 'set_policy_slot')
  assert.equal(list.length, 2)
  assert.equal(list.find((a) => a.args.slot === 0)?.args.item, 'POLICY_TRADE')
})

test('new mandatory responses are exact and stacked units cannot be skipped', () => {
  for (const type of ['CONSIDER_DISLOYAL_CITY', 'EMERGENCY_NEEDS_ATTENTION', 'WORLD_CONGRESS_LOOK']) {
    const blocker = 'ENDTURN_BLOCKING_' + type
    const [candidate] = candidates(snap({ blocker }).world, initialMemory(), baseline)
    assert.equal(candidate.code, 'resolve_mandatory')
    assert.deepEqual(candidate.args, { blocker })
  }
  const base = { type: 'UNIT_WARRIOR', x: 1, y: 1, moves: 1, damage: 0, activity: -1 }
  const w = snap({
    blocker: 'ENDTURN_BLOCKING_STACKED_UNITS',
    units: { 1: { id: 1, ...base }, 2: { id: 2, ...base } },
    unitActions: { 1: ['skip_unit'], 2: ['skip_unit'] },
    unitMoveOptions: { 2: [{ x: 2, y: 2 }] },
  }).world
  assert.deepEqual(
    candidates(w, initialMemory(), baseline).map((a) => [a.code, a.args.unit_id]),
    [['move_unit', 2]],
  )
})

test('each trained action needs independent maps, with separate weights and no accidental cross-action transfer', () => {
  const rows = ['a', 'b', 'c'].map((map) => ({
    map,
    source: 'terminal' as const,
    action: 'research',
    preferred: { science: 1 },
    other: { industry: 1 },
  }))
  const other = rows.map((r) => ({
    ...r,
    action: 'civic',
    preferred: r.other,
    other: r.preferred,
    map: 'other-' + r.map,
  }))
  const model = fit(baseline, [...rows, ...other], 'v')!
  assert.ok(rankValue(model, 0, { science: 1 }, 'research') > 0)
  assert.ok(rankValue(model, 0, { science: 1 }, 'civic') < 0)
  assert.equal(rankValue(model, 0, { science: 1 }, 'set_policy_slot'), 0)
  assert.equal(fit(baseline, [rows[0], rows[1], other[0]], 'bad'), null)
})

test('regression rejects a learned decision to abandon defence for expansion under threat', () => {
  const w = snap({ visibleHostiles: [{ x: 1, y: 1 }] }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  const selected = {
    task: '生产1',
    code: 'set_production',
    key: 'a',
    args: { item: 'UNIT_ARCHER' },
    priority: 150,
    x: { defence: 1 },
    prior: 1,
    value: 1,
  }
  const alternative = {
    ...selected,
    key: 'b',
    args: { item: 'UNIT_SETTLER' },
    x: { expansion: 1 },
    prior: 0,
    value: 0,
  }
  const row = {
    context: context(w, m, selected),
    turn: 20,
    selected,
    choices: [selected, alternative],
    receipt: { status: 'confirmed', summary: '' },
  }
  const regression = regress([row], baseline, { maps: 4, version: 'weak', weights: { expansion: 3 } })
  assert.equal(regression.passed, false)
  assert.equal(regression.changed, 1)
  const lost = snap({ cities: {}, turn: 24 })
  const analysis = analyze([{ ...row, selected: alternative }], {
    result: 'lost',
    final: lost,
    reason: '战败',
    recovered: 0,
  })
  assert.equal(analysis.firstLoss, 24)
  assert.equal(analysis.findings[0].alternative, selected.key)
  assert.equal(analysis.window, null)
})

test('T80 rejects noisy, incomplete, harmful or isolated gains even if one game is spectacular', () => {
  const base = { science: 100, production: 100, pop: 9, rate: 4 }
  const pairs = Array.from({ length: 11 }, (_, i) => ({
    stable: base,
    candidate: { ...base, science: i < 3 ? 100 : 110 },
  }))
  assert.ok(scienceScreen(pairs).passed)
  assert.ok(!scienceScreen(pairs.slice(1)).passed)
  pairs[4].candidate.science = 80
  assert.ok(!scienceScreen(pairs).passed)
  pairs[4].candidate.science = 110
  pairs[0].candidate.science = pairs[1].candidate.science = 130
  assert.ok(!scienceScreen(pairs).passed)
  assert.ok(!scienceScreen(pairs.map((p) => ({ ...p, candidate: null }))).passed)
})

test('a resume point is cleared before issuing a write and cannot migrate between sessions or budgets', async () => {
  const f = fixture(finished())
  let first: Continuation | undefined
  let boundary: Continuation | null = null
  f.io.boundary = async (v) => {
    boundary = v
    if (v && !first) first = structuredClone(v)
  }
  const original = f.io.act
  f.io.act = async (...args) => {
    assert.equal(boundary, null)
    return original(...args)
  }
  await play(snap(), f.config, f.io)
  assert.ok(first)
  await assert.rejects(play(snap({ session: 'new' }), { ...f.config, resume: first }, f.io), /拒绝重放/)
  await assert.rejects(
    play(snap(), { ...f.config, resume: first, deadline: first.deadline + 20 }, f.io),
    /拒绝重放/,
  )
  await assert.rejects(play(snap(), { ...f.config, resume: first, maxRecoveries: 0 }, f.io), /拒绝重放/)
  assert.equal(f.writes.length, 1)
})

test('combat and trade receipts require action-specific changes', () => {
  const before = snap({
    visibleHostiles: [{ id: 7, owner: 1, x: 1, y: 2, damage: 0 }],
    trade: { used: 0, capacity: 1, targets: [{ city_id: 4, owner: 1, x: 5, y: 1 }] },
  }).world
  const after = structuredClone(before)
  assert.equal(
    evaluateActionEvidence('trade_route', { unit_id: 1, x: 5, y: 1 }, before, after, true).status,
    'unverified',
  )
  after.trade!.used++
  assert.equal(
    evaluateActionEvidence('trade_route', { unit_id: 1, x: 5, y: 1 }, before, after, true).status,
    'confirmed',
  )
  after.visibleHostiles[0].damage = 10
  assert.equal(
    evaluateActionEvidence('city_ranged_attack', { city_id: 1, x: 1, y: 2 }, before, after, true).status,
    'confirmed',
  )
})

test('review targets repeated alternatives near the same phase and ignores unsupported actions', () => {
  const hint = { kind: 'science', turn: 93, action: 'research' }
  assert.deepEqual(targetDecision('science', [hint]), {})
  assert.deepEqual(
    targetDecision('science', [
      hint,
      { ...hint, turn: 88 },
      { ...hint, turn: 95 },
      { ...hint, action: 'end_turn' },
      { ...hint, kind: 'defence', turn: 12 },
    ]),
    { targetAction: 'research', targetTurn: 93 },
  )
})
test('branch windows are complete, start next turn and never exchange a city or production collapse for science', () => {
  const base = {
    ...performanceAt(snap().world, 'horizon'),
    production: 10,
    population: 9,
    cities: 12,
    science: 5,
    culture: 3,
  }
  const series = Array.from({ length: 41 }, (_, i) => ({
    ...base,
    turn: 15 + i,
    science: i === 0 ? 999 : 5,
    population: i,
  }))
  const short = branchWindow(series, 15, 20)!
  const full = branchWindow(series, 15, 40)!
  assert.equal(short.science, 100)
  assert.equal(full.production, 400)
  assert.equal(full.culture, 120)
  assert.equal(full.population, 40)
  assert.equal(branchWindow(series.slice(2), 15, 40), undefined)
  assert.equal(branchWindow([...series, series[5]], 15, 40), undefined)
  assert.equal(
    branchWindow(
      series.map((t) => ({ ...t, culture: NaN })),
      15,
      40,
    ),
    undefined,
  )
  const better = { ...full, science: 700 }
  const x = { science: 1 },
    y = { industry: 1 }
  assert.equal(preference('map', better, full, x, y)?.preferred, x)
  assert.equal(preference('map', { ...better, cities: 11 }, full, x, y), null)
  assert.equal(preference('map', { ...better, production: 375 }, full, x, y), null)
  assert.equal(preference('map', { ...better, military: NaN }, full, x, y), null)
})

test('a restored branch must have identical alternatives including their priors', async () => {
  const w = snap({ availableResearch: ['TECH_WRITING', 'TECH_MINING'] })
  const f = fixture(finished())
  const first = await play(w, { ...f.config, trainAt: 1 }, f.io)
  const branch = first.branch!
  assert.ok(branch?.verified)
  branch.choices[1].prior += 1
  const g = fixture(finished())
  const second = await play(w, { ...g.config, alternative: branch }, g.io)
  assert.match(second.reason, /特征不一致/)
  assert.equal(g.writes.length, 0)
})
test('underfilled policy slots still get a maximum compatible assignment', () => {
  const w = snap({
    availablePolicies: { 0: ['POLICY_A', 'POLICY_B'], 1: ['POLICY_A'], 2: ['POLICY_A'] },
    policies: ['-', '-', '-'],
  }).world
  assert.deepEqual(
    candidates(w, initialMemory(), baseline)
      .filter((v) => v.code === 'set_policy_slot' && v.args.slot === 0)
      .map((v) => v.args.item),
    ['POLICY_B'],
  )
})
test('civilian travel reserves a nearby freshwater site, an escort stays close, the first capital settles now', () => {
  const units = {
    1: { type: 'UNIT_SETTLER', x: 5, y: 1, id: 1, damage: 0, activity: -1, moves: 2 },
    2: { type: 'UNIT_WARRIOR', x: 4, y: 1, id: 2, damage: 0, activity: -1, moves: 2 },
  }
  const w = snap({
    units,
    readyUnit: 1,
    unitActions: { 1: ['found_city', 'skip_unit'], 2: ['skip_unit'] },
    settlerSites: [{ unit_id: 1, x: 6, y: 1, fresh_water: true, distance: 1 }],
    unitMoveOptions: { 1: [{ x: 6, y: 1 }], 2: [{ x: 3, y: 1 }] },
  }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  assert.equal(candidates(w, m, baseline)[0].code, 'move_unit')
  assert.equal(m.tasks[1]?.purpose, 'settle')
  w.readyUnit = 2
  assert.equal(candidates(w, m, baseline)[0].code, 'skip_unit')
  w.readyUnit = 1
  w.cities = {}
  assert.equal(candidates(w, m, baseline)[0].code, 'found_city')
})
test('only surplus luxuries are offered, contacts cool down and war disallows exchanges', () => {
  const w = snap({
    luxuryResources: { RESOURCE_SILK: 2 },
    extraLuxuries: { RESOURCE_SILK: 1 },
    metCivs: [{ player_id: 2, leader: 'test', name: 'test', at_war: false, relationship: 0 }],
    diplomacyDetails: [
      {
        player_id: 2,
        civ_type: 'test',
        leader_type: 'test',
        available_actions: ['MAKE_DEAL', 'MAKE_PEACE', 'DECLARE_FRIEND'],
        is_friend: false,
        has_delegation: false,
        has_embassy: false,
        gold: 0,
        gold_per_turn: 0,
        incoming_deal: null,
        luxury_resources: { RESOURCE_SALT: 2 },
        our_tradeable_resources: [{ kind: 'LUXURY', item: 'RESOURCE_SILK', duration: 30, max_amount: 1 }],
        tradeable_resources: [{ kind: 'LUXURY', item: 'RESOURCE_SALT', duration: 30, max_amount: 1 }],
      },
    ],
  }).world
  const m = initialMemory()
  const top = () => candidates(w, m, baseline)[0]
  assert.equal(top().code, 'propose_exchange')
  w.luxuryResources!.RESOURCE_SILK = 1
  assert.equal(top().code, 'end_turn')
  w.metCivs[0].relationship = 10
  assert.equal(top().args.interaction, 'DECLARE_FRIEND')
  m.contacts = { 2: 10 }
  assert.equal(top().code, 'end_turn')
  w.turn = 11
  w.metCivs[0].at_war = true
  m.alarm = true
  assert.equal(top().args.interaction, 'MAKE_PEACE')
})

test('directed training never substitutes an unrelated action and uses the same evaluation scope', async () => {
  const base = settings({ mode: 'cycle' })
  const focused = settings({ ...base, trainingAction: 'trade_route' })
  assert.equal(scopeFor(focused), scopeFor(base))
  assert.throws(() => settings({ ...base, trainingAction: 'end_turn' }))
  const f = fixture(snap({ ...finished().world, turn: 62 }))
  const result = await play(
    snap({ turn: 61, availableResearch: ['TECH_WRITING', 'TECH_MINING'] }),
    { ...f.config, trainAt: 1, trainingAction: focused.trainingAction },
    f.io,
  )
  assert.equal(result.branch, undefined)
  assert.equal(result.result, 'won')
})
test('branch windows use each own turn once, with no horizon label for a missing observation', async () => {
  const initial = snap({ availableResearch: ['TECH_WRITING', 'TECH_MINING'] })
  const turns = Array.from({ length: 40 }, (_, i) => {
    const s = snap({
      turn: i + 2,
      militaryStrength: 40,
      economy: { science_per_turn: i + 1, culture_per_turn: 1 } as WorldState['economy'],
    })
    s.world.cities[1].productionObserved = true
    s.world.cities[1].productionYield = 2
    return s
  })
  const run = async () => {
    const f = fixture(...turns, snap({ ...finished().world, turn: 42 }))
    return (await play(initial, { ...f.config, trainAt: 1 }, f.io)).branch!
  }
  const full = await run()
  assert.equal(full.short?.science, 210)
  assert.equal(full.horizon?.science, 820)
  assert.equal(full.horizon?.production, 80)
  turns[32].world.cities[1].productionObserved = false
  assert.equal((await run()).horizon, undefined)
})

test('screen rejects new city losses and a missing rate even with higher science', () => {
  const base = { science: 100, production: 100, pop: 9, rate: 4 }
  const pairs = Array.from({ length: 11 }, (_, i) => ({
    stable: base,
    candidate: { ...base, science: i < 3 ? 100 : 110, lostCity: i === 9 },
  }))
  assert.match(scienceScreen(pairs).reason, /失城/)
  pairs[9].candidate.lostCity = false
  pairs[9].candidate.rate = NaN
  assert.equal(scienceScreen(pairs).passed, false)
})
test('an unverified resource commitment prevents a second purchase against stale funds', async () => {
  const f = fixture(finished())
  const s = snap({
    visibleHostiles: [{ x: 1, y: 0 }],
    economy: { gold: 200 } as WorldState['economy'],
    purchaseOptions: {
      1: [
        { item: 'UNIT_ARCHER', cost: 100, currency: 'gold' },
        { item: 'UNIT_SLINGER', cost: 75, currency: 'gold' },
      ],
    },
  })
  const original = f.io.act
  f.io.act = async (...args) => ({ ...(await original(...args)), status: 'unverified' })
  const end = await play(s, f.config, f.io)
  assert.equal(end.result, 'incomplete')
  assert.deepEqual(f.writes, ['purchase_item'])
})

test('a bounded practice stops before the first write on the next turn and cannot count as a win', async () => {
  const f = fixture(snap({ turn: 2 }), snap({ turn: 3 }))
  const end = await play(snap(), { ...f.config, stopBeforeTurn: 3 }, f.io)
  assert.equal(end.result, 'practice')
  assert.deepEqual(f.writes, ['end_turn', 'end_turn'])
  assert.equal(settings({ mode: 'play', source: 'current', practiceTurns: 2 }).practiceTurns, 2)
  assert.equal(settings({ mode: 'deity', practiceTurns: 2 }).practiceTurns, 0)
  assert.throws(() => settings({ mode: 'play', source: 'current', practiceTurns: -1 }))
})

test('a delayed governor notification prevents unrelated unit orders until the point is visible', async () => {
  const blocker = 'ENDTURN_BLOCKING_GOVERNOR_APPOINTMENT'
  const waiting = snap({
    blocker,
    governors: { points_available: 0, appointed: [], available_to_appoint: [] },
    readyUnit: 1,
    units: { 1: { id: 1, x: 0, y: 1, type: 'UNIT_SETTLER', damage: 0, moves: 2, activity: -1 } },
    unitMoveOptions: { 1: [{ x: 1, y: 1 }] },
  })
  const ready = snap({
    blocker,
    governors: { points_available: 1, appointed: [], available_to_appoint: ['GOVERNOR_THE_EDUCATOR'] },
  })
  const f = fixture(waiting, ready, finished())
  assert.equal((await play(waiting, f.config, f.io)).result, 'won')
  assert.deepEqual(f.writes, ['appoint_governor'])
})
test('a late unit move is observed passively and never redirected while outstanding', async () => {
  const s = snap({
    readyUnit: 1,
    units: { 1: { id: 1, x: 0, y: 1, type: 'UNIT_WARRIOR', damage: 0, moves: 2, activity: -1 } },
    unitMoveOptions: {
      1: [
        { x: 1, y: 1 },
        { x: 2, y: 1 },
      ],
    },
  })
  const arrived = structuredClone(s)
  arrived.world.units[1].x = 1
  arrived.world.units[1].moves = 0
  const f = fixture(s, s, arrived, finished())
  let confirmed = false
  const run = f.io.act
  f.io.act = async (...args) => ({ ...(await run(...args)), status: 'unverified' })
  f.io.late = async (receipt) => {
    confirmed = receipt.status === 'confirmed' && receipt.evidence.reached_exact === true
  }
  await play(s, f.config, f.io)
  assert.equal(confirmed, true)
  assert.deepEqual(f.writes, ['move_unit'])
})
test('a queued command is not a successful movement label and only the requested destination clears it', async () => {
  const { trackMove } = await import('../autonomy/tactics.js')
  const w = snap({
    units: { 1: { id: 1, x: 0, y: 1, type: 'UNIT_WARRIOR', damage: 0, moves: 1, activity: 1797587246 } },
  }).world
  const q = structuredClone(w)
  q.units[1].activity = 1225574625
  const move = { id: 'd', unit: 1, session: w.session, x: 1, y: 1, turn: w.turn }
  const result = evaluateActionEvidence('move_unit', { unit_id: 1, x: 1, y: 1 }, w, q, true)
  assert.equal(result.status, 'unverified')
  assert.equal(result.evidence.queued, true)
  assert.equal(trackMove(move, q), 'queued')
  q.turn++
  q.units[1].x = 1
  assert.equal(trackMove(move, q), 'arrived')
  q.session = 'changed'
  assert.equal(trackMove(move, q), 'unknown')
})
test('a lone warrior patrols near home and two threatened cities receive distinct guards', () => {
  const u = { id: 3, x: 5, y: 0, type: 'UNIT_WARRIOR', damage: 0, moves: 1, activity: -1 }
  const w = snap({
    units: { 3: u },
    unitMoveOptions: {
      3: [
        { x: 4, y: 0 },
        { x: 6, y: 0 },
      ],
    },
  }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  assert.equal(
    candidates(w, m, baseline).some((a) => a.args.x === 6),
    false,
  )
  w.cities[2] = { ...w.cities[1], id: 2, x: 10 }
  w.units[4] = { ...u, id: 4, x: 9 }
  w.visibleHostiles = [
    { x: 1, y: 0 },
    { x: 11, y: 0 },
  ]
  updateStrategy(w, m, 'science')
  assert.equal(m.posts?.[3], 1)
  assert.equal(m.posts?.[4], 2)
})

test('Qin T24–T32: a settler founds on arrival even when the sample only shows the previous freshwater tile', () => {
  for (const crossesTurn of [false, true]) {
    const unit = { id: 262146, x: 34, y: 17, damage: 0, moves: 2, activity: 1797587246, type: 'UNIT_SETTLER' }
    const makeSite = (x: number) => ({ unit_id: unit.id, x, y: 17, distance: 1, fresh_water: true, ring1_prod: 5 })
    const w = snap({
      turn: 24,
      readyUnit: unit.id,
      units: { [unit.id]: unit },
      unitActions: { [unit.id]: ['skip_unit', 'found_city'] },
      settlerSites: [makeSite(33)],
      unitMoveOptions: { [unit.id]: [{ x: 33, y: 17 }] },
    }).world
    const m = initialMemory()
    updateStrategy(w, m, 'growth')
    assert.equal(candidates(w, m, baseline)[0].code, 'move_unit')
    unit.x = 33
    if (crossesTurn) w.turn++
    w.settlerSites = [makeSite(34)]
    w.unitMoveOptions = { [unit.id]: [{ x: 34, y: 17 }] }
    updateStrategy(w, m, 'growth')
    const actions = candidates(w, m, baseline)
    assert.equal(actions[0].code, 'found_city')
    assert.ok(!actions.some((a) => a.code === 'move_unit'))
  }
})

test('T38 movement settlement accepts a late movement debit only from the commanded unit and tile', async () => {
  const { movementSettled } = await import('../autonomy/game.js')
  const before = snap({
    units: { 1: { id: 1, x: 34, y: 13, moves: 1, damage: 0, type: 'UNIT_SLINGER', activity: 1225574625 } },
  }).world
  const after = structuredClone(before)
  after.units[1].moves = 0
  after.units[1].activity = 1797587246
  const move = {
    code: 'move_unit',
    args: { unit_id: 1, x: 34, y: 13 },
    prior: 0,
    value: 0,
    priority: 120,
    task: '单位',
    key: 'move',
    x: {},
  }
  assert.ok(movementSettled(before, after, move))
  after.units[1].x = 35
  assert.ok(!movementSettled(before, after, move))
  after.units[1].x = 34
  after.cities[1].population = 6
  assert.ok(!movementSettled(before, after, move))
})

test('strategies select distinct native actions, switch at eight turns and stop on invasion', async () => {
  const { strategies, phaseAt } = await import('../autonomy/strategy.js')
  const w = snap({ availableProduction: { 1: ['BUILDING_LIBRARY', 'BUILDING_WORKSHOP'] } }).world
  const m = initialMemory()
  updateStrategy(w, m, 'science')
  const orders = candidates(w, m, baseline)
  const plans = strategies(w, m, orders, baseline)
  assert.equal(plans.length, 2)
  assert.equal(plans[0].order.args.item, 'BUILDING_LIBRARY')
  assert.equal(plans[1].order.args.item, 'BUILDING_WORKSHOP')
  const learned = { ...baseline, heads: { strategy: { industry: 1 } }, actions: ['strategy'] }
  assert.equal(strategies(w, m, orders, learned)[0].order.args.item, 'BUILDING_WORKSHOP')
  m.program = plans[1].program
  m.programReview = 17
  assert.equal(phaseAt(m, 8), 'industry')
  assert.equal(phaseAt(m, 9), 'expansion')
  assert.equal(phaseAt(m, 17), undefined)
  assert.equal(candidates(w, m, baseline)[0].args.item, 'BUILDING_WORKSHOP')
  w.visibleHostiles = [{ x: 1, y: 0 }]
  updateStrategy(w, m, 'science')
  assert.equal(m.program, undefined)
  assert.equal(strategies(w, m, orders, learned).length, 0)
})

test('Qin T61: a dismissed notification cannot authorise a second dedication while the first is settling', async () => {
  const choices = ['COMMEMORATION_CULTURAL', 'COMMEMORATION_INFRASTRUCTURE'].map((item) => ({ name: item, item }))
  const initial = snap({
    turn: 61,
    canEnd: false,
    blocker: 'ENDTURN_BLOCKING_COMMEMORATION_AVAILABLE',
    dedications: { remaining: 1, choices, active: [] },
  })
  const cleared = snap({ turn: 61, dedications: initial.world.dedications })
  const chosen = candidates(initial.world, initialMemory(), baseline)[0]
  const settled = snap({
    turn: 61,
    dedications: { remaining: 0, choices: [], active: [String(chosen.args.item)] },
  })
  for (const resolved of [true, false]) {
    const f = fixture(cleared, ...(resolved ? [settled, snap({ turn: 62 })] : []))
    const run = f.io.act
    f.io.act = async (...args) => ({ ...(await run(...args)), status: 'unverified', afterWorld: cleared.world })
    let late = 0
    f.io.late = async (receipt) => {
      assert.equal(receipt.status, 'confirmed')
      late++
    }
    const end = await play(initial, { ...f.config, stopBeforeTurn: 62 }, f.io)
    assert.deepEqual(f.writes, ['choose_dedication'])
    assert.equal(late, Number(resolved))
    assert.equal(end.result, resolved ? 'practice' : 'incomplete')
  }
})

test('review only flags a confirmed short round trip by the same unit and reports interruptions separately', () => {
  const final = snap({ turn: 30 })
  const selected = {
    task: '移动',
    code: 'move_unit',
    args: { unit_id: 1, x: 1, y: 2 },
    key: 'a',
    priority: 1,
    x: {},
    prior: 0,
    value: 0,
  }
  const rows = [1, 2, 1, 2].map((x, i) => ({
    turn: 24 + i,
    context: context(final.world, initialMemory(), selected),
    choices: [],
    selected: { ...selected, args: { ...selected.args, x } },
    receipt: { status: 'confirmed', summary: '', queued: i === 0, delayed: i === 1 },
  }))
  const end = { result: 'intervened' as const, reason: '手动停止', final, recovered: 0 }
  const review = analyze(rows, end)
  assert.equal(review.loops, 1)
  assert.equal(review.queuedArrivals, 1)
  assert.equal(review.delayed, 1)
  assert.deepEqual(
    review.findings.map((f) => [f.kind, f.turn]),
    [
      ['interrupted', 30],
      ['movement', 24],
    ],
  )
  rows[2].selected.args.unit_id = 2
  assert.equal(analyze(rows, end).loops, 0)
  rows[2].selected.args.unit_id = 1
  rows[2].receipt.status = 'queued'
  assert.equal(analyze(rows, end).loops, 0)
  rows[2].receipt.status = 'confirmed'
  rows[3].turn = 35
  assert.equal(analyze(rows, end).loops, 0)
})

test('economic and cultural symptoms guide exploration only from development losses', () => {
  const final = snap({ turn: 60 })
  const selected = candidates(final.world, initialMemory(), baseline)[0]
  const rows = Array.from({ length: 40 }, (_, i) => ({
    turn: i + 20,
    selected,
    choices: [selected],
    context: { ...context(final.world, initialMemory(), selected), income: 1, production: 10 },
    receipt: { status: 'confirmed', summary: '' },
  }))
  const end = { result: 'lost' as const, reason: '失败', recovered: 0, final }
  assert.equal(analyze(rows, end).focus, 'industry')
  assert.equal(analyze(rows, { ...end, reason: 'VICTORY_CULTURE' }).focus, 'culture')
  for (const r of rows.slice(-6)) r.context.income = -1
  assert.equal(analyze(rows, end).focus, 'gold')
  assert.equal(analyze(rows, { ...end, result: 'practice' }).focus, 'open')
  for (const axis of ['GOLD', 'INDUSTRY', 'CULTURE']) {
    assert.equal(chooseFocus([axis]).focus, 'open')
    assert.equal(chooseFocus([axis, axis]).focus, axis.toLowerCase())
  }
})

test('a stop during end_turn reports the verified new turn and never acts there or adopts another session', async () => {
  for (const session of ['s', 'changed']) {
    const f = fixture()
    const run = f.io.act
    const advancedObservation = snap({ turn: 34, session })
    f.io.cancelled = () => f.writes.length > 0
    f.io.act = async (...args) => ({
      ...(await run(...args)),
      advancedObservation,
      afterWorld: advancedObservation.world,
    })
    const end = await play(snap({ turn: 33 }), f.config, f.io)
    assert.equal(end.result, 'intervened')
    assert.equal(end.final.world.turn, session === 's' ? 34 : 33)
    assert.deepEqual(f.writes, ['end_turn'])
  }
})

test('a stop during the first observation of the new turn keeps that snapshot without another write', async () => {
  const next = snap({ turn: 34 })
  const f = fixture(next)
  let stopped = false
  f.io.persist = async (w) => {
    stopped = w.turn === 34
  }
  f.io.cancelled = () => stopped
  const end = await play(snap({ turn: 33 }), f.config, f.io)
  assert.equal(end.result, 'intervened')
  assert.equal(end.final, next)
  assert.deepEqual(f.writes, ['end_turn'])
})

test('attack evidence confirms ranged kills, city kills, and wall damage, and rejects unchanged attacks', () => {
  const rangedBefore = snap({
    combatObserved: true,
    units: {
      '10': { id: 10, type: 'UNIT_ARCHER', x: 1, y: 1, moves: 2, damage: 0, activity: -1 },
    },
    visibleHostiles: [{ id: 7, owner: 1, x: 2, y: 1, damage: 60, wall_damage: 0 }],
  }).world
  const rangedKilled = structuredClone(rangedBefore)
  rangedKilled.visibleHostiles = []
  rangedKilled.units['10'].moves = 0
  assert.equal(
    evaluateActionEvidence('ranged_attack', { unit_id: 10, x: 2, y: 1 }, rangedBefore, rangedKilled, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('ranged_attack', { unit_id: 10, x: 2, y: 1 }, rangedBefore, rangedBefore, true).status,
    'unverified',
  )

  const cityBefore = snap({
    combatObserved: true,
    visibleHostiles: [{ id: 8, owner: 1, x: 2, y: 2, damage: 50, wall_damage: 0 }],
    attackOptions: [{ action: 'city_ranged_attack', parameters: { city_id: 1, x: 2, y: 2 } }],
  }).world
  const cityKilled = structuredClone(cityBefore)
  cityKilled.visibleHostiles = []
  cityKilled.attackOptions = []
  assert.equal(
    evaluateActionEvidence('city_ranged_attack', { city_id: 1, x: 2, y: 2 }, cityBefore, cityKilled, true).status,
    'confirmed',
  )

  const wallDamaged = structuredClone(cityBefore)
  wallDamaged.visibleHostiles[0].wall_damage = 25
  assert.equal(
    evaluateActionEvidence('city_ranged_attack', { city_id: 1, x: 2, y: 2 }, cityBefore, wallDamaged, true).status,
    'confirmed',
  )
})

test('a 4-resolution world congress session submits all votes and submits turn without stalling', async () => {
  const resolutions = [1, 2, 3, 4].map((n) => ({
    hash: 100 + n,
    type: `WC_RES_${n}`,
    name: `议案${n}`,
    options: 2,
  }))
  const voting = snap({
    turn: 120,
    canEnd: false,
    blocker: 'ENDTURN_BLOCKING_WORLD_CONGRESS_SESSION',
    worldCongress: { voting_open: true, favor: 80, resolutions },
  })
  const f = fixture(voting, voting, voting, voting, voting, snap({ turn: 121 }))
  const run = f.io.act
  f.io.act = async (s, choices, selected, m, strategy) => {
    const out = await run(s, choices, selected, m, strategy)
    if (selected.code === 'congress_vote') {
      return { ...out, status: 'unverified', submitStatus: 'submitted', afterWorld: voting.world }
    }
    return { ...out, status: 'confirmed', submitStatus: 'submitted', afterWorld: snap({ turn: 121 }).world }
  }
  const end = await play(voting, { ...f.config, stopBeforeTurn: 121 }, f.io)
  assert.equal(end.result, 'practice')
  assert.deepEqual(f.writes, [
    'congress_vote',
    'congress_vote',
    'congress_vote',
    'congress_vote',
    'congress_submit',
  ])
})

test('Qin T94: government change runs at most once per turn and soft blocker allows end_turn', () => {
  const w = snap({
    turn: 94,
    canEnd: true,
    blocker: 'ENDTURN_BLOCKING_CONSIDER_GOVERNMENT_CHANGE',
    availableGovernments: ['GOVERNMENT_AUTOCRACY', 'GOVERNMENT_CLASSICAL_REPUBLIC'],
    policies: ['POLICY_DISCIPLINE'],
    availablePolicies: {},
  }).world
  const m = initialMemory()
  const first = candidates(w, m, baseline)
  assert.equal(first[0].code, 'change_government')
  m.tried.push(first[0].key)
  const afterChange = candidates(w, m, baseline)
  assert.ok(!afterChange.some((c) => c.code === 'change_government'))
  assert.ok(afterChange.some((c) => c.code === 'end_turn'))
})

test('Qin T93: great person is only activated when unitActions advertises activate_great_person', () => {
  const base = snap({
    turn: 93,
    units: {
      '786435': { id: 786435, type: 'UNIT_GREAT_SCIENTIST', x: 38, y: 15, moves: 4, damage: 0, activity: -1 },
    },
    unitActions: { '786435': ['skip_unit'] },
  }).world
  assert.ok(!candidates(base, initialMemory(), baseline).some((c) => c.code === 'activate_great_person'))

  const ready = snap({
    ...base,
    unitActions: { '786435': ['activate_great_person', 'skip_unit'] },
  }).world
  assert.ok(candidates(ready, initialMemory(), baseline).some((c) => c.code === 'activate_great_person'))
})

test('repeatable district projects do not outrank permanent infrastructure while victory projects stay highest', () => {
  const w = snap({
    turn: 186,
    cities: {
      '1': {
        id: 1,
        name: '北京',
        x: 1,
        y: 1,
        population: 8,
        productionType: '',
        productionHash: 0,
        productionYield: 20,
        turnsLeft: -1,
        defense: 30,
        food: 16,
        science: 10,
        gold: 8,
        loyalty: 100,
      },
    },
    availableProduction: {
      '1': [
        'PROJECT_ENHANCE_DISTRICT_CAMPUS',
        'BUILDING_UNIVERSITY',
        'BUILDING_MONUMENT',
        'DISTRICT_INDUSTRIAL_ZONE',
      ],
    },
    productionOptions: {
      '1': [
        { item: 'PROJECT_ENHANCE_DISTRICT_CAMPUS', turns: 4, cost: 80, progress: 0 },
        { item: 'BUILDING_UNIVERSITY', turns: 12, cost: 240, progress: 0 },
        { item: 'BUILDING_MONUMENT', turns: 3, cost: 60, progress: 0 },
        { item: 'DISTRICT_INDUSTRIAL_ZONE', turns: 10, cost: 200, progress: 0 },
      ],
    },
    placementCandidates: [
      {
        city_id: 1,
        items: [
          {
            item: 'DISTRICT_INDUSTRIAL_ZONE',
            kind: 'DISTRICT',
            turns: 10,
            valid_tiles: [{ x: 2, y: 1, adjacency: 2 }],
          },
        ],
      },
    ],
  }).world
  const m = initialMemory()
  m.goal = 'science'
  const byItem = new Map(
    candidates(w, m, baseline)
      .filter((c) => c.code === 'set_production')
      .map((c) => [String(c.args.item), c.value]),
  )
  const filler = byItem.get('PROJECT_ENHANCE_DISTRICT_CAMPUS')!
  assert.ok(byItem.get('BUILDING_UNIVERSITY')! > filler)
  assert.ok(byItem.get('BUILDING_MONUMENT')! > filler)
  assert.ok(byItem.get('DISTRICT_INDUSTRIAL_ZONE')! > filler)

  w.availableProduction['1'].push('PROJECT_LAUNCH_EARTH_SATELLITE')
  w.productionOptions!['1'].push({
    item: 'PROJECT_LAUNCH_EARTH_SATELLITE',
    turns: 15,
    cost: 900,
    progress: 0,
  })
  const withVictory = candidates(w, m, baseline).filter((c) => c.code === 'set_production')
  assert.equal(withVictory[0].args.item, 'PROJECT_LAUNCH_EARTH_SATELLITE')
})

test('T44: trapped stacked unit skips illegal skip_unit and asks fortified ring-1 neighbor to step aside', () => {
  const w = snap({
    turn: 44,
    blocker: 'ENDTURN_BLOCKING_UNITS',
    canEnd: true,
    readyUnit: 1703952,
    units: {
      '1245189': { id: 1245189, type: 'UNIT_ARCHER', x: 29, y: 16, moves: 2, damage: 0, activity: -793848223 },
      '1703952': { id: 1703952, type: 'UNIT_ARCHER', x: 29, y: 16, moves: 2, damage: 0, activity: 1797587246 },
      '1376264': { id: 1376264, type: 'UNIT_WARRIOR', x: 30, y: 16, moves: 2, damage: 0, activity: -793848223 },
    },
    unitActions: {
      '1703952': [],
      '1245189': ['alert_unit'],
      '1376264': ['alert_unit'],
    },
    unitMoveOptions: {
      '1703952': [],
      '1245189': [],
      '1376264': [{ x: 31, y: 17 }],
    },
  }).world
  const opts = candidates(w, initialMemory(), baseline)
  assert.ok(!opts.some((c) => c.code === 'skip_unit'))
  assert.ok(opts.some((c) => c.code === 'move_unit' && c.args.unit_id === 1376264 && c.args.x === 31 && c.args.y === 17))
})

test('civilian hostiles do not trigger alarm and surplus combat units curb wartime archer spam', () => {
  const baseCity = {
    id: 1,
    name: '西安',
    x: 25,
    y: 17,
    population: 6,
    productionType: '',
    productionHash: 0,
    productionYield: 15,
    turnsLeft: -1,
    defense: 30,
    food: 12,
    science: 8,
    gold: 6,
    loyalty: 100,
  }
  const builderThreat = snap({
    turn: 44,
    cities: { '1': baseCity },
    visibleHostiles: [{ id: 1, owner: 63, type: 'UNIT_BUILDER', x: 26, y: 17, damage: 0 }],
  }).world
  const m1 = initialMemory()
  updateStrategy(builderThreat, m1, 'science')
  assert.equal(m1.alarm, false)

  const units: Record<string, WorldState['units'][string]> = {}
  for (let i = 1; i <= 8; i++) {
    units[String(i)] = { id: i, type: 'UNIT_ARCHER', x: 20 + i, y: 17, moves: 2, damage: 0, activity: -1 }
  }
  const surplusAlarm = snap({
    turn: 44,
    cities: { '1': baseCity },
    units,
    visibleHostiles: [{ id: 99, owner: 63, type: 'UNIT_WARRIOR', x: 26, y: 17, damage: 0 }],
    availableProduction: { '1': ['UNIT_ARCHER', 'BUILDING_WALLS', 'BUILDING_LIBRARY'] },
    productionOptions: {
      '1': [
        { item: 'UNIT_ARCHER', turns: 4, cost: 60, progress: 0 },
        { item: 'BUILDING_WALLS', turns: 6, cost: 80, progress: 0 },
        { item: 'BUILDING_LIBRARY', turns: 6, cost: 90, progress: 0 },
      ],
    },
  }).world
  const m2 = initialMemory()
  updateStrategy(surplusAlarm, m2, 'science')
  assert.equal(m2.alarm, true)
  const prod = candidates(surplusAlarm, m2, baseline).filter((c) => c.code === 'set_production')
  assert.equal(prod[0].args.item, 'BUILDING_WALLS')
  assert.ok(prod.findIndex((c) => c.args.item === 'UNIT_ARCHER') > 0)
})

test('T27/T51: REPAIR maps to repair_improvement and move_unit skips tiles occupied by visible hostiles', () => {
  const w = snap({
    turn: 51,
    readyUnit: 1507343,
    units: {
      '1507343': { id: 1507343, type: 'UNIT_WARRIOR', x: 11, y: 14, moves: 2, damage: 40, activity: -1 },
      '917512': { id: 917512, type: 'UNIT_BUILDER', x: 5, y: 5, moves: 2, damage: 0, activity: -1 },
    },
    unitActions: {
      '1507343': ['skip_unit', 'fortify_unit'],
      '917512': ['skip_unit'],
    },
    unitMoveOptions: {
      '1507343': [
        { x: 10, y: 14 },
        { x: 12, y: 14 },
      ],
    },
    visibleHostiles: [{ id: 851980, owner: 63, type: 'UNIT_WARRIOR', x: 10, y: 14, damage: 44 }],
    builderTasks: [
      {
        unit_id: 917512,
        x: 5,
        y: 5,
        charges: 3,
        can_build_here: ['REPAIR', 'IMPROVEMENT_FARM'],
        nearby_targets: [],
      },
    ],
  }).world
  const moveOpts = candidates(w, initialMemory(), baseline).filter(
    (c) => c.code === 'move_unit' && c.args.unit_id === 1507343,
  )
  assert.ok(!moveOpts.some((c) => c.args.x === 10 && c.args.y === 14))
  assert.ok(moveOpts.some((c) => c.args.x === 12 && c.args.y === 14))

  const builderWorld = { ...w, readyUnit: 917512 }
  const bOpts = candidates(builderWorld, initialMemory(), baseline)
  assert.ok(!bOpts.some((c) => c.code === 'build_improvement' && c.args.item === 'REPAIR'))
  assert.ok(bOpts.some((c) => c.code === 'repair_improvement' && c.args.unit_id === 917512))
  assert.ok(bOpts.some((c) => c.code === 'build_improvement' && c.args.item === 'IMPROVEMENT_FARM'))
})

test('T93: confirmed send_envoy can repeat for the same city-state and envoy blocker allows end_turn fallback', async () => {
  const cs = [{ player_id: 2, name: '普雷斯拉夫', category: 'militaristic', envoys_sent: 6, is_suzerain: true, at_war: false }]
  const makeState = (envoys: number, sent: number) =>
    snap({
      turn: 93,
      blocker: envoys > 0 ? 'ENDTURN_BLOCKING_GIVE_INFLUENCE_TOKEN' : 'NO_ENDTURN_BLOCKING',
      canEnd: true,
      cityStates: [{ ...cs[0], envoys_sent: sent }],
      economy: {
        gold: 100,
        gold_per_turn: 10,
        science_per_turn: 20,
        culture_per_turn: 15,
        faith: 0,
        faith_per_turn: 0,
        iron: 0,
        iron_per_turn: 0,
        horses: 0,
        horses_per_turn: 0,
        envoys_available: envoys,
        government: '寡头政体',
        era_score: 0,
      },
    })
  const f = fixture(makeState(1, 7), makeState(0, 8), snap({ turn: 94 }))
  const end = await play(makeState(2, 6), { ...f.config, stopBeforeTurn: 94 }, f.io)
  assert.equal(end.result, 'practice')
  assert.deepEqual(f.writes, ['send_envoy', 'send_envoy', 'end_turn'])

  const allAtWar = makeState(1, 0)
  allAtWar.world.cityStates[0].at_war = true
  assert.ok(candidates(allAtWar.world, initialMemory(), baseline).some((c) => c.code === 'end_turn'))
})

test('T91: routine backup save re-observes fresh state before acting', async () => {
  const beforeSave = snap({
    turn: 91,
    governors: { points_available: 0, appointed: [], available_to_appoint: ['GOVERNOR_THE_DEFENDER'] },
  })
  const afterSave = snap({
    turn: 91,
    governors: { points_available: 1, appointed: [], available_to_appoint: ['GOVERNOR_THE_DEFENDER'] },
  })
  const settledAfterAppoint = snap({
    turn: 91,
    governors: { points_available: 0, appointed: [], available_to_appoint: [] },
  })
  const f = fixture(afterSave, settledAfterAppoint, snap({ turn: 92 }))
  let saved = 0
  f.io.save = async () => {
    saved++
  }
  const end = await play(beforeSave, { ...f.config, saveEvery: 20, stopBeforeTurn: 92 }, f.io)
  assert.equal(saved, 1)
  assert.equal(end.result, 'practice')
  assert.deepEqual(f.writes, ['appoint_governor', 'end_turn'])
})

test('great scientist moves toward completed campus, activates at 159, and skips without wandering when idle', () => {
  const baseUnit = { id: 90, type: 'UNIT_GREAT_SCIENTIST', x: 1, y: 1, moves: 4, damage: 0, activity: -1 }
  // Moves strictly closer to completed campus (4,1).
  const moving = snap({
    readyUnit: 90,
    units: { 90: baseUnit },
    unitActions: { 90: ['skip_unit'] },
    unitMoveOptions: {
      90: [
        { x: 0, y: 1 },
        { x: 2, y: 1 },
      ],
    },
    completedDistrictSites: [{ city_id: 1, item: 'DISTRICT_CAMPUS', x: 4, y: 1 }],
  })
  const moveCands = candidates(moving.world, initialMemory(), baseline)
  assert.equal(moveCands[0].code, 'move_unit')
  assert.deepEqual(moveCands[0].args, { unit_id: 90, x: 2, y: 1 })
  assert.ok(!moveCands.some((c) => c.code === 'move_unit' && c.args.x === 0))

  // Activates at priority 159 when available.
  const activate = snap({
    readyUnit: 90,
    units: { 90: { ...baseUnit, x: 4, y: 1 } },
    unitActions: { 90: ['activate_great_person', 'skip_unit'] },
    completedDistrictSites: [{ city_id: 1, item: 'DISTRICT_CAMPUS', x: 4, y: 1 }],
  })
  const actCands = candidates(activate.world, initialMemory(), baseline)
  assert.equal(actCands[0].code, 'activate_great_person')
  assert.equal(actCands[0].priority, 159)

  // Already on campus without activation -> skips instead of wandering.
  const onCampus = snap({
    readyUnit: 90,
    units: { 90: { ...baseUnit, x: 4, y: 1 } },
    unitActions: { 90: ['skip_unit'] },
    unitMoveOptions: { 90: [{ x: 3, y: 1 }] },
    completedDistrictSites: [{ city_id: 1, item: 'DISTRICT_CAMPUS', x: 4, y: 1 }],
  })
  const onCampusCands = candidates(onCampus.world, initialMemory(), baseline)
  assert.equal(onCampusCands[0].code, 'skip_unit')
  assert.ok(!onCampusCands.some((c) => c.code === 'move_unit'))

  // No matching campus -> skips instead of wandering.
  const noCampus = snap({
    readyUnit: 90,
    units: { 90: baseUnit },
    unitActions: { 90: ['skip_unit'] },
    unitMoveOptions: { 90: [{ x: 2, y: 1 }] },
    completedDistrictSites: [],
  })
  const noCampusCands = candidates(noCampus.world, initialMemory(), baseline)
  assert.equal(noCampusCands[0].code, 'skip_unit')
  assert.ok(!noCampusCands.some((c) => c.code === 'move_unit'))
})

test('peacetime unit upgrade respects treasury buffer and fiscal health', () => {
  const mkEconomy = (gold: number, gpt: number) => ({
    gold,
    gold_per_turn: gpt,
    science_per_turn: 20,
    culture_per_turn: 10,
    faith: 0,
    faith_per_turn: 0,
    iron: 10,
    iron_per_turn: 2,
    horses: 0,
    horses_per_turn: 0,
    envoys_available: 0,
    government: 'GOVERNMENT_OLIGARCHY',
    era_score: 0,
  })
  const mkState = (gold: number, gpt: number) =>
    snap({
      readyUnit: 55,
      units: { 55: { id: 55, type: 'UNIT_SLINGER', x: 2, y: 2, moves: 2, damage: 0, activity: -1 } },
      unitActions: { 55: ['skip_unit'] },
      unitUpgrades: [{ unit_id: 55, to_type: 'UNIT_ARCHER', gold_cost: 30 }],
      economy: mkEconomy(gold, gpt),
    })

  // Sufficient buffer (200 - 0 - 120 = 80 >= 30) and healthy gpt.
  const ok = candidates(mkState(200, 5).world, initialMemory(), baseline)
  assert.equal(ok[0].code, 'upgrade_unit')
  assert.equal(ok[0].priority, 142)

  // Deeply negative gpt skips peacetime upgrade.
  const deficit = candidates(mkState(300, -3).world, initialMemory(), baseline)
  assert.ok(!deficit.some((c) => c.code === 'upgrade_unit'))

  // Insufficient buffer (140 - 0 - 120 = 20 < 30) skips peacetime upgrade.
  const tight = candidates(mkState(140, 5).world, initialMemory(), baseline)
  assert.ok(!tight.some((c) => c.code === 'upgrade_unit'))
})

test('negative gold_per_turn boosts gold buildings, penalizes troop spam, and caps secondary spaceports', () => {
  const mkEconomy = (gpt: number) => ({
    gold: 200,
    gold_per_turn: gpt,
    science_per_turn: 60,
    culture_per_turn: 30,
    faith: 0,
    faith_per_turn: 0,
    iron: 0,
    iron_per_turn: 0,
    horses: 0,
    horses_per_turn: 0,
    envoys_available: 0,
    government: 'GOVERNMENT_AUTOCRACY',
    era_score: 0,
  })
  const fiscalWorld = snap({
    economy: mkEconomy(-3),
    availableProduction: { 1: ['BUILDING_MARKET', 'UNIT_WARRIOR'] },
  }).world
  const fm = initialMemory()
  updateStrategy(fiscalWorld, fm, 'science')
  const prod = candidates(fiscalWorld, fm, baseline).filter((c) => c.code === 'set_production')
  const market = prod.find((c) => c.args.item === 'BUILDING_MARKET')!
  const warrior = prod.find((c) => c.args.item === 'UNIT_WARRIOR')!
  assert.ok(market.prior > warrior.prior)

  const spWorld = snap({
    economy: mkEconomy(20),
    cities: {
      1: {
        id: 1, name: 'Lead', x: 0, y: 0, population: 12, productionType: '', productionHash: 0,
        turnsLeft: -1, food: 5, productionYield: 50, science: 20, gold: 10, defense: 40, loyalty: 100,
      },
      2: {
        id: 2, name: 'Second', x: 5, y: 5, population: 8, productionType: '', productionHash: 0,
        turnsLeft: -1, food: 3, productionYield: 20, science: 10, gold: 5, defense: 30, loyalty: 100,
      },
    },
    cityDistricts: { 1: ['DISTRICT_SPACEPORT'] },
    placementCandidates: [
      {
        city_id: 2,
        items: [
          { item: 'DISTRICT_SPACEPORT', kind: 'DISTRICT', turns: 15, valid_tiles: [{ x: 6, y: 5, adjacency: 0 }] },
          { item: 'DISTRICT_CAMPUS', kind: 'DISTRICT', turns: 8, valid_tiles: [{ x: 6, y: 6, adjacency: 2 }] },
        ],
      },
    ],
  }).world
  const sm = initialMemory()
  updateStrategy(spWorld, sm, 'science')
  const spProd = candidates(spWorld, sm, baseline).filter((c) => c.code === 'set_production' && c.args.city_id === 2)
  const spaceport = spProd.find((c) => c.args.item === 'DISTRICT_SPACEPORT')!
  const campus = spProd.find((c) => c.args.item === 'DISTRICT_CAMPUS')!
  assert.ok(campus.prior > spaceport.prior)
})

test('upgrade_unit confirms multi-tier replacement when gold dropped by upgrade cost', () => {
  const mkEconomy = (gold: number) => ({
    gold,
    gold_per_turn: 5,
    science_per_turn: 20,
    culture_per_turn: 10,
    faith: 0,
    faith_per_turn: 0,
    iron: 10,
    iron_per_turn: 2,
    horses: 0,
    horses_per_turn: 0,
    envoys_available: 0,
    government: 'GOVERNMENT_OLIGARCHY',
    era_score: 0,
  })
  const before = snap({
    economy: mkEconomy(370.8),
    units: { 917513: { id: 917513, type: 'UNIT_SLINGER', x: 9, y: 13, moves: 2, damage: 0, activity: -1 } },
    unitUpgrades: [{ unit_id: 917513, to_type: 'UNIT_ARCHER', gold_cost: 150 }],
  }).world
  const afterSpent = snap({
    economy: mkEconomy(220.8),
    units: { 3014687: { id: 3014687, type: 'UNIT_CROSSBOWMAN', x: 9, y: 13, moves: 0, damage: 0, activity: -1 } },
  }).world
  const ok = evaluateActionEvidence('upgrade_unit', { unit_id: 917513 }, before, afterSpent, true)
  assert.equal(ok.status, 'confirmed')

  const afterNoSpend = snap({
    economy: mkEconomy(370.8),
    units: { 3014687: { id: 3014687, type: 'UNIT_CROSSBOWMAN', x: 9, y: 13, moves: 0, damage: 0, activity: -1 } },
  }).world
  const rejected = evaluateActionEvidence('upgrade_unit', { unit_id: 917513 }, before, afterNoSpend, true)
  assert.equal(rejected.status, 'unverified')
})

test('T101: 2-ring friendly traffic jam peels back ring-2 neighbor when ring-1 neighbors have no moves', () => {
  const units = {
    1: { id: 1, type: 'UNIT_SPEARMAN', x: 13, y: 12, moves: 2, damage: 0, activity: -1 },
    2: { id: 2, type: 'UNIT_SLINGER', x: 13, y: 12, moves: 0, damage: 0, activity: -1 },
    3: { id: 3, type: 'UNIT_ARCHER', x: 13, y: 11, moves: 2, damage: 0, activity: -1 },
    4: { id: 4, type: 'UNIT_ARCHER', x: 14, y: 13, moves: 2, damage: 0, activity: -1 },
  }
  const unitMoveOptions = {
    1: [],
    2: [],
    3: [],
    4: [{ x: 15, y: 14 }],
  }
  for (const blocker of ['ENDTURN_BLOCKING_UNITS', 'ENDTURN_BLOCKING_STACKED_UNITS']) {
    const world = snap({
      blocker,
      readyUnit: blocker === 'ENDTURN_BLOCKING_UNITS' ? 1 : null,
      units,
      unitActions: { 1: [], 2: [], 3: [], 4: [] },
      unitMoveOptions,
    }).world
    const cands = candidates(world, initialMemory(), baseline)
    assert.equal(cands[0].code, 'move_unit')
    assert.equal(cands[0].task, '疏通堆叠')
    assert.deepEqual(cands[0].args, { unit_id: 4, x: 15, y: 14 })
  }
})

test('wartime surplusTroops stops unit spam while keeping walls and infrastructure competitive', () => {
  const units: WorldState['units'] = {}
  for (let i = 1; i <= 8; i++) {
    units[i] = { id: i, type: 'UNIT_SPEARMAN', x: 1 + (i % 3), y: 1, moves: 0, damage: 0, activity: -1 }
  }
  const world = snap({
    units,
    visibleHostiles: [{ x: 2, y: 2, owner: 63, type: 'UNIT_CROSSBOWMAN' }],
    availableProduction: { 1: ['UNIT_SPEARMAN', 'BUILDING_WALLS', 'BUILDING_LIBRARY'] },
  }).world
  const m = initialMemory()
  updateStrategy(world, m, 'science')
  assert.equal(m.alarm, true)
  const prod = candidates(world, m, baseline).filter((c) => c.code === 'set_production')
  const spear = prod.find((c) => c.args.item === 'UNIT_SPEARMAN')!
  const walls = prod.find((c) => c.args.item === 'BUILDING_WALLS')!
  const library = prod.find((c) => c.args.item === 'BUILDING_LIBRARY')!
  assert.ok(walls.prior > spear.prior)
  assert.ok(library.prior > spear.prior)
})

test('T81: stacked builder without skip_unit moves itself off stacked tile and peel-back skips queued units', () => {
  // Part 1: stacked builder with no skip/fortify/sleep steps off its own tile.
  const world1 = snap({
    blocker: 'ENDTURN_BLOCKING_UNITS',
    readyUnit: 1245199,
    units: {
      1245199: { id: 1245199, type: 'UNIT_BUILDER', x: 12, y: 15, moves: 2, damage: 0, activity: -1 },
      2031641: { id: 2031641, type: 'UNIT_GREAT_WRITER', x: 12, y: 15, moves: 4, damage: 0, activity: -1 },
    },
    unitActions: { 1245199: [], 2031641: [] },
    unitMoveOptions: { 1245199: [{ x: 12, y: 14 }] },
    builderTasks: [],
  }).world
  const c1 = candidates(world1, initialMemory(), baseline)
  assert.equal(c1[0].code, 'move_unit')
  assert.deepEqual(c1[0].args, { unit_id: 1245199, x: 12, y: 14 })

  // Part 2: when trapped unit has no moves, peel-back skips neighbor with ongoing queued order (1225574625).
  const world2 = snap({
    blocker: 'ENDTURN_BLOCKING_UNITS',
    readyUnit: 1,
    units: {
      1: { id: 1, type: 'UNIT_SPEARMAN', x: 12, y: 15, moves: 2, damage: 0, activity: -1 },
      2: { id: 2, type: 'UNIT_SCOUT', x: 11, y: 15, moves: 1, damage: 0, activity: 1225574625 },
      3: { id: 3, type: 'UNIT_WARRIOR', x: 13, y: 15, moves: 2, damage: 0, activity: -1 },
    },
    unitActions: { 1: [], 2: ['skip_unit'], 3: ['skip_unit'] },
    unitMoveOptions: {
      1: [],
      2: [{ x: 10, y: 15 }],
      3: [{ x: 14, y: 15 }],
    },
  }).world
  const c2 = candidates(world2, initialMemory(), baseline)
  assert.equal(c2[0].code, 'move_unit')
  assert.equal(c2[0].task, '疏通堆叠')
  assert.deepEqual(c2[0].args, { unit_id: 3, x: 14, y: 15 })
})

test('scout spam is capped after first scout or turn 35', () => {
  const world = snap({
    turn: 40,
    units: { 1: { id: 1, type: 'UNIT_SCOUT', x: 2, y: 2, moves: 3, damage: 0, activity: -1 } },
    availableProduction: { 1: ['UNIT_SCOUT', 'BUILDING_LIBRARY'] },
  }).world
  const m = initialMemory()
  updateStrategy(world, m, 'science')
  const prod = candidates(world, m, baseline).filter((c) => c.code === 'set_production')
  const scout = prod.find((c) => c.args.item === 'UNIT_SCOUT')!
  const library = prod.find((c) => c.args.item === 'BUILDING_LIBRARY')!
  assert.ok(library.prior > scout.prior)
})
