import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmedSites, leaderPlan, reviewLeaderPlan } from '../agent/leaderPlan.js'
import { invokeLocalModelForQuestion, normalizeTurnAdviceFromModelStream, type TurnPlanningInput } from '../agent/turnAdvisor.js'
import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { hexDistance } from '../learning/policy.js'

const site = { city_id: 1, item: 'BUILDING_GREAT_BATH', x: 38, y: 14 }
function inspect(): LiveInspectResult {
  return {
    active: true, session:'test', blocker:'', can_end:false, finished:false, turn: 18, research: 'TECH_MASONRY', civic: null,
    match_meta: { leader_type: 'LEADER_QIN' }, cities: { 1: { production_type: 'UNIT_WARRIOR' } },
    units: { 2: { x: 37, y: 12, type: 'UNIT_BUILDER', moves: 2, damage: 0 } },
    builder_tasks: [{ unit_id: 2, x: 37, y: 12, charges: 1, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [] }],
  } as LiveInspectResult
}

test('reserve the last charge, reconsider after consumption and isolate leaders', () => {
  const i = inspect()
  assert.equal(leaderPlan(i)?.reserve_last_charge, 2)
  assert.equal(reviewLeaderPlan(leaderPlan(i), [{action_code:'build_improvement',parameters:{unit_id:2}}]).length, 1)
  i.builder_tasks = []
  assert.equal(leaderPlan(i)?.consider_new_builder, true)
  i.match_meta!.leader_type = 'LEADER_QIN_ALT'
  assert.equal(leaderPlan(i), undefined)
})

test('price only eligible placements and follow confirmed construction until production changes', () => {
  const i = inspect()
  i.builder_tasks![0].charges = 2
  const item = { item: site.item, kind: 'WONDER', turns: 20, valid_tiles: [site] }
  i.placement_candidates = [{ city_id: 1, items: [item, {...item,item:'BUILDING_FORBIDDEN_CITY'}] }]
  const choices = leaderPlan(i)!.choices
  assert.equal(choices.length, 1)
  assert.equal(choices[0].estimated_natural_turns, 14)
  const production = { action_code: 'set_production', parameters: {city_id:1, item:'DISTRICT_CAMPUS'} }
  assert.equal(reviewLeaderPlan(leaderPlan(i), [production]).length, 1)
  assert.deepEqual(reviewLeaderPlan(leaderPlan(i), [{...production, reason:'奇观收益低'}]), [])
  const rows = [{ submitted: [{ action_code:'set_production', status:'confirmed', parameters:site }] }]
  const sites = confirmedSites(rows)
  assert.equal(leaderPlan(i,sites)?.active.length, 0)
  i.cities[1].production_type = site.item
  assert.equal(leaderPlan(i,sites)?.active[0].send_builder, 2)
  rows[0].submitted[0].status = 'failed'
  assert.deepEqual(confirmedSites(rows), [])
})

test('wonder rushing requires both an explicit model action and game availability', () => {
  const i = inspect()
  const input = { inspect:i, units:[{ id:2, name:'工人', type:'UNIT_BUILDER', x:37,y:12,mp:2,hp:100 }],
    cities:[], strategies:[], config:{ victory_goal:'',intent_style:'',hard_constraints:[],thinking_intensity:'fast',thinking_scope:[],action_mode:'auto' } } as TurnPlanningInput
  const action = (steps: object[] = []) => normalizeTurnAdviceFromModelStream(input, {
    content:JSON.stringify({steps:[...steps,{kind:'end_turn', action_code:'end_turn',parameters:{}}]}),reasoning:'',elapsed_ms:1,
  }).unit_final_actions.find(s => s.unit_id === 2)?.action_code
  assert.equal(action(), 'skip_unit')
  const rush = { kind: 'unit', unit_id: 2, action_code: 'rush_wonder', parameters: { unit_id: 2 } }
  assert.equal(action([rush]), 'skip_unit')
  i.unit_actions = {2:['rush_wonder']}
  assert.equal(action(), undefined)
  assert.equal(action([rush]), 'rush_wonder')
  input.blockedActions = [{action_code:'rush_wonder',unit_id:2}]
  assert.equal(action([rush]), undefined)
  i.ready_unit = 2
  i.unit_actions = {2:['skip_unit', 'sleep_unit']}
  input.blockedActions = [{action_code:'skip_unit',unit_id:2}]
  assert.equal(action(), 'sleep_unit')
  input.blockedActions.push({action_code:'sleep_unit',unit_id:2})
  assert.equal(action(), undefined)
})

test('active wonder site uses live coordinates, wrapped hex distance, filters choices, and allows builder move over farm', () => {
  assert.equal(hexDistance({ x: 1, y: 16 }, { x: 43, y: 16 }, 44), 2)
  assert.equal(hexDistance({ x: 0, y: 16 }, { x: 43, y: 16 }, 44), 1)
  const i = inspect()
  i.map_info = { width: 44, height: 26, wrap_x: true }
  i.cities = { 65536: { name: '西安', x: 43, y: 17, production_type: 'BUILDING_GREAT_BATH', turns_left: 25 } }
  i.units = { 196608: { x: 1, y: 16, type: 'UNIT_BUILDER', moves: 2, damage: 0 } }
  i.builder_tasks = [{
    unit_id: 196608, x: 1, y: 16, charges: 3, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [],
  }]
  i.active_wonder_sites = [{ city_id: 65536, item: 'BUILDING_GREAT_BATH', x: 43, y: 16 }]
  // Even if stale placement_candidates still mentions Great Bath, choices must not duplicate an active wonder
  i.placement_candidates = [{
    city_id: 65536,
    items: [{ item: 'BUILDING_GREAT_BATH', kind: 'WONDER', turns: 25, valid_tiles: [{ x: 1, y: 16 }] }],
  }]

  const plan = leaderPlan(i)!
  assert.equal(plan.active.length, 1)
  assert.deepEqual(plan.active[0].site, { city_id: 65536, item: 'BUILDING_GREAT_BATH', x: 43, y: 16 })
  assert.equal(plan.active[0].send_builder, 196608)
  assert.equal(plan.active[0].distance, 2)
  assert.equal(plan.active[0].builder_on_site, false)
  assert.equal(plan.choices.length, 0)

  const input = {
    inspect: i,
    units: [{ id: 196608, name: '第 2 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', category: 'civilian', x: 1, y: 16, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: '大浴场' }],
    strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: 'fast', thinking_scope: [], action_mode: 'auto' },
  } as TurnPlanningInput
  const advice = normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({
      steps: [
        { kind: 'unit', unit_id: 196608, action_code: 'move_unit', parameters: { unit_id: 196608, x: 43, y: 16 } },
        { kind: 'end_turn', action_code: 'end_turn', parameters: {} },
      ],
    }),
    reasoning: '',
    elapsed_ms: 1,
  })
  const moveStep = advice.unit_final_actions.find((s) => s.unit_id === 196608)
  assert.equal(moveStep?.action_code, 'move_unit')
  assert.deepEqual(moveStep?.parameters, { unit_id: 196608, x: 43, y: 16 })

  // Moving 1 tile onto active wonder site with 2 MP defers end_turn for same-turn rush_wonder
  i.units[196608].x = 0
  i.builder_tasks[0].x = 0
  input.units[0].x = 0
  const adjacentAdvice = normalizeTurnAdviceFromModelStream(input, {
    content: JSON.stringify({
      steps: [
        { kind: 'unit', unit_id: 196608, action_code: 'move_unit', parameters: { unit_id: 196608, x: 43, y: 16 } },
        { kind: 'end_turn', action_code: 'end_turn', parameters: {} },
      ],
    }),
    reasoning: '',
    elapsed_ms: 1,
  })
  assert.equal(adjacentAdvice.unit_final_actions.some((s) => s.action_code === 'end_turn'), false)
})

test('Q&A injects player leader identity, supported builder rush actions, and active wonder sites', async () => {
  let capturedPrompt = ''
  let capturedUser = ''
  const qa = await invokeLocalModelForQuestion({
    question: '为什么建造者不去加速奇观',
    turnNumber: 21,
    matchInfo: {
      civilization: '中国',
      leader: '秦始皇（天命者）',
      leader_type: 'LEADER_QIN',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '王子',
      game_speed: '标准',
      map_type: '千湖',
      game_modes: [],
    },
    resources: {},
    units: [],
    cities: [],
    factions: {},
    plans: {},
    pendingSteps: [],
    activeWonderSites: [{ city_id: 65536, item: 'BUILDING_GREAT_BATH', x: 43, y: 16 }],
    unitActions: { '196608': ['skip_unit', 'sleep_unit'] },
    mapInfo: { width: 44, height: 26, wrap_x: true },
    recentMessages: [],
    knowledgeQuestionFn: async () => [{ code: 'UNIT_BUILDER', title: '建造者', summary: '改良单位', details: '' }],
    identityRetrieverFn: async () => ({
      code: 'LEADER_QIN',
      title: '中国 · 秦始皇（天命者）',
      identity: {
        leader_code: 'LEADER_QIN',
        leader_name: '秦始皇（天命者）',
        civilization_code: 'CIVILIZATION_CHINA',
        civilization_name: '中国',
        civ_abilities: [{ name: '朝代更替', description: '尤里卡与鼓舞+10%' }],
        leader_abilities: [{ name: '始皇帝', description: '建造者可使用次数完成远古与古典奇观15%进度' }],
        unique_units: ['UNIT_CHINESE_CROUCHING_TIGER'],
        unique_buildings: [],
        unique_districts: [],
        unique_improvements: ['IMPROVEMENT_GREAT_WALL'],
      },
    }),
    completionFn: async (req) => {
      capturedPrompt = req.messages[0].content
      capturedUser = req.messages[1].content
      return { content: '秦始皇建造者可以加速远古奇观，当前未加速是因为建造者不在 (43,16) 施工格上。', reasoning: '', elapsed_ms: 10 }
    },
  })
  assert.deepEqual(qa.knowledge_titles, ['中国 · 秦始皇（天命者）', '建造者'])
  assert.match(capturedPrompt, /my_identity/)
  assert.match(capturedPrompt, /rush_wonder/)
  assert.match(capturedUser, /"leader_code":\s*"LEADER_QIN"/)
  assert.match(capturedUser, /"rush_wonder"/)
  assert.match(capturedUser, /"BUILDING_GREAT_BATH"/)
})
