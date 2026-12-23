import test from 'node:test'
import assert from 'node:assert/strict'

import type { LiveInspectResult, LiveMapSnapshot, LiveMapTile } from '../bridge/mcpClient.js'
import { buildSpatialBase, checkUnitPath, getUnconditionalMoveBlockReason } from '../domain/spatialBase.js'
import { executeSpatialToolCall, runCompletionWithSpatialTools, SPATIAL_TOOL_DEFINITIONS } from '../domain/spatialTools.js'
import {
  invokeLocalModelForQuestion,
  invokeLocalModelForTurn,
  normalizeTurnAdviceFromModelStream,
  type TurnPlanningInput,
} from '../agent/turnAdvisor.js'

function makeMap(tiles: LiveMapTile[]): LiveMapSnapshot {
  return {
    width: 44,
    height: 26,
    wrap_x: true,
    player: 0,
    players: [
      { id: 0, kind: 'me', relation: 'me', name: '中国' },
    ],
    tiles,
    cities: [
      { owner: 0, id: 65536, name: '西安', x: 38, y: 16, population: 3, is_capital: true, defense: 15, hp_pct: 100, walls_pct: 0 },
    ],
    units: [],
  }
}

function makeInspect(): LiveInspectResult {
  return {
    turn: 47,
    active: true,
    finished: false,
    research: 'TECH_CURRENCY',
    civic: 'CIVIC_EARLY_EMPIRE',
    session: '12:4635525',
    blocker: 'NO_ENDTURN_BLOCKING',
    can_end: true,
    map_info: { width: 44, height: 26, wrap_x: true },
    cities: {
      '65536': { name: '西安', x: 38, y: 16, population: 3 },
    },
    units: {
      '262144': { x: 38, y: 16, moves: 2, damage: 0, activity: -1, type: 'UNIT_SETTLER' },
    },
    ready_unit: 262144,
    ready_unit_actions: ['skip_unit', 'sleep_unit'],
    unit_actions: { '262144': ['skip_unit', 'sleep_unit'] },
    city_tiles: {
      '65536': {
        worked_tiles: [{ x: 37, y: 15, locked: false }, { x: 38, y: 17, locked: true }],
        purchasable_plots: [{ x: 36, y: 16, cost: 65 }],
        swappable_plots: [],
      },
    },
    settler_sites: [
      {
        unit_id: 262144,
        x: 40,
        y: 20,
        distance: 4,
        fresh_water: true,
        coastal: true,
        ring1_food: 8,
        ring1_prod: 1,
        natural_wonder_tiles: 0,
        natural_wonders: [],
      },
    ],
  }
}

test('buildSpatialBase builds deduplicated tile_base, city idle_workable/resources, unit obstacles, and high-yield hotspots', () => {
  const rawMap = makeMap([
    // Capital & owned tiles
    { x: 38, y: 16, v: 2, t: 'g', ow: 0, fw: true, ylds: [2, 1, 0, 0, 0, 0] },
    { x: 37, y: 15, v: 2, t: 'p', f: 'for', ow: 0, rs: 'RESOURCE_SILK', rc: 'L', fw: true, ylds: [1, 2, 0, 0, 1, 0] },
    { x: 38, y: 17, v: 2, t: 'gh', f: 'for', ow: 0, fw: true, ylds: [2, 2, 0, 0, 0, 0] },
    { x: 39, y: 16, v: 2, t: 'g', ow: 0, rs: 'RESOURCE_CATTLE', rc: 'B', ylds: [3, 0, 0, 0, 0, 0] },
    { x: 37, y: 16, v: 2, t: 'gh', ow: 0, di: 'DISTRICT_CAMPUS', ylds: [1, 1, 0, 0, 0, 0] },
    { x: 38, y: 18, v: 2, t: 'gm', ow: 0 }, // impassable mountain at dist 2 north of (38,16)
    { x: 37, y: 17, v: 2, t: 'c', ow: 0, rs: 'RESOURCE_CRABS', rc: 'B', ylds: [1, 0, 3, 0, 0, 0] },
    { x: 36, y: 16, v: 2, t: 'g', rs: 'RESOURCE_RICE', rc: 'B', ylds: [3, 0, 0, 0, 0, 0] }, // unowned ring-2 resource
    // Northern unrevealed-center natural wonder ring (Mount Roraima-style)
    { x: 40, y: 20, v: 1, t: 'g', fw: true, ylds: [2, 0, 0, 2, 0, 2] },
    { x: 39, y: 20, v: 1, t: 'g', ylds: [2, 0, 0, 1, 0, 1] },
    { x: 41, y: 20, v: 1, t: 'c', ylds: [1, 0, 1, 2, 0, 2] },
    { x: 41, y: 22, v: 1, t: 'g', f: 'for', rs: 'RESOURCE_SILK', rc: 'L', fw: true, ylds: [2, 1, 0, 3, 1, 3] },
  ])
  const inspect = makeInspect()
  const settler = { id: 262144, x: 38, y: 16, mp: 2, type: '开拓者', raw_type: 'UNIT_SETTLER', category: 'civilian' }

  const spatial = buildSpatialBase({ rawMap, inspect, actionableUnits: [settler] })
  assert.ok(spatial)

  // Single-source-of-truth tile_base
  assert.deepEqual(spatial.tile_base['37,15'].y, [1, 2, 0, 0, 1, 0])
  assert.equal(spatial.tile_base['37,15'].r, 'RESOURCE_SILK(L)')
  assert.equal(spatial.tile_base['38,18'].pass, false)

  // City relations: idle_workable excludes worked (37,15; 38,17), mountain (38,18), district (37,16), center (38,16)
  const ct = spatial.city_tiles['65536']
  assert.ok(ct.idle_workable_tiles.includes('39,16'))
  assert.ok(ct.idle_workable_tiles.includes('37,17'))
  assert.ok(!ct.idle_workable_tiles.includes('37,15'))
  assert.ok(!ct.idle_workable_tiles.includes('38,17'))
  assert.ok(!ct.idle_workable_tiles.includes('38,18'))
  assert.ok(!ct.idle_workable_tiles.includes('37,16'))
  assert.ok(ct.owned_resources.includes('37,15'))
  assert.ok(ct.owned_resources.includes('39,16'))
  assert.ok(ct.ring3_unowned_resources.includes('36,16'))

  // Unit obstacle relations include settlers
  const rel = spatial.unit_relations.get(262144)
  assert.ok(rel?.adjacent_blocked?.some((b) => b.includes('37,17')))
  assert.ok(rel?.nearby_impassable?.includes('38,18'))

  // Map overview highlights Mount Roraima-style high-yield unowned ring AND objective fog_boundary / pois
  assert.equal(spatial.map_overview.high_yield_tiles[0], '41,22')
  assert.ok(spatial.map_overview.high_yield_tiles.includes('40,20'))
  assert.ok(spatial.map_overview.fog_boundary.includes('40,20'))
  assert.ok(!spatial.map_overview.fog_boundary.includes('38,18')) // mountain excluded from fog_boundary
  assert.ok(!spatial.map_overview.fog_boundary.includes('37,17')) // coast excluded from land fog_boundary
  assert.ok((spatial.tile_base['40,20'].fog ?? 0) > 0)

  // Enriched settler_sites exposes ring1_yields & ring2_extra_yields
  const site4020 = spatial.settler_sites.find((s) => s.x === 40 && s.y === 20)
  assert.ok(site4020?.ring1_yields)
  assert.ok((site4020?.ring2_extra_yields?.science ?? 0) >= 6)
  assert.ok((site4020?.ring2_extra_yields?.faith ?? 0) >= 6)
})

test('getUnconditionalMoveBlockReason blocks mountains, ice, impassable natural wonders, and allows mountain tunnels', () => {
  const rawMap = makeMap([
    { x: 38, y: 18, v: 2, t: 'gm' },
    { x: 39, y: 18, v: 2, t: 'gm', im: 'IMPROVEMENT_MOUNTAIN_TUNNEL' },
    { x: 40, y: 21, v: 1, t: 'g', f: 'nw:FEATURE_RORAIMA' },
    { x: 41, y: 21, v: 1, t: 'c', f: 'ice' },
    { x: 42, y: 21, v: 1, t: 'g', f: 'nw:FEATURE_PANTANAL' },
    { x: 38, y: 15, v: 2, t: 'p' },
  ])
  const settler = { type: '开拓者', raw_type: 'UNIT_SETTLER', category: 'civilian' }
  const fighter = { type: '双翼机', raw_type: 'UNIT_BIPLANE', category: 'air' }
  const galley = { type: '桨帆船', raw_type: 'UNIT_GALLEY', category: 'naval' }

  assert.ok(getUnconditionalMoveBlockReason(rawMap, settler, 38, 18))
  assert.equal(getUnconditionalMoveBlockReason(rawMap, settler, 39, 18), null) // mountain tunnel allowed
  assert.ok(getUnconditionalMoveBlockReason(rawMap, settler, 40, 21)) // Roraima impassable
  assert.ok(getUnconditionalMoveBlockReason(rawMap, settler, 41, 21)) // ice impassable
  assert.equal(getUnconditionalMoveBlockReason(rawMap, settler, 42, 21), null) // Pantanal passable
  assert.equal(getUnconditionalMoveBlockReason(rawMap, settler, 38, 15), null)
  assert.equal(getUnconditionalMoveBlockReason(rawMap, fighter, 38, 18), null) // air units ignore mountains
  assert.ok(getUnconditionalMoveBlockReason(rawMap, galley, 38, 15)) // naval blocked on land
})

test('turnAdvisor rejects move_unit into impassable mountain and allows locking idle workable tile via manage_citizen', () => {
  const rawMap = makeMap([
    { x: 38, y: 16, v: 2, t: 'g', ow: 0, ylds: [2, 1, 0, 0, 0, 0] },
    { x: 38, y: 18, v: 2, t: 'gm', ow: 0 },
    { x: 39, y: 16, v: 2, t: 'g', ow: 0, rs: 'RESOURCE_CATTLE', rc: 'B', ylds: [3, 0, 0, 0, 0, 0] },
    { x: 40, y: 20, v: 1, t: 'g', fw: true, ylds: [2, 0, 0, 2, 0, 2] },
  ])
  const inspect = makeInspect()
  const input: TurnPlanningInput = {
    inspect,
    rawMap,
    units: [{ id: 262144, name: '第 2 开拓者', type: '开拓者', raw_type: 'UNIT_SETTLER', category: 'civilian', x: 38, y: 16, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: '学院' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '防守反击',
      hard_constraints: [],
      thinking_intensity: 'standard',
      thinking_scope: ['tactical', 'economy'],
      action_mode: 'manual',
    },
    strategies: [],
  }

  const normalized = normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({
      thought_process: '测试拦截撞山移动并允许锁定空闲高产格',
      turn_summary: '测试',
      steps: [
        { action_code: 'move_unit', unit_id: 262144, parameters: { unit_id: 262144, x: 38, y: 18 }, reason: '试图走向山脉' },
        { action_code: 'manage_citizen', parameters: { city_id: 65536, x: 39, y: 16, locked: true }, reason: '锁定高粮牛格' },
        { action_code: 'manage_citizen', parameters: { city_id: 65536, x: 39, y: 17, locked: false }, reason: '无效解锁未工作格' },
        { action_code: 'end_turn', parameters: {} },
      ],
    }),
    reasoning: '',
    elapsed_ms: 100,
  })

  // Mountain move (38, 18) must NOT appear in final steps; omitted settler stays on neutral skip_unit (no code-chosen move)
  const settlerStep = normalized.unit_final_actions.find((s) => s.unit_id === 262144)
  assert.ok(settlerStep)
  assert.equal(settlerStep.action_code, 'skip_unit')
  assert.deepEqual(settlerStep.parameters, { unit_id: 262144 })

  // Locking idle tile (39, 16) is accepted; unlocking non-worked tile (39, 17) is rejected
  const citizenSteps = normalized.unit_final_actions.filter((s) => s.action_code === 'manage_citizen')
  assert.equal(citizenSteps.length, 1)
  assert.deepEqual(citizenSteps[0].parameters, { city_id: 65536, x: 39, y: 16, locked: true })
})

test('native move options prevent repeated hill moves with one MP and allow the move next turn', () => {
  const inspect = makeInspect()
  inspect.units['262144'].moves = 1
  inspect.unit_move_options = { '262144': [{ x: 37, y: 16 }] }
  const rawMap = makeMap([
    { x: 38, y: 16, v: 2, t: 'g' },
    { x: 39, y: 16, v: 2, t: 'gh' },
    { x: 37, y: 16, v: 2, t: 'g' },
  ])
  const unit = { id: 262144, name: '开拓者', type: '开拓者', raw_type: 'UNIT_SETTLER', x: 38, y: 16, mp: 1, max_mp: 2, hp: 100 }
  const input: TurnPlanningInput = {
    inspect, rawMap, units: [unit], cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  const hill = { action_code: 'move_unit', parameters: { unit_id: unit.id, x: 39, y: 16 } }
  const flat = { action_code: 'move_unit', parameters: { unit_id: unit.id, x: 37, y: 16 } }
  const plan = (...steps: typeof hill[]) => normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({ steps }), reasoning: '', elapsed_ms: 0,
  })
  const path = checkUnitPath(rawMap, { ...unit, current_move_options: inspect.unit_move_options['262144'] }, 39, 16)
  assert.equal(path.path_turns, 2)
  assert.equal(path.starts_this_turn, false)
  assert.equal(plan(hill).unit_final_actions.find(s => s.unit_id === unit.id)?.action_code, 'skip_unit')
  assert.ok(plan(hill).unit_final_actions.some(s => s.action_code === 'end_turn'))
  assert.deepEqual(plan(hill, flat).unit_final_actions.find(s => s.unit_id === unit.id)?.parameters, flat.parameters)
  delete inspect.unit_move_options
  assert.deepEqual(plan(hill).unit_final_actions.find(s => s.unit_id === unit.id)?.parameters, hill.parameters)
  input.blockedActions = [{ ...hill.parameters, action_code: 'move_unit' }]
  assert.equal(plan(hill).unit_final_actions.find(s => s.unit_id === unit.id)?.action_code, 'skip_unit')
  delete input.blockedActions
  inspect.unit_move_options = { '262144': [] }
  const remote = { action_code: 'move_unit', parameters: { unit_id: unit.id, x: 41, y: 16 } }
  assert.deepEqual(plan(remote).unit_final_actions.find(s => s.unit_id === unit.id)?.parameters, remote.parameters)
  unit.mp = 2
  inspect.units['262144'].moves = 2
  inspect.unit_move_options = { '262144': [{ x: 39, y: 16 }] }
  input.blockedActions = [{ ...hill.parameters, action_code: 'move_unit' }]
  assert.deepEqual(plan(hill).unit_final_actions.find(s => s.unit_id === unit.id)?.parameters, hill.parameters)
})

test('builder chop targets include path estimates and the model decides whether to continue this turn', () => {
  const inspect = makeInspect()
  inspect.units['262144'].type = 'UNIT_BUILDER'
  inspect.units['262144'].moves = 3
  inspect.unit_move_options = { '262144': [{ x: 39, y: 16 }] }
  inspect.builder_tasks = [{
    unit_id: 262144, x: 38, y: 16, charges: 3, can_build_here: [], nearby_targets: [],
    nearby_chops: [{ x: 39, y: 16, kind: 'FEATURE', code: 'FEATURE_FOREST', distance: 1, owner_city_id: 65536 }],
  }]
  const unit = { id: 262144, name: '建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 38, y: 16, mp: 3, max_mp: 3, hp: 100 }
  const rawMap = makeMap([
    { x: 38, y: 16, v: 2, t: 'g', ow: 0 },
    { x: 39, y: 16, v: 2, t: 'g', f: 'for', ow: 0 },
  ])
  const spatial = buildSpatialBase({ rawMap, inspect, actionableUnits: [unit] })
  const target = spatial?.builder_tasks[0].nearby_chops?.[0]
  assert.equal(target?.starts_this_turn, true)
  assert.equal(target?.arrival_mp, 1)
  const input: TurnPlanningInput = {
    inspect, rawMap, units: [unit], cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  const move = { action_code: 'move_unit', parameters: { unit_id: unit.id, x: 39, y: 16 } }
  const finish = normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({ steps: [move, { action_code: 'end_turn', parameters: {} }] }),
    reasoning: '', elapsed_ms: 0,
  })
  assert.equal(finish.defer_end_turn, false)
  assert.ok(finish.unit_final_actions.some(s => s.action_code === 'end_turn'))
  const result = normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({ steps: [move], defer_end_turn: true, continuation_note: '到达后检查当前行动' }),
    reasoning: '', elapsed_ms: 0,
  })
  assert.equal(result.defer_end_turn, true)
  assert.ok(!result.unit_final_actions.some(s => s.action_code === 'end_turn'))
})

test('general spatial tools compute terrain-weighted paths, hex distances, area tiles, and city site previews for any unit', () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g', ylds: [2, 0, 0, 0, 0, 0] },
    { x: 11, y: 10, v: 2, t: 'gm' }, // mountain blocking direct E path
    { x: 10, y: 11, v: 2, t: 'gh', f: 'for', ylds: [1, 3, 0, 0, 0, 0] }, // 3-MP hill+forest NE
    { x: 11, y: 11, v: 2, t: 'p', ylds: [1, 1, 0, 0, 0, 0] },
    { x: 12, y: 10, v: 2, t: 'g', fw: true, ylds: [2, 0, 0, 2, 0, 2] },
    { x: 12, y: 11, v: 2, t: 'c', ylds: [1, 0, 1, 0, 0, 0] },
  ])
  const inspect = makeInspect()
  const warrior = { id: 131073, x: 10, y: 10, mp: 2, type: '勇士', raw_type: 'UNIT_WARRIOR', category: 'melee' }

  // Direct checkUnitPath routes warrior around mountain (11,10) via (10,11) -> (11,11) -> (12,10)
  const pathTo1210 = checkUnitPath(rawMap, warrior, 12, 10)
  assert.equal(pathTo1210.reachable, true)
  assert.equal(pathTo1210.path_steps, 3)
  assert.equal(pathTo1210.path_turns, 2) // T1: full 2 MP enters 3-MP hill+forest (10,11); T2: 1 MP (11,11) + 1 MP (12,10)
  assert.equal(pathTo1210.first_step, '10,11')

  // Tool dispatch for all 4 general-purpose tools
  const ctx = { rawMap, inspect, units: [warrior] }
  const rPath = executeSpatialToolCall(
    { id: 'c1', type: 'function', function: { name: 'check_unit_path', arguments: JSON.stringify({ unit_id: 131073, x: 11, y: 10 }) } },
    ctx,
  )
  assert.equal(rPath.result.reachable, false)

  const rDist = executeSpatialToolCall(
    { id: 'c2', type: 'function', function: { name: 'check_tile_distance', arguments: JSON.stringify({ from_x: 10, from_y: 10, to_x: 12, to_y: 10 }) } },
    ctx,
  )
  assert.equal(rDist.result.hex_distance, 2)
  assert.equal(rDist.result.direction, 'E')

  const rArea = executeSpatialToolCall(
    { id: 'c3', type: 'function', function: { name: 'inspect_tile_area', arguments: JSON.stringify({ x: 11, y: 10, radius: 1 }) } },
    ctx,
  )
  assert.ok((rArea.result.revealed_count as number) >= 4)

  const rSite = executeSpatialToolCall(
    { id: 'c4', type: 'function', function: { name: 'preview_city_site', arguments: JSON.stringify({ x: 12, y: 10 }) } },
    ctx,
  )
  assert.equal(rSite.result.fresh_water, true)
  assert.equal(rSite.result.coastal, true)
  assert.equal(rSite.result.meets_city_spacing, true)

  // General find_map_tiles filter (choppable / high_yield) + check_unit_path hostile distances
  const rFind = executeSpatialToolCall(
    { id: 'c5', type: 'function', function: { name: 'find_map_tiles', arguments: JSON.stringify({ kind: 'choppable', near_x: 10, near_y: 10 }) } },
    ctx,
  )
  assert.ok((rFind.result.order as string[]).includes('10,11'))

  const ctxWithHostile = {
    rawMap,
    inspect: { ...inspect, visible_hostiles: [{ x: 11, y: 12, type: 'UNIT_BARBARIAN_WARRIOR' }] },
    units: [warrior],
  }
  const rThreat = executeSpatialToolCall(
    { id: 'c6', type: 'function', function: { name: 'check_unit_path', arguments: JSON.stringify({ unit_id: 131073, x: 12, y: 10 }) } },
    ctxWithHostile,
  )
  assert.equal(rThreat.result.reachable, true)
  assert.equal(rThreat.result.path_min_hostile_dist, 1)
  assert.equal(rThreat.result.target_min_hostile_dist, 2)
})

test('invokeLocalModelForQuestion reuses spatial tools when rawMap is provided', async () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g', ylds: [2, 0, 0, 0, 0, 0] },
    { x: 11, y: 10, v: 2, t: 'g', rs: 'RESOURCE_SILK', rc: 'L', ylds: [2, 0, 0, 0, 1, 0] },
  ])
  let calls = 0
  const qa = await invokeLocalModelForQuestion({
    question: '勇士走到 (11,10) 需要几回合？',
    turnNumber: 5,
    resources: {},
    units: [{ id: 131073, x: 10, y: 10, mp: 2, type: '勇士', raw_type: 'UNIT_WARRIOR', category: 'melee' }],
    cities: [],
    factions: {},
    plans: [],
    pendingSteps: [],
    rawMap,
    inspect: makeInspect(),
    recentMessages: [],
    identityRetrieverFn: async () => null,
    knowledgeQuestionFn: async () => [],
    completionFn: async (req) => {
      calls++
      assert.equal(req.tools?.length, SPATIAL_TOOL_DEFINITIONS.length)
      if (calls === 1) {
        return {
          content: '',
          reasoning: 'Calling check_unit_path for QA',
          tool_calls: [
            { id: 'qa_c1', type: 'function', function: { name: 'check_unit_path', arguments: JSON.stringify({ unit_id: 131073, x: 11, y: 10 }) } },
          ],
          elapsed_ms: 20,
          finish_reason: 'tool_calls',
        }
      }
      const toolMsg = req.messages.find((m) => m.role === 'tool')
      assert.ok(toolMsg)
      assert.equal(JSON.parse(toolMsg.content).path_turns, 1)
      return {
        content: '勇士 131073 到 (11,10) 可达，1 步 / 1 回合即可到达。',
        reasoning: 'Confirmed via check_unit_path',
        elapsed_ms: 25,
        finish_reason: 'stop',
      }
    },
  })
  assert.equal(calls, 2)
  assert.ok(qa.answer.includes('1 回合'))
  assert.ok(qa.reasoning.includes('【空间工具查询（1 次）】'))
})

test('runCompletionWithSpatialTools strips tools and appends finalNudge once maxToolRounds is reached', async () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g' },
    { x: 11, y: 10, v: 2, t: 'g' },
  ])
  let round = 0
  const seenTools: Array<number | undefined> = []
  const run = await runCompletionWithSpatialTools({
    runCompletion: async (req) => {
      round++
      seenTools.push(req.tools?.length)
      if (round <= 2) {
        return {
          content: '',
          reasoning: '',
          tool_calls: [{ id: `c_${round}`, type: 'function', function: { name: 'check_tile_distance', arguments: JSON.stringify({ from_x: 10, from_y: 10, to_x: 10 + round, to_y: 10 }) } }],
          elapsed_ms: 10,
          finish_reason: 'tool_calls',
        }
      }
      assert.equal(req.tools, undefined)
      assert.ok(req.messages.at(-1)?.role === 'user')
      assert.ok(req.messages.at(-1)?.content.includes('请勿再调用工具'))
      return {
        content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}',
        reasoning: '',
        elapsed_ms: 15,
        finish_reason: 'stop',
      }
    },
    messages: [{ role: 'user', content: 'test' }],
    completionArgs: { maxTokens: 1024, callSite: 'turn_advisor' },
    spatialContext: { rawMap, units: [] },
    maxToolRounds: 2,
  })
  assert.equal(round, 3)
  assert.deepEqual(seenTools, [SPATIAL_TOOL_DEFINITIONS.length, SPATIAL_TOOL_DEFINITIONS.length, undefined])
  assert.equal(run.records.length, 2)
})

test('spatial batch combines different queries and stops a duplicate-only follow-up round', async () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g' },
    { x: 11, y: 10, v: 2, t: 'g', fw: true },
  ])
  let calls = 0
  const run = await runCompletionWithSpatialTools({
    runCompletion: async (req) => {
      calls++
      if (calls === 1) {
        assert.ok(req.tools?.some(t => t.function.name === 'query_spatial_batch'))
        return {
          content: '', reasoning: '', elapsed_ms: 10, finish_reason: 'tool_calls',
          tool_calls: [{
            id: 'batch', type: 'function', function: {
              name: 'query_spatial_batch',
              arguments: JSON.stringify({ queries: [
                { tool: 'preview_city_site', arguments: { x: 11, y: 10 } },
                { tool: 'check_tile_distance', arguments: { from_x: 10, from_y: 10, to_x: 11, to_y: 10 } },
              ] }),
            },
          }],
        }
      }
      if (calls === 2) {
        const batch = req.messages.find(m => m.role === 'tool' && m.tool_call_id === 'batch')
        assert.ok(batch)
        const { results } = JSON.parse(batch.content)
        assert.equal(results[0].result.fresh_water, true)
        assert.equal(results[1].result.hex_distance, 1)
        return {
          content: '', reasoning: '', elapsed_ms: 10, finish_reason: 'tool_calls',
          tool_calls: [{ id: 'duplicate', type: 'function', function: {
            name: 'check_tile_distance',
            arguments: '{"to_y":10,"to_x":11,"from_y":10,"from_x":10}',
          } }],
        }
      }
      assert.equal(req.tools, undefined)
      assert.match(req.messages.at(-1)!.content, /未获得新信息/)
      const duplicate = req.messages.find(m => m.role === 'tool' && m.tool_call_id === 'duplicate')
      assert.ok(duplicate)
      assert.equal(JSON.parse(duplicate.content).hex_distance, 1)
      return { content: '{"steps":[]}', reasoning: '', elapsed_ms: 10, finish_reason: 'stop' }
    },
    messages: [{ role: 'user', content: 'test' }],
    completionArgs: { maxTokens: 1024, callSite: 'turn_advisor' },
    spatialContext: { rawMap, units: [] },
  })
  assert.equal(calls, 3)
  assert.equal(run.records.length, 3)
  assert.match(run.records[2].summary, /复用结果/)
})

test('spatial tools allow corrected parameters but stop repeated parameter errors before exhausting five rounds', async () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g' },
    { x: 11, y: 10, v: 2, t: 'g' },
  ])
  for (const corrected of [false, true]) {
    let calls = 0
    const run = await runCompletionWithSpatialTools({
      runCompletion: async (req) => {
        calls++
        if (calls <= 2) {
          assert.ok(req.tools)
          if (calls === 2) {
            const error = req.messages.find(m => m.role === 'tool')
            assert.ok(error)
            assert.ok(JSON.parse(error.content).example_arguments)
          }
          const args = calls === 1
            ? { from: [10, 10], to: [11, 10] }
            : { from_x: 10, from_y: 10, to_x: 11, to_y: corrected ? 10 : true }
          return {
            content: '', reasoning: '', elapsed_ms: 10, finish_reason: 'tool_calls',
            tool_calls: [{ id: `c_${calls}`, type: 'function', function: {
              name: 'check_tile_distance', arguments: JSON.stringify(args),
            } }],
          }
        }
        const second = req.messages.find(m => m.role === 'tool' && m.tool_call_id === 'c_2')
        assert.ok(second)
        if (corrected) {
          assert.ok(req.tools)
          assert.equal(JSON.parse(second.content).hex_distance, 1)
        } else {
          assert.equal(req.tools, undefined)
          assert.match(req.messages.at(-1)!.content, /未获得新信息/)
          assert.match(JSON.parse(second.content).error, /参数无效/)
        }
        return { content: '{"steps":[]}', reasoning: '', elapsed_ms: 10, finish_reason: 'stop' }
      },
      messages: [{ role: 'user', content: 'test' }],
      completionArgs: { maxTokens: 1024, callSite: 'turn_advisor' },
      spatialContext: { rawMap, units: [] },
    })
    assert.equal(calls, 3)
    assert.equal(run.records.length, 2)
  }
})

test('invokeLocalModelForTurn runs general spatial tool calls and feeds results back into final decision', async () => {
  const rawMap = makeMap([
    { x: 10, y: 10, v: 2, t: 'g', ylds: [2, 0, 0, 0, 0, 0] },
    { x: 11, y: 10, v: 2, t: 'gm' },
    { x: 10, y: 11, v: 2, t: 'p', ylds: [1, 1, 0, 0, 0, 0] },
    { x: 11, y: 11, v: 2, t: 'p', ylds: [1, 1, 0, 0, 0, 0] },
  ])
  const inspect: LiveInspectResult = {
    ...makeInspect(),
    units: {
      '131073': { x: 10, y: 10, moves: 2, damage: 0, activity: -1, type: 'UNIT_WARRIOR' },
    },
    ready_unit: 131073,
    ready_unit_actions: ['skip_unit', 'fortify_unit'],
    unit_actions: { '131073': ['skip_unit', 'fortify_unit'] },
    settler_sites: [],
  }

  let callCount = 0
  let sawToolResultMessage = false
  const advice = await invokeLocalModelForTurn({
    inspect,
    rawMap,
    units: [{ id: 131073, name: '第 1 勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', category: 'melee', x: 10, y: 10, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: '学院' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '防守反击',
      hard_constraints: [],
      thinking_intensity: 'standard',
      thinking_scope: ['tactical'],
      action_mode: 'manual',
    },
    strategies: [],
    knowledgeRetrieverFn: async () => ({
      total_matched: 0,
      matched_titles: [],
      sections: {},
    }),
    completionFn: async (req) => {
      callCount++
      assert.equal(req.tools?.length, SPATIAL_TOOL_DEFINITIONS.length)
      if (callCount === 1) {
        return {
          content: '',
          reasoning: 'Checking whether warrior can cross (11,10)',
          tool_calls: [
            {
              id: 'call_path_1',
              type: 'function',
              function: { name: 'check_unit_path', arguments: JSON.stringify({ unit_id: 131073, x: 11, y: 10 }) },
            },
            {
              id: 'call_path_2',
              type: 'function',
              function: { name: 'check_unit_path', arguments: JSON.stringify({ unit_id: 131073, x: 11, y: 11 }) },
            },
          ],
          elapsed_ms: 40,
          finish_reason: 'tool_calls',
          usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, cached_tokens: 0, reasoning_tokens: 20, context_window: 32768 },
        }
      }
      const toolMsgs = req.messages.filter((m) => m.role === 'tool')
      assert.equal(toolMsgs.length, 2)
      const firstPayload = JSON.parse(toolMsgs[0].content)
      const secondPayload = JSON.parse(toolMsgs[1].content)
      assert.equal(firstPayload.reachable, false)
      assert.equal(secondPayload.reachable, true)
      assert.equal(secondPayload.path_turns, 1)
      sawToolResultMessage = true
      return {
        content: JSON.stringify({
          thought_process: '经工具确认 (11,10) 为山脉不可通行，改为移动到可达的 (11,11)',
          turn_summary: '第1勇士绕山移至(11,11)并结束回合',
          steps: [
            { action_code: 'move_unit', unit_id: 131073, parameters: { unit_id: 131073, x: 11, y: 11 }, reason: '绕过山脉推进' },
            { action_code: 'end_turn', parameters: {} },
          ],
        }),
        reasoning: 'Tool confirmed (11,11) reachable in 1 turn',
        elapsed_ms: 60,
        finish_reason: 'stop',
        usage: { prompt_tokens: 1150, completion_tokens: 80, total_tokens: 1230, cached_tokens: 900, reasoning_tokens: 30, context_window: 32768 },
      }
    },
  })

  assert.equal(callCount, 2)
  assert.equal(sawToolResultMessage, true)
  assert.equal(advice.parse_failed, false)
  assert.ok(advice.thought_process.includes('【空间工具查询（2 次）】'))
  assert.equal(advice.elapsed_ms, 100)
  const moveStep = advice.unit_final_actions.find((s) => s.action_code === 'move_unit')
  assert.ok(moveStep)
  assert.deepEqual(moveStep.parameters, { unit_id: 131073, x: 11, y: 11 })
})
