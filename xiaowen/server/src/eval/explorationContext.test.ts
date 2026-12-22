import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUnitExplorationContext,
  buildUnitMovementHistories,
  compassDirection,
} from '../domain/explorationContext.js'
import { invokeLocalModelForTurn, normalizeTurnAdviceFromModelStream } from '../agent/turnAdvisor.js'
import { memory, risks, type Frame } from '../learning/policy.js'
import type { LiveInspectResult, LiveMapSnapshot, LiveMapTile } from '../bridge/mcpClient.js'
import type { WorldState } from '../domain/world.js'

function makeFrame(
  turn: number,
  units: Record<string, { id: number; type: string; x: number; y: number; moves?: number; damage?: number }>,
  overrides: Partial<WorldState> = {},
): Frame {
  const world: WorldState = {
    observationId: `obs-${turn}`,
    host: 'civ6-win',
    session: 'sess-1',
    player: 0,
    turn,
    ruleset: 'RULESET_EXPANSION_2',
    stateVersion: String(turn),
    observedAt: '2026-01-01T00:00:00Z',
    quality: 'trusted',
    warnings: [],
    active: true,
    blocker: 'NO_ENDTURN_BLOCKING',
    canEnd: true,
    finished: false,
    dialogue: null,
    research: 'TECH_MINING',
    civic: 'CIVIC_CODE_OF_LAWS',
    policies: [],
    availableResearch: [],
    availableCivics: [],
    availableProduction: {},
    availablePolicies: {},
    availableGovernments: [],
    readyUnit: null,
    readyUnitActions: [],
    combatObserved: true,
    combatError: null,
    units: Object.fromEntries(
      Object.entries(units).map(([id, u]) => [
        id,
        { id: u.id, type: u.type, x: u.x, y: u.y, moves: u.moves ?? 2, damage: u.damage ?? 0, activity: -1 },
      ]),
    ),
    cities: {},
    economy: null,
    cityStates: [],
    metCivs: [],
    visibleHostiles: [],
    attackOptions: [],
    builderTasks: [],
    mapInfo: { width: 40, height: 24, wrap_x: true },
    ...overrides,
  }
  return {
    id: `plan-${turn}`,
    world,
    summary: '',
    model: 'test',
    instruction: '',
    steps: [],
    submitted: [],
    failures: [],
    duration: 10,
    version: 'learning-2',
    applied: [],
  }
}

function makeInspect(overrides: Partial<LiveInspectResult> = {}): LiveInspectResult {
  return {
    active: true,
    blocker: 'ENDTURN_BLOCKING_UNITS',
    can_end: false,
    finished: false,
    research: 'TECH_MINING',
    civic: 'CIVIC_CODE_OF_LAWS',
    available_research: [],
    available_civics: [],
    policies: [],
    units: {
      '196608': { x: 10, y: 10, moves: 3, damage: 0, activity: -1, type: 'UNIT_SCOUT' },
    },
    cities: {
      '65536': { name: '西安', x: 8, y: 10, population: 2, production_type: 'UNIT_SLINGER', production_hash: 1, turns_left: 4 },
    },
    ready_unit: 196608,
    ready_unit_actions: ['skip_unit', 'explore', 'fortify_unit'],
    unit_actions: {
      '196608': ['skip_unit', 'explore', 'fortify_unit'],
    },
    combat_observed: true,
    visible_hostiles: [],
    attack_options: [],
    builder_tasks: [],
    map_info: { width: 40, height: 24, wrap_x: true },
    session: 'sess-1',
    turn: 10,
    ...overrides,
  }
}

function makeGridMap(
  tiles: LiveMapTile[],
  overrides: Partial<LiveMapSnapshot> = {},
): LiveMapSnapshot {
  return {
    width: 40,
    height: 24,
    wrap_x: true,
    player: 0,
    session: 'sess-1',
    turn: 10,
    players: [
      { id: 0, kind: 'me', relation: 'me', name: '中国' },
      { id: 1, kind: 'major', relation: 'neutral', name: '罗马' },
      { id: 20, kind: 'city_state', relation: 'neutral', name: '日内瓦' },
      { id: 21, kind: 'city_state', relation: 'suzerain', name: '博洛尼亚' },
    ],
    tiles,
    cities: [],
    units: [],
    ...overrides,
  }
}

test('buildUnitMovementHistories extracts trail, heading, visited_tiles and detects A->B->A oscillation', () => {
  const history = [
    makeFrame(6, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 10, y: 10 } }),
    makeFrame(7, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 11, y: 10 } }),
    makeFrame(8, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 12, y: 10 } }),
    makeFrame(9, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 11, y: 10 } }),
    // Unrelated session should be ignored
    makeFrame(9, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 30, y: 20 } }, { session: 'other-sess' }),
  ]

  // Unit moved 10,10 -> 11,10 -> 12,10 -> 11,10 (backtracked to 11,10)
  const histories = buildUnitMovementHistories({
    world: {
      session: 'sess-1',
      host: 'civ6-win',
      player: 0,
      ruleset: 'RULESET_EXPANSION_2',
      turn: 10,
      mapInfo: { width: 40, height: 24, wrap_x: true },
    },
    units: [{ id: 196608, x: 11, y: 10 }],
    history,
  })

  const h = histories.get(196608)
  assert.ok(h)
  assert.equal(h.last_direction, 'W')
  assert.deepEqual(h.previous_position, [12, 10])
  assert.equal(h.turns_stationary, 1)
  assert.equal(h.oscillation_detected, true)
  assert.match(h.oscillation_note || '', /往返折返/)
  assert.ok(h.visited_tiles.some(([x, y]) => x === 12 && y === 10))
  assert.ok(h.visited_tiles.some(([x, y]) => x === 10 && y === 10))

  // A unit stationary for 2+ turns (fortified/garrisoned) is NOT flagged as oscillating
  const fortifiedHistory = [
    makeFrame(6, { '196608': { id: 196608, type: 'UNIT_WARRIOR', x: 10, y: 10 } }),
    makeFrame(7, { '196608': { id: 196608, type: 'UNIT_WARRIOR', x: 11, y: 10 } }),
    makeFrame(8, { '196608': { id: 196608, type: 'UNIT_WARRIOR', x: 10, y: 10 } }),
    makeFrame(9, { '196608': { id: 196608, type: 'UNIT_WARRIOR', x: 10, y: 10 } }),
  ]
  const fort = buildUnitMovementHistories({
    world: {
      session: 'sess-1',
      host: 'civ6-win',
      player: 0,
      ruleset: 'RULESET_EXPANSION_2',
      turn: 10,
      mapInfo: { width: 40, height: 24, wrap_x: true },
    },
    units: [{ id: 196608, x: 10, y: 10 }],
    history: fortifiedHistory,
  }).get(196608)
  assert.ok(fort)
  assert.equal(fort.turns_stationary, 2)
  assert.equal(fort.oscillation_detected, false)
})

test('movement history preserves confirmed excursions hidden by the last planning snapshot', () => {
  const warrior = (x: number, y: number) => ({ '196608': { id: 196608, type: 'UNIT_WARRIOR', x, y } })
  const outward = makeFrame(28, warrior(42, 23))
  outward.submitted = [{ status: 'confirmed', action_code: 'move_unit', parameters: { unit_id: 196608, x: 41, y: 24 },
    evidence: { from: [42, 23], to: [41, 24] } }]
  const returning = makeFrame(29, warrior(41, 24))
  returning.submitted = [{ status: 'confirmed', action_code: 'move_unit', parameters: { unit_id: 196608, x: 42, y: 23 },
    evidence: { from: [41, 24], to: [42, 23] } }]
  const current = makeFrame(30, warrior(42, 23)).world
  const input = {
    world: current, units: Object.values(current.units),
    history: [makeFrame(27, warrior(42, 23)), outward, returning, makeFrame(29, warrior(42, 23))],
  }
  const h = buildUnitMovementHistories(input).get(196608)!
  assert.equal(h.turns_stationary, 0)
  assert.equal(h.oscillation_detected, true)
  assert.deepEqual(h.previous_position, [41, 24])
  assert.ok(h.recent_positions.some(p => p.x === 41 && p.y === 24))
  assert.ok(!h.oscillation_note?.includes('请'))

  const sameTurn = buildUnitMovementHistories({ ...input, history: [], sameTurnExecutedSteps: [
    ...outward.submitted, ...returning.submitted,
    { status: 'unverified', action_code: 'move_unit', parameters: { unit_id: 196608, x: 40, y: 24 },
      evidence: { from: [42, 23], to: [40, 24] } },
  ] }).get(196608)!
  assert.equal(sameTurn.oscillation_detected, true)
  assert.deepEqual(sameTurn.visited_tiles, [[41, 24]])
})

test('buildUnitExplorationContext finds frontier targets, goody huts, blocked directions, and routes around obstacles', () => {
  // Build a small revealed patch around (10, 10):
  // - West (9, 10) is coast (blocked for land scout)
  // - NW (9, 11) is mountain (blocked)
  // - SW (9, 9) is neutral Rome territory (closed border)
  // - East (11, 10) -> (12, 10) -> (13, 10) is passable land, (13, 10) borders unrevealed fog!
  // - NE (10, 11) -> (11, 12) has a Tribal Village (IMPROVEMENT_GOODY_HUT)!
  const tiles: LiveMapTile[] = [
    { x: 10, y: 10, v: 2, t: 'g' },
    { x: 9, y: 10, v: 2, t: 'c' },
    { x: 9, y: 11, v: 2, t: 'gm' },
    { x: 9, y: 9, v: 2, t: 'g', ow: 1 },
    { x: 10, y: 9, v: 2, t: 'g' },
    { x: 11, y: 10, v: 2, t: 'ph' },
    { x: 12, y: 10, v: 2, t: 'g', f: 'for' },
    { x: 13, y: 10, v: 2, t: 'ph' },
    { x: 10, y: 11, v: 2, t: 'g' },
    { x: 11, y: 11, v: 2, t: 'p' },
    { x: 11, y: 12, v: 2, t: 'g', im: 'IMPROVEMENT_GOODY_HUT' },
  ]

  const rawMap = makeGridMap(tiles)
  const histories = buildUnitMovementHistories({
    world: {
      session: 'sess-1',
      host: 'civ6-win',
      player: 0,
      ruleset: 'RULESET_EXPANSION_2',
      turn: 10,
      mapInfo: { width: 40, height: 24, wrap_x: true },
    },
    units: [{ id: 196608, x: 10, y: 10 }],
    history: [makeFrame(9, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 10, y: 9 } })],
  })

  const entries = buildUnitExplorationContext({
    rawMap,
    world: {
      units: { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 10, y: 10, damage: 0 } },
      cities: {},
      visibleHostiles: [],
      mapInfo: { width: 40, height: 24, wrap_x: true },
    },
    actionableUnits: [
      { id: 196608, x: 10, y: 10, mp: 3, type: '侦察兵', raw_type: 'UNIT_SCOUT', category: 'recon' },
    ],
    histories,
    blockedActions: [{ action_code: 'move_unit', unit_id: 196608, x: 11, y: 10 }],
  })

  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.equal(entry.unit_id, 196608)
  assert.ok(entry.adjacent_blocked?.some((s) => s.includes('W:海岸')))
  assert.ok(entry.adjacent_blocked?.some((s) => s.includes('NW:山脉')))
  assert.ok(entry.adjacent_blocked?.some((s) => s.includes('SW:罗马国境')))
  assert.equal(entry.nearby_pois?.[0]?.kind, 'goody_hut')
  assert.equal(entry.nearby_pois?.[0]?.x, 11)
  assert.equal(entry.nearby_pois?.[0]?.y, 12)
  assert.ok(entry.frontier_targets.length > 0)
  // Blocked tile (11, 10) must not be offered as a direct frontier destination
  assert.ok(entry.frontier_targets.every((t) => !(t.x === 11 && t.y === 10)))
  // Impassable tiles must never be offered
  assert.ok(entry.frontier_targets.every((t) => !(t.x === 9 && t.y === 10)))
  assert.ok(entry.frontier_targets.every((t) => !(t.x === 9 && t.y === 11)))
  assert.ok(entry.frontier_targets.every((t) => !(t.x === 9 && t.y === 9)))
})

test('buildUnitExplorationContext produces step-ahead waypoints when unit spawns deep inside explored territory', () => {
  // Reveal a solid 9x9 patch (x=5..15, y=5..15) so center (10,10) has 0 unrevealed tiles within radius 2,
  // while the outer ring borders unrevealed fog.
  const tiles: LiveMapTile[] = []
  for (let y = 5; y <= 15; y++) {
    for (let x = 5; x <= 15; x++) {
      tiles.push({ x, y, v: 2, t: 'g' })
    }
  }
  const rawMap = makeGridMap(tiles)
  const entries = buildUnitExplorationContext({
    rawMap,
    world: {
      units: { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 10, y: 10, damage: 0 } },
      cities: {},
      visibleHostiles: [],
      mapInfo: { width: 40, height: 24, wrap_x: true },
    },
    actionableUnits: [
      { id: 196608, x: 10, y: 10, mp: 3, type: '侦察兵', raw_type: 'UNIT_SCOUT', category: 'recon' },
    ],
    histories: new Map(),
  })

  assert.equal(entries.length, 1)
  assert.ok(entries[0].frontier_targets.length > 0)
  // Targets should be 1..3 hexes away (waypoint), pointing toward a more distant frontier tile.
  for (const t of entries[0].frontier_targets) {
    assert.ok(t.distance <= 3, `expected step waypoint <= 3, got ${t.distance}`)
    assert.ok(t.toward_frontier, 'expected toward_frontier reference for distant fog edge')
    assert.ok((t.frontier_distance ?? 0) > 3)
    assert.ok((t.frontier_unrevealed ?? 0) > 0, 'expected frontier_unrevealed > 0 for distant fog edge')
    assert.equal(t.unrevealed_nearby, 0, 'waypoint deep inside revealed patch must truthfully report 0 local unrevealed')
  }
})

test('invokeLocalModelForTurn strips explore from prompt, injects unit history + exploration_targets, and scopes blocked move_unit by coordinates', async () => {
  const inspect = makeInspect()
  const tiles: LiveMapTile[] = [
    { x: 10, y: 10, v: 2, t: 'g' },
    { x: 11, y: 10, v: 2, t: 'ph' },
    { x: 12, y: 10, v: 2, t: 'g' },
    { x: 9, y: 10, v: 2, t: 'g' },
  ]
  const rawMap = makeGridMap(tiles)
  const history = [
    makeFrame(8, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 8, y: 10 } }),
    makeFrame(9, { '196608': { id: 196608, type: 'UNIT_SCOUT', x: 9, y: 10 } }),
  ]

  let capturedPayload: Record<string, unknown> = {}
  const advice = await invokeLocalModelForTurn({
    inspect,
    rawMap,
    history,
    blockedActions: [{ action_code: 'move_unit', unit_id: 196608, x: 11, y: 10, detail: 'blocked' }],
    units: [{ id: 196608, name: '第 1 侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', category: 'recon', x: 10, y: 10, mp: 3, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: '投石兵' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '稳健',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async (req) => {
      capturedPayload = JSON.parse(req.messages[1].content)
      return {
        reasoning: '',
        elapsed_ms: 10,
        content: JSON.stringify({
          thought_process: '向东推进开图，避开被拒格',
          turn_summary: '侦察兵向东开图',
          steps: [
            { unit_id: 196608, action_code: 'move_unit', parameters: { unit_id: 196608, x: 12, y: 10 }, reason: '沿原方向推进开图' },
            { action_code: 'end_turn', parameters: {} },
          ],
        }),
      }
    },
  })

  // 'explore' must never be exposed in ready_unit_actions or actionable_units.available_inplace_actions
  assert.ok(!(capturedPayload.ready_unit_actions as string[]).includes('explore'))
  const actionable = capturedPayload.actionable_units as Array<Record<string, unknown>>
  assert.ok(!(actionable[0].available_inplace_actions as string[]).includes('explore'))
  // Historical positions and heading are attached to the unit
  assert.equal(actionable[0].last_direction, 'E')
  assert.equal((actionable[0].recent_positions as unknown[]).length, 2)
  // map_overview.fog_boundary exposes objective revealed fog boundary (no per-unit exploration_targets)
  const overview = capturedPayload.map_overview as { fog_boundary?: string[] }
  assert.ok(Array.isArray(overview?.fog_boundary) && overview.fog_boundary.length > 0)
  assert.equal(capturedPayload.exploration_targets, undefined)

  // Blocked (11,10) did NOT block moving to (12,10)!
  const unitStep = advice.unit_final_actions.find((s) => s.unit_id === 196608)
  assert.equal(unitStep?.action_code, 'move_unit')
  assert.deepEqual(unitStep?.parameters, { unit_id: 196608, x: 12, y: 10 })

  // Repeating exact blocked (11,10) IS rejected, and fallback never emits 'explore'
  const blockedRetry = normalizeTurnAdviceFromModelStream(
    {
      inspect,
      blockedActions: [{ action_code: 'move_unit', unit_id: 196608, x: 11, y: 10 }],
      units: [{ id: 196608, name: '第 1 侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', category: 'recon', x: 10, y: 10, mp: 3, hp: 100 }],
      cities: [{ id: 65536, name: '西安', production_item: '投石兵' }],
      config: {
        victory_goal: '科技胜利',
        intent_style: '稳健',
        hard_constraints: [],
        thinking_intensity: 'fast',
        thinking_scope: ['tactical'],
        action_mode: 'auto',
      },
      strategies: [],
    },
    {
      content: JSON.stringify({
        steps: [{ unit_id: 196608, action_code: 'move_unit', parameters: { unit_id: 196608, x: 11, y: 10 } }],
      }),
      reasoning: '',
      elapsed_ms: 0,
    },
  )
  const retryStep = blockedRetry.unit_final_actions.find((s) => s.unit_id === 196608)
  assert.equal(retryStep?.action_code, 'skip_unit')
})

test('policy risks flags sole defender abandoning threatened city via move_unit, while allowing nearby interception', () => {
  const frame = makeFrame(15, { '131073': { id: 131073, type: 'UNIT_WARRIOR', x: 10, y: 10 } }, {
    cities: {
      '65536': {
        id: 65536, name: '西安', x: 10, y: 10, population: 2, productionType: 'UNIT_SLINGER',
        productionHash: 1, turnsLeft: 3, food: 4, productionYield: 4, science: 2, gold: 4, defense: 15, loyalty: 100,
      },
    },
    visibleHostiles: [{ id: 99, owner: 63, type: 'UNIT_SLINGER', x: 10, y: 12, damage: 0, distance_to_own_city: 2 }],
  })
  const m = memory(frame.world, [], '科技胜利')
  assert.equal(m.recentlyThreatened, true)

  // Roaming 4 tiles away from city to (14, 10) while threatened -> abandon risk!
  const roamFlags = risks(
    frame.world,
    [{ action_code: 'move_unit', parameters: { unit_id: 131073, x: 14, y: 10 } }],
    m,
  )
  assert.ok(roamFlags.some((f) => f.rule === 'abandon' && f.high))

  // Moving to (10, 11) to intercept the hostile at (10, 12) -> NOT abandon!
  const interceptFlags = risks(
    frame.world,
    [{ action_code: 'move_unit', parameters: { unit_id: 131073, x: 10, y: 11 } }],
    m,
  )
  assert.ok(!interceptFlags.some((f) => f.rule === 'abandon'))
})

test('compassDirection respects x-axis map wrapping', () => {
  assert.equal(compassDirection({ x: 39, y: 10 }, { x: 0, y: 10 }, 40), 'E')
  assert.equal(compassDirection({ x: 0, y: 10 }, { x: 39, y: 10 }, 40), 'W')
})
