import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorldStateFromBridge, restoreInspect, type WorldState } from '../domain/world.js'
import {
  commitmentId,
  detectProductionChurn,
  monitoringReport,
  parseCommitments,
  parsePlanUpdates,
  reconcileCommitments,
} from '../learning/monitoring.js'
import type { Frame } from '../learning/policy.js'
import {
  applyPlanUpdatesToDoc,
  buildTurnStrategicContext,
  evaluateStrategicProgress,
  generateStrategicPlan,
  parseStrategicPlanResponse,
  sanitizeStrategicPlanForWorld,
  shouldRefreshStrategicPlan,
  type StrategicPlanDoc,
  type StrategicPlanRecord,
} from '../agent/strategicPlanner.js'
import { invokeLocalModelForTurn, normalizeTurnAdviceFromModelStream, type TurnPlanningInput } from '../agent/turnAdvisor.js'
import { turnPlanningEffort, verifiedDeferredBatch } from '../agent/planningEffort.js'
import { describeModelRequest } from '../agent/llmClient.js'
import { reviewedPlan } from '../learning/planning.js'
import { memory } from '../learning/policy.js'
import { sameResumeWorld } from '../agentGraph.js'

function makeWorld(overrides: Partial<WorldState> = {}): WorldState {
  const turn = overrides.turn ?? 20
  const session = overrides.session ?? 'sess-main'
  const built = buildWorldStateFromBridge(
    {
      host: 'local',
      connection: 'connected',
      game: {
        session,
        turn,
        player: overrides.player ?? 0,
        ruleset: overrides.ruleset ?? 'RULESET_EXPANSION_2',
        units: {
          10: { id: 10, x: 5, y: 5 },
          11: { id: 11, x: 5, y: 6 },
        },
        cities: [{ id: 1, name: '西安' }],
      },
    },
    {
      session,
      turn,
      ruleset: overrides.ruleset ?? 'RULESET_EXPANSION_2',
      active: true,
      finished: false,
      can_end: true,
      blocker: '',
      research: 'TECH_WRITING',
      civic: 'CIVIC_CODE_OF_LAWS',
      cities: {
        1: {
          name: '西安',
          x: 5,
          y: 5,
          population: 4,
          production_hash: 100,
          production_type: 'BUILDING_GRANARY',
          turns_left: 5,
          food: 8,
          production_yield: 7,
          science: 4,
          gold: 5,
        },
      },
      units: {
        10: { type: 'UNIT_WARRIOR', x: 5, y: 5, moves: 2, damage: 0 },
        11: { type: 'UNIT_BUILDER', x: 5, y: 6, moves: 2, damage: 0 },
      },
      economy: {
        gold: 180,
        gold_per_turn: 12,
        science_per_turn: 6,
        culture_per_turn: 5,
        faith: 20,
        faith_per_turn: 2,
        iron: 15,
        iron_per_turn: 0,
        horses: 0,
        horses_per_turn: 0,
        government: '酋邦',
        envoys_available: 0,
        era_score: 12,
      },
      visible_hostiles: [],
      met_civs: [{ player_id: 1, name: '罗马', leader: '图拉真', at_war: false, relationship: 0 }],
      city_states: [],
      city_districts: { 1: ['DISTRICT_CITY_CENTER'] },
      built_wonders: [],
      available_research: ['TECH_WRITING', 'TECH_BRONZE_WORKING'],
      available_civics: ['CIVIC_CRAFTMANSHIP'],
      available_production: { 1: ['BUILDING_GRANARY', 'UNIT_SLINGER'] },
      strategic_context: { current_era: 0, climate_level: 0, war_weariness: 0 },
    },
  )
  assert.ok(built.ok)
  return { ...built.world, ...overrides }
}

function makeFrame(id: string, world: WorldState, extra: Partial<Frame> = {}): Frame {
  return {
    id,
    world,
    summary: '',
    model: 'test',
    instruction: '',
    steps: [],
    submitted: [],
    failures: [],
    duration: null,
    version: 'learning-2',
    applied: [],
    ...extra,
  }
}

function adaptiveInput(world = makeWorld({ units: {}, blocker: 'NO_ENDTURN_BLOCKING' })): TurnPlanningInput {
  return {
    inspect: restoreInspect(world),
    world,
    units: [],
    cities: [{ id: 1, name: '西安', production_item: 'BUILDING_GRANARY' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '稳健发育',
      hard_constraints: [],
      thinking_intensity: 'adaptive',
      thinking_scope: ['grand_strategy', 'tactical'],
      action_mode: 'auto',
    },
    strategies: [{ id: 'defense', title: '补防御', trigger_condition: '缺守军', steps: ['补投石兵'] }],
    learning: { memory: memory(world, [], '科技胜利'), lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [] }),
  }
}

test('a suspended plan can reuse a fresh read of the same world but not changed or untrusted game state', () => {
  const previous = makeWorld({ stateVersion: '10' })
  const fresh = { ...previous, observationId: 'fresh-observation', observedAt: '2026-12-21T00:44:29.486Z' }
  assert.equal(sameResumeWorld(JSON.parse(JSON.stringify(previous)), fresh), true)
  assert.equal(sameResumeWorld(previous, { ...fresh, turn: fresh.turn + 1 }), false)
  assert.equal(sameResumeWorld(previous, { ...fresh, session: 'different-save' }), false)
  assert.equal(sameResumeWorld(previous, { ...fresh, quality: 'degraded' }), false)
  assert.equal(sameResumeWorld(previous, { ...fresh, active: false }), false)
  assert.equal(sameResumeWorld(previous, { ...fresh, research: 'TECH_MINING' }), false)
  assert.equal(sameResumeWorld(previous, {
    ...fresh, units: { ...fresh.units, 10: { ...fresh.units['10'], x: 6 } },
  }), false)
})

test('adaptive planning reads strategies directly while retaining optional actions and usage', async () => {
  const input = adaptiveInput(makeWorld({
    units: {},
    blocker: 'NO_ENDTURN_BLOCKING',
    purchaseOptions: { 1: [{ item: 'UNIT_SLINGER', currency: 'gold', cost: 140 }] },
  }))
  let calls = 0
  const advice = await invokeLocalModelForTurn({
    ...input,
    completionFn: async (request) => {
      calls++
      assert.equal(request.callSite, 'turn_advisor')
      assert.equal(request.reasoningBudgetTokens, 16384)
      assert.equal(request.reasoningEffort, 'high')
      assert.equal(request.adaptiveTier, 'routine')
      const prompt = JSON.parse(request.messages[1].content)
      assert.deepEqual(prompt.active_strategies, input.strategies)
      assert.equal(prompt.can_end, true)
      assert.equal(prompt.purchase_options['1'][0].item, 'UNIT_SLINGER')
      assert.match(prompt.planning_focus, /可执行机会/)
      return {
        reasoning: '',
        elapsed_ms: 10,
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_tokens: 0, reasoning_tokens: 10, context_window: 4096 },
        content: JSON.stringify({ strategy_ids: ['defense'], steps: [
          { action_code: 'purchase_item', parameters: { city_id: 1, item: 'UNIT_SLINGER', currency: 'gold' } },
          { action_code: 'end_turn', parameters: {} },
        ] }),
      }
    },
  })
  assert.equal(calls, 1)
  assert.equal(advice.adaptive_tier, 'routine')
  assert.deepEqual(advice.strategy_selection, { ids: ['defense'], candidateCount: 1, mode: 'direct', reported: true })
  assert.equal(advice.context_usage?.calls, 1)
  assert.deepEqual(advice.unit_final_actions.map((step) => step.action_code), ['purchase_item', 'end_turn'])
})

test('adaptive planning reads all candidates in one call and records the reported strategy IDs', async () => {
  const input = adaptiveInput()
  input.strategies = Array.from({ length: 10 }, (_, i) => ({
    id: `s${i}`, title: '策略', trigger_condition: '条件', steps: ['行动'.repeat(200)],
  }))
  const sites: string[] = []
  const advice = await invokeLocalModelForTurn({
    ...input,
    completionFn: async (request) => {
      sites.push(request.callSite!)
      const prompt = JSON.parse(request.messages[1].content)
      assert.deepEqual(prompt.active_strategies, input.strategies)
      return { content: '{"strategy_ids":["s9","unknown","s9"],"steps":[]}', reasoning: '', elapsed_ms: 10 }
    },
  })
  assert.deepEqual(sites, ['turn_advisor'])
  assert.deepEqual(advice.strategy_selection, { ids: ['s9'], candidateCount: 10, mode: 'direct', reported: true })
  assert.equal(advice.elapsed_ms, 10)
})

test('ongoing movement and stationary units are not mislabeled as having already acted', async () => {
  const w = makeWorld({ blocker: 'NO_ENDTURN_BLOCKING', units: {
    10: { id: 10, type: 'UNIT_WARRIOR', x: 5, y: 5, moves: 2, damage: 0, activity: 1225574625 },
    11: { id: 11, type: 'UNIT_WARRIOR', x: 5, y: 6, moves: 2, damage: 0, activity: -996753717 },
    12: { id: 12, type: 'UNIT_SCOUT', x: 5, y: 7, moves: 0, damage: 0, activity: 1797587246 },
    13: { id: 13, type: 'UNIT_SCOUT', x: 5, y: 8, moves: 2, damage: 0, activity: 1797587246 },
  } })
  const input = adaptiveInput(w)
  input.units = Object.values(w.units).map(u => ({ ...u, name: u.type, mp: u.moves, hp: 100 }))
  input.history = [makeFrame('prior', { ...w, turn: w.turn - 1 }, {
    submitted: [{ status: 'confirmed', action_code: 'move_unit', parameters: { unit_id: 10, x: 8, y: 9 } }],
  })]
  await invokeLocalModelForTurn({
    ...input,
    completionFn: async (request) => {
      const prompt = JSON.parse(request.messages[1].content)
      assert.equal(prompt.already_acted_units_count, undefined)
      assert.equal(prompt.inactive_units_count, 3)
      assert.equal(prompt.movement_exhausted_units_count, 1)
      assert.equal(prompt.actionable_units[0].id, 13)
      assert.equal(prompt.actionable_units[0].activity_state, 'awake')
      const inactive = new Map<number, Record<string, unknown>>(prompt.inactive_units.map((u: { id: number }) => [u.id, u]))
      assert.equal(inactive.get(10)?.activity_state, 'following_route')
      assert.deepEqual(inactive.get(10)?.route_target, { x: 8, y: 9 })
      assert.deepEqual(inactive.get(10)?.recent_positions, [{ turn: w.turn - 1, x: 5, y: 5 }])
      assert.equal(inactive.get(10)?.movement_exhausted, false)
      assert.equal(inactive.get(11)?.activity_state, 'fortified')
      assert.equal(inactive.get(12)?.movement_exhausted, true)
      return { content: '{"steps":[]}', reasoning: '', elapsed_ms: 1 }
    },
  })
})

test('remote builder work is not a new pending order and continuing movement is never implicitly skipped', async () => {
  const world = makeWorld({
    turn: 20, blocker: 'NO_ENDTURN_BLOCKING',
    units: {
      10: { id: 10, type: 'UNIT_WARRIOR', x: 43, y: 20, moves: 2, damage: 0, activity: 1225574625 },
      11: { id: 11, type: 'UNIT_BUILDER', x: 38, y: 13, moves: 2, damage: 0, activity: 1225574625 },
    },
    builderTasks: [{ unit_id: 11, x: 38, y: 13, charges: 1, can_build_here: [],
      can_remove_feature: false, can_harvest_resource: false, nearby_targets: [],
      nearby_chops: [{ x: 35, y: 13, kind: 'RESOURCE', code: 'RESOURCE_STONE', distance: 3, owner_city_id: 1 }] }],
  })
  const input = adaptiveInput(world)
  input.units = Object.values(world.units).map(u => ({ ...u, name: u.type, mp: u.moves, hp: 100 }))
  input.inspect.unit_actions = { '10': ['skip_unit', 'fortify_unit'], '11': ['skip_unit', 'sleep_unit'] }
  input.history = [makeFrame('prior-order', { ...world, turn: 19 }, {
    submitted: [{ status: 'confirmed', action_code: 'move_unit', parameters: { unit_id: 11, x: 35, y: 13 } }],
  })]
  const advice = await invokeLocalModelForTurn({
    ...input, completionFn: async request => {
      const prompt = JSON.parse(request.messages[1].content)
      assert.equal(request.adaptiveTier, 'quiet')
      assert.deepEqual(prompt.actionable_units, [])
      const builder = prompt.inactive_units.find((u: { id: number }) => u.id === 11)
      assert.equal(builder.activity_state, 'following_route')
      assert.equal(builder.needs_order, false)
      assert.equal(builder.can_reorder, true)
      assert.deepEqual(builder.route_target, { x: 35, y: 13 })
      assert.deepEqual(builder.available_inplace_actions, ['skip_unit', 'sleep_unit'])
      return { content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}', reasoning: '', elapsed_ms: 1 }
    },
  })
  assert.deepEqual(advice.unit_final_actions.map(s => s.action_code), ['end_turn'])

  // The decision model may still deliberately redirect or interrupt a continuing order.
  const redirected = normalizeTurnAdviceFromModelStream(input, {
    content: '{"steps":[{"action_code":"move_unit","parameters":{"unit_id":11,"x":37,"y":14}},{"action_code":"end_turn","parameters":{}}]}',
    reasoning: '', elapsed_ms: 1,
  })
  assert.ok(redirected.unit_final_actions.some(s => s.action_code === 'move_unit' && s.parameters.x === 37))
  const interrupted = normalizeTurnAdviceFromModelStream(input, {
    content: '{"steps":[{"action_code":"skip_unit","parameters":{"unit_id":11}},{"action_code":"end_turn","parameters":{}}]}',
    reasoning: '', elapsed_ms: 1,
  })
  assert.ok(interrupted.unit_final_actions.some(s => s.action_code === 'skip_unit' && s.unit_id === 11))

  // A real available improvement is an optional opportunity, not a reason for the loop to cancel the route.
  input.inspect.builder_tasks![0] = { ...input.inspect.builder_tasks![0], can_build_here: ['IMPROVEMENT_FARM'] }
  const opportunity = await invokeLocalModelForTurn({
    ...input, completionFn: async request => {
      const prompt = JSON.parse(request.messages[1].content)
      assert.equal(prompt.actionable_units[0].id, 11)
      assert.equal(prompt.actionable_units[0].needs_order, false)
      return { content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}', reasoning: '', elapsed_ms: 1 }
    },
  })
  assert.deepEqual(opportunity.unit_final_actions.map(s => s.action_code), ['end_turn'])
})

test('adaptive continuation requires every deferred step to have been confirmed and rechecks the fresh state', async () => {
  const phase = { sameTurnPhases: 1, deferredEndTurn: true, pendingStepsCount: 2 }
  const row = { status: 'confirmed', player_override_detected: false, action_code: 'move_unit' }
  assert.equal(verifiedDeferredBatch(phase, [row, row]), true)
  for (const executions of [
    [row],
    [row, { ...row, status: 'unverified' }],
    [row, { ...row, status: 'blocked' }],
    [row, { ...row, player_override_detected: true }],
    [row, { ...row, action_code: 'end_turn' }],
  ]) assert.equal(verifiedDeferredBatch(phase, executions), false)
  assert.equal(verifiedDeferredBatch({ ...phase, deferredEndTurn: false }, [row, row]), false)

  const input = adaptiveInput()
  const executedSteps = [{ action_code: 'move_unit', parameters: { unit_id: 11, x: 5, y: 6 } }]
  const context = {
    phaseIndex: 2, maxPhases: 6, executedSteps, previousBatchVerified: true, previousContinuationNote: '检查建造者是否可改良',
  }
  const advice = await invokeLocalModelForTurn({
    ...input,
    sameTurnContext: context,
    completionFn: async (request) => {
      assert.equal(request.reasoningBudgetTokens, 16384)
      assert.equal(request.reasoningEffort, 'high')
      const prompt = JSON.parse(request.messages[1].content)
      assert.deepEqual(prompt.same_turn_context.executed_steps, executedSteps)
      assert.equal(prompt.same_turn_context.previous_continuation_note, context.previousContinuationNote)
      assert.match(prompt.planning_focus, /前一批动作已核验/)
      return { content: '{"steps":[]}', reasoning: '', elapsed_ms: 1 }
    },
  })
  assert.equal(advice.adaptive_tier, 'continuation')
  assert.deepEqual(advice.unit_final_actions.map((step) => step.action_code), ['end_turn'])
  const pending = { pending: false, important: false }
  assert.equal(turnPlanningEffort({
    ...input,
    sameTurnContext: { ...context, previousBatchVerified: false },
  }, pending).tier, 'review')
  assert.equal(turnPlanningEffort({
    ...input,
    sameTurnContext: context,
    inspect: { ...input.inspect, visible_hostiles: [{ x: 5, y: 6 }] },
  }, pending).tier, 'deep')
})

test('adaptive effort increases for mandatory or important choices and restores deep reasoning on uncertainty', async () => {
  const input = adaptiveInput()
  const opportunities = { pending: false, important: false }
  assert.equal(turnPlanningEffort({
    ...input, config: { ...input.config, thinking_intensity: '' },
  }, opportunities).tier, 'quiet')
  assert.equal(turnPlanningEffort(input, { ...opportunities, pending: true }).tier, 'routine')
  const freeCity = {
    player_id: 62, name: '自由城市', category: 'minor', envoys_sent: 0, is_suzerain: false,
    at_war: true, civ_type: 'CIVILIZATION_FREE_CITIES',
  }
  assert.equal(turnPlanningEffort({
    ...input, inspect: { ...input.inspect, city_states: [freeCity] },
  }, opportunities).tier, 'quiet')
  assert.equal(turnPlanningEffort({
    ...input, inspect: { ...input.inspect, city_states: [{ ...freeCity, player_id: 10, civ_type: 'CIVILIZATION_GENEVA' }] },
  }, opportunities).tier, 'deep')
  assert.equal(turnPlanningEffort(input, { ...opportunities, important: true }).profile.reasoningBudgetTokens, 24576)
  assert.equal(turnPlanningEffort(input, { ...opportunities, complex: true }).profile.reasoningBudgetTokens, 32768)
  assert.equal(turnPlanningEffort({
    ...input, inspect: { ...input.inspect, blocker: 'ENDTURN_BLOCKING_RESEARCH' },
  }, opportunities).tier, 'routine')
  for (const changed of [
    { forceFullReview: true },
    { userInstruction: '重新分析' },
    { riskFeedback: ['保护建造者'] },
    { inspect: { ...input.inspect, combat_observed: false } },
    { inspect: { ...input.inspect, met_civs: [{ ...input.inspect.met_civs![0], at_war: true }] } },
  ]) {
    assert.equal(turnPlanningEffort({ ...input, ...changed }, opportunities).profile.reasoningEffort, 'xhigh')
  }
  for (const [thinking_intensity, budget] of [['fast', 16384], ['standard', 32768], ['deep', 49152]] as const) {
    const effort = turnPlanningEffort({ ...input, config: { ...input.config, thinking_intensity } }, opportunities)
    assert.equal(effort.tier, undefined)
    assert.equal(effort.profile.reasoningBudgetTokens, budget)
  }
  const budgets: number[] = []
  const tiers: Array<string | undefined> = []
  const advice = await invokeLocalModelForTurn({
    ...input,
    completionFn: async (request) => {
      budgets.push(request.reasoningBudgetTokens!)
      tiers.push(request.adaptiveTier)
      return { content: budgets.length === 1 ? '' : '{"steps":[]}', reasoning: '', elapsed_ms: 10 }
    },
  })
  assert.deepEqual(budgets, [8192, 8192])
  assert.deepEqual(tiers, ['quiet', 'quiet'])
  assert.equal(advice.adaptive_tier, 'quiet')
  assert.equal(advice.parse_failed, false)
  assert.equal(advice.elapsed_ms, 20)
})

test('request profile exposes the exact output limit and only the reasoning budget sent to the provider', () => {
  const params = {
    callSite: 'turn_advisor',
    maxTokens: 32768,
    reasoningBudgetTokens: 4096,
    reasoningEffort: 'low' as const,
    thinkingIntensity: 'adaptive',
    adaptiveTier: 'continuation' as const,
  }
  assert.deepEqual(describeModelRequest(params, true), params)
  const { reasoningBudgetTokens: _, ...withoutBudget } = params
  assert.deepEqual(describeModelRequest(params, false), withoutBudget)
})

test('passive resource shortages do not raise effort, but an affordable conflicting decision does', () => {
  const base = makeWorld()
  const w = makeWorld({
    turn: 7, units: {}, blocker: 'NO_ENDTURN_BLOCKING', metCivs: [],
    economy: { ...base.economy!, gold: 42, iron: 0, iron_per_turn: 0 },
    cityStates: [
      { player_id: 62, name: '自由城市', category: 'minor', civ_type: 'CIVILIZATION_FREE_CITIES', envoys_sent: 0, is_suzerain: false, at_war: true },
      { player_id: 10, name: '日内瓦', category: 'minor', envoys_sent: 0, is_suzerain: false, at_war: false },
    ],
  })
  const doc: StrategicPlanDoc = {
    phase_name: '扩张', horizon_turns: [2, 35], grand_thesis: '发展首都',
    milestones: [
      { id: 'city', title: '新城', due_turn: 35, status: 'active', metric_check: { kind: 'cities', target: 2 } },
      { id: 'invalid-wonder', title: '长城奇观', due_turn: 30, status: 'active', metric_check: { kind: 'wonder', target: 1 } },
      { id: 'improvement', title: '长城', due_turn: 35, status: 'active', metric_check: { kind: 'wonder', target: 'IMPROVEMENT_GREAT_WALL' } },
      { id: 'granary', title: '粮仓奇观', due_turn: 35, status: 'active', metric_check: { kind: 'wonder', target: 'BUILDING_GRANARY' } },
      { id: 'pyramids', title: '金字塔', due_turn: 35, status: 'active', metric_check: { kind: 'wonder', target: 'BUILDING_PYRAMIDS' } },
    ],
    tech_focus: [{ code: 'TECH_WRITING', reason: '学院', eureka_plan: '结识自由城市' }],
    civic_focus: [],
    city_roles: [{ city_id: 999, city_name: '不存在的城', role: '错误', next_projects: [] }],
    diplomacy_stance: [
      { target_player: 62, civ_name: '自由城市', stance: 'peace_trade', note: '派代表团' },
      { target_player: 10, civ_name: '日内瓦', stance: 'peace_trade', note: '维持城邦关系' },
    ],
    resource_reservations: [
      { id: 'gold', resource: 'gold', amount: 60, purpose: '备用金', until_turn: 40 },
      { id: 'iron', resource: 'iron', amount: 30, purpose: '尚不可获得的铁', until_turn: 12 },
    ],
    revision_reason: '开局',
  }
  const validated = sanitizeStrategicPlanForWorld(doc, w, new Set(['BUILDING_GRANARY']), new Set(['BUILDING_PYRAMIDS']))
  assert.deepEqual(validated.milestones.map((m) => m.id), ['city', 'pyramids'])
  assert.deepEqual(validated.diplomacy_stance.map((d) => d.target_player), [10])
  assert.deepEqual(validated.resource_reservations.map((r) => r.id), ['gold'])
  assert.equal(validated.tech_focus[0].eureka_plan, undefined)
  assert.equal(validated.city_roles.length, 0)

  // Even a pre-existing unvalidated reservation may not cause a high-cost
  // plan just because the empire has yet to accumulate its target stock.
  const progress = evaluateStrategicProgress(w, doc, { crisis: false }).progress
  const record: StrategicPlanRecord = {
    id: 's', match_id: 'm', session: w.session, player: w.player, ruleset: w.ruleset,
    turn_number: 2, version: 1, trigger_reason: 'initial', victory_goal: '科技胜利',
    locked_by_user: false, plan_json: doc, progress_json: progress, created_at: '',
  }
  const input = { ...adaptiveInput(w), strategicPlan: buildTurnStrategicContext(record, progress) }
  assert.equal(turnPlanningEffort(input, { pending: false, important: false }).tier, 'quiet')
  assert.equal(turnPlanningEffort(input, { pending: true, important: false }).tier, 'routine')
  assert.equal(turnPlanningEffort({
    ...input,
    inspect: { ...input.inspect, purchase_options: { 1: [{ item: 'UNIT_SLINGER', currency: 'gold', cost: 40 }] } },
  }, { pending: true, important: false }).tier, 'important')
})

test('safe last-charge builder action is accepted without advisory leader-plan nagging retry', async () => {
  const w = makeWorld({
    units: { 11: { id: 11, type: 'UNIT_BUILDER', x: 5, y: 6, moves: 2, damage: 0, activity: -1 } },
    matchMeta: { leader_type: 'LEADER_QIN' }, research: 'TECH_MASONRY',
    blocker: 'ENDTURN_BLOCKING_UNITS',
    builderTasks: [{ unit_id: 11, x: 5, y: 6, charges: 1, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [] }],
  })
  const input = adaptiveInput(w)
  input.units = [{ id: 11, name: '工人', type: '建造者', raw_type: 'UNIT_BUILDER', x: 5, y: 6, mp: 2, hp: 100 }]
  const requests: Array<[string | undefined, number | undefined]> = []
  const response = JSON.stringify({ steps: [
    { action_code: 'build_improvement', unit_id: 11, parameters: { unit_id: 11, item: 'IMPROVEMENT_FARM' }, reason: '补粮' },
    { action_code: 'end_turn', parameters: {} },
  ] })
  const result = await reviewedPlan(w, {
    ...input, learning: input.learning!,
    completionFn: async (request) => {
      requests.push([request.adaptiveTier, request.reasoningBudgetTokens])
      return { content: response, reasoning: '', elapsed_ms: 1 }
    },
  })
  assert.deepEqual(requests, [['routine', 16384]])
  assert.equal(result.advice.parse_failed, false)
  assert.equal(result.advice.unit_final_actions[0].action_code, 'build_improvement')
  assert.deepEqual(result.feedback, [])
})

test('adaptive strategic refresh keeps event-triggered planning deep and backs off to full budget on malformed output', async () => {
  const world = makeWorld()
  const args = {
    adaptive: true,
    world,
    inspect: restoreInspect(world),
    triggerDetail: '测试',
    config: { victory_goal: '科技胜利', intent_style: '', hard_constraints: [] },
    previousPlan: null,
    previousProgress: null,
  }
  const response = '{"phase_name":"铺城","grand_thesis":"优先发展科技"}'
  for (const [reason, budget] of [['initial', 16384], ['periodic', 16384], ['city_change', 32768], ['user_edit', 32768]] as const) {
    const plan = await generateStrategicPlan({
      ...args,
      triggerReason: reason,
      completionFn: async (request) => {
        assert.equal(request.reasoningBudgetTokens, budget)
        if (reason === 'periodic') assert.match(request.messages[0].content, /上一版以来的变化/)
        return { content: response, reasoning: '', elapsed_ms: 1 }
      },
    })
    assert.ok(plan.doc)
  }
  const budgets: number[] = []
  const plan = await generateStrategicPlan({
    ...args,
    triggerReason: 'periodic',
    completionFn: async (request) => {
      budgets.push(request.reasoningBudgetTokens!)
      return { content: budgets.length === 1 ? '' : response, reasoning: '', elapsed_ms: 1 }
    },
  })
  assert.ok(plan.doc)
  assert.deepEqual(budgets, [16384, 32768])
  assert.equal(plan.elapsedMs, 2)
})

test('reconcileCommitments feeds back active promises, detects stale targets, isolates branches, and tracks four-state monitoring', () => {
  const cCampus = parseCommitments(
    [{ action_code: 'set_production', parameters: { city_id: 1, item: 'DISTRICT_CAMPUS' }, due_turn: 26 }],
    20,
  )[0]
  const cWonder = parseCommitments(
    [{ action_code: 'set_production', parameters: { city_id: 1, item: 'BUILDING_PYRAMIDS' }, due_turn: 28 }],
    20,
  )[0]
  const cUnit = parseCommitments(
    [{ action_code: 'upgrade_unit', parameters: { unit_id: 99 }, due_turn: 25 }],
    20,
  )[0]
  const cOtherBranch = parseCommitments(
    [{ action_code: 'research', parameters: { item: 'TECH_MINING' }, due_turn: 27 }],
    20,
  )[0]

  const f20 = makeFrame('p20', makeWorld({ turn: 20 }), { commitments: [cCampus, cWonder, cUnit] })
  const fFork = makeFrame('pFork', makeWorld({ turn: 20, session: 'other-load' }), {
    commitments: [cOtherBranch],
  })
  const f22 = makeFrame('p22', makeWorld({ turn: 22 }), {
    planUpdates: parsePlanUpdates(
      [
        {
          target_kind: 'commitment',
          target_id: commitmentId(cCampus),
          op: 'pause',
          reason: '蛮族迫近，先补投石兵',
          resume_condition: '首都周边安全后恢复',
        },
      ],
      22,
    ),
  })

  const w23 = makeWorld({
    turn: 23,
    builtWonders: [{ wonder: 'BUILDING_PYRAMIDS', owner_player: 2 }],
  })
  const rec = reconcileCommitments(w23, [f20, fFork, f22])
  assert.equal(rec.active.length, 3)
  assert.ok(!rec.active.some((c) => c.action_code === 'research'), 'other session branch must be isolated')

  const campusRec = rec.active.find((c) => c.id === commitmentId(cCampus))
  assert.equal(campusRec?.status, 'paused')
  assert.equal(campusRec?.turns_remaining, 3)
  assert.match(campusRec?.pause_reason || '', /蛮族/)

  const wonderRec = rec.active.find((c) => c.id === commitmentId(cWonder))
  assert.match(wonderRec?.stale_reason || '', /已被建成/)

  const unitRec = rec.active.find((c) => c.id === commitmentId(cUnit))
  assert.match(unitRec?.stale_reason || '', /单位 #99 已不存在/)

  // Now abandon wonder on T23 and fulfill campus on T24; let unit expire on T26
  const f23 = makeFrame('p23', w23, {
    planUpdates: parsePlanUpdates(
      [
        {
          target_kind: 'commitment',
          target_id: commitmentId(cWonder),
          op: 'abandon',
          reason: '金字塔已被他国抢建',
        },
      ],
      23,
    ),
  })
  const f24 = makeFrame('p24', makeWorld({ turn: 24 }), {
    submitted: [
      { action_code: 'set_production', parameters: { city_id: 1, item: 'DISTRICT_CAMPUS' }, status: 'confirmed' },
    ],
  })
  const f26 = makeFrame('p26', makeWorld({ turn: 26 }))

  const report = monitoringReport([f20, f22, f23, f24, f26])
  assert.equal(report.fulfilled, 1)
  assert.equal(report.cancelled, 1)
  assert.equal(report.overdue, 1)
  assert.equal(report.pending, 0)
  assert.equal(report.fulfillmentRate, 0.5)
  assert.ok(Math.abs((report.strictFulfillmentRate ?? 0) - 1 / 3) < 1e-6)
})

test('detectProductionChurn flags unprovoked unfinished switches within 3 turns while allowing crisis switches', () => {
  const f10 = makeFrame('p10', makeWorld({ turn: 10 }), {
    submitted: [
      { action_code: 'set_production', parameters: { city_id: 1, item: 'BUILDING_GRANARY' }, status: 'confirmed' },
    ],
  })
  const f12Calm = makeFrame('p12', makeWorld({ turn: 12 }), {
    submitted: [
      { action_code: 'set_production', parameters: { city_id: 1, item: 'BUILDING_MONUMENT' }, status: 'confirmed' },
    ],
  })
  const churnCalm = detectProductionChurn([f10, f12Calm])
  assert.equal(churnCalm.count, 1)

  const f12Crisis = makeFrame(
    'p12c',
    makeWorld({
      turn: 12,
      visibleHostiles: [{ owner: 63, type: 'UNIT_WARRIOR', x: 6, y: 5, distance_to_own_city: 1 }],
    }),
    {
      submitted: [
        { action_code: 'set_production', parameters: { city_id: 1, item: 'UNIT_SLINGER' }, status: 'confirmed' },
      ],
    },
  )
  const churnCrisis = detectProductionChurn([f10, f12Crisis])
  assert.equal(churnCrisis.count, 0)
})

test('evaluateStrategicProgress auto-completes milestones, tracks reservations, and handles crisis defer/resume', () => {
  const doc: StrategicPlanDoc = {
    phase_name: '早期铺城与学院锁锤期',
    horizon_turns: [10, 45],
    grand_thesis: '安全铺出 3 城并优先在首都拍下学院锁造价',
    milestones: [
      {
        id: 'ms-cities',
        title: '建成 2 座城市',
        due_turn: 30,
        status: 'active',
        metric_check: { kind: 'cities', target: 2 },
      },
      {
        id: 'ms-campus',
        title: '动工首座学院',
        due_turn: 40,
        status: 'active',
        metric_check: { kind: 'campus', target: 1 },
      },
      {
        id: 'ms-pyramids',
        title: '抢建金字塔',
        due_turn: 45,
        status: 'active',
        metric_check: { kind: 'wonder', target: 'BUILDING_PYRAMIDS' },
      },
    ],
    tech_focus: [{ code: 'TECH_WRITING', reason: '解锁学院' }],
    civic_focus: [{ code: 'CIVIC_POLITICAL_PHILOSOPHY', reason: '切古典政体' }],
    city_roles: [{ city_id: 1, city_name: '西安', role: '科技核心', next_projects: ['DISTRICT_CAMPUS'] }],
    diplomacy_stance: [],
    resource_reservations: [
      { id: 'res-gold', resource: 'gold', amount: 110, purpose: '升级剑客', until_turn: 35 },
      { id: 'res-old', resource: 'faith', amount: 25, purpose: '已过期预留', until_turn: 15 },
    ],
    revision_reason: '初始规划',
  }

  const wCrisis = makeWorld({
    turn: 25,
    cities: {
      1: makeWorld().cities[1],
      2: { ...makeWorld().cities[1], id: 2, name: '洛阳', x: 10, y: 5 },
    },
    builtWonders: [{ wonder: 'BUILDING_PYRAMIDS', owner_player: 3 }],
  })

  const evalCrisis = evaluateStrategicProgress(wCrisis, doc, {
    victoryGoal: '科技胜利',
    crisis: true,
    previouslyCrisis: false,
  })
  const msCities = evalCrisis.updatedDoc.milestones.find((m) => m.id === 'ms-cities')
  const msPyramids = evalCrisis.updatedDoc.milestones.find((m) => m.id === 'ms-pyramids')
  const msCampusProg = evalCrisis.progress.milestones.find((m) => m.id === 'ms-campus')
  assert.equal(msCities?.status, 'completed')
  assert.equal(msCities?.achieved_turn, 25)
  assert.equal(msPyramids?.status, 'abandoned')
  assert.equal(msCampusProg?.temporarily_deferred_by_crisis, true)

  // Gold reservation leaves 180 - 110 = 70 free balance; expired faith reservation dropped
  assert.equal(evalCrisis.updatedDoc.resource_reservations.length, 1)
  const goldRes = evalCrisis.progress.reservations.find((r) => r.id === 'res-gold')
  assert.equal(goldRes?.free_balance, 70)
  assert.equal(goldRes?.shortfall, 0)

  // Next turn crisis clears -> campus appears in resumable_after_crisis
  const evalRecovered = evaluateStrategicProgress(makeWorld({ turn: 26, cities: wCrisis.cities }), evalCrisis.updatedDoc, {
    victoryGoal: '科技胜利',
    crisis: false,
    previouslyCrisis: true,
  })
  assert.ok(evalRecovered.progress.resumable_after_crisis.some((r) => r.id === 'ms-campus'))

  // applyPlanUpdatesToDoc respects user lock for abandon
  const lockedApply = applyPlanUpdatesToDoc(
    evalRecovered.updatedDoc,
    [{ target_kind: 'milestone', target_id: 'ms-campus', op: 'abandon', reason: '想放弃' }],
    26,
    true,
  )
  assert.equal(lockedApply.changed, false)
  const unlockedPause = applyPlanUpdatesToDoc(
    evalRecovered.updatedDoc,
    [
      {
        target_kind: 'milestone',
        target_id: 'ms-campus',
        op: 'pause',
        reason: '先补移民',
        resume_condition: '移民造完后恢复',
      },
    ],
    26,
    false,
  )
  assert.equal(unlockedPause.changed, true)
  assert.equal(unlockedPause.doc.milestones.find((m) => m.id === 'ms-campus')?.status, 'paused')
})

test('shouldRefreshStrategicPlan triggers on structural changes, 15T cadence, and respects debounce and user lock', () => {
  const wT1NoCity = makeWorld({ turn: 1, cities: {} })
  assert.equal(
    shouldRefreshStrategicPlan({
      world: wT1NoCity,
      latestPlan: null,
      progress: null,
      victoryGoal: '科技胜利',
    }).shouldRefresh,
    false,
  )

  const wT2 = makeWorld({ turn: 2 })
  assert.equal(
    shouldRefreshStrategicPlan({
      world: wT2,
      latestPlan: null,
      progress: null,
      victoryGoal: '科技胜利',
    }).reason,
    'initial',
  )

  const baseRecord: StrategicPlanRecord = {
    id: 'splan-1',
    match_id: 'm1',
    session: 'sess-main',
    player: 0,
    ruleset: 'RULESET_EXPANSION_2',
    turn_number: 20,
    version: 1,
    trigger_reason: 'initial',
    victory_goal: '科技胜利',
    locked_by_user: false,
    plan_json: {
      phase_name: '开局',
      horizon_turns: [20, 45],
      grand_thesis: '稳健发育',
      milestones: [{ id: 'ms-1', title: '3城', due_turn: 45, status: 'active' }],
      tech_focus: [],
      civic_focus: [],
      city_roles: [],
      diplomacy_stance: [],
      resource_reservations: [],
      revision_reason: '初始',
    },
    progress_json: {
      evaluated_turn: 20,
      city_count: 1,
      era: 0,
      war_civ_ids: [],
      crisis: false,
      milestones: [],
      reservations: [],
      resumable_after_crisis: [],
      counts: { active: 1, paused: 0, completed: 0, abandoned: 0, overdue_active: 0 },
    },
    created_at: new Date().toISOString(),
  }

  // Within 3T debounce, soft model_request is ignored
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 21 }),
      latestPlan: baseRecord,
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
      requestedByModel: true,
    }).shouldRefresh,
    false,
  )

  // Immediate war triggers even within 1 turn
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 21, metCivs: [{ player_id: 1, name: '罗马', leader: '图拉真', at_war: true, relationship: -30 }] }),
      latestPlan: baseRecord,
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
    }).reason,
    'war_peace',
  )

  // New city triggers immediately
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({
        turn: 21,
        cities: { 1: wT2.cities[1], 2: { ...wT2.cities[1], id: 2, name: '洛阳' } },
      }),
      latestPlan: baseRecord,
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
    }).reason,
    'city_change',
  )

  // Era change triggers immediately
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 22, strategicContext: { current_era: 1, climate_level: 0, war_weariness: 0 } }),
      latestPlan: baseRecord,
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
    }).reason,
    'era_change',
  )

  // 15T periodic refresh on standard speed
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 35 }),
      latestPlan: baseRecord,
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
    }).reason,
    'periodic',
  )
  assert.equal(shouldRefreshStrategicPlan({
    world: makeWorld({ turn: 35 }),
    latestPlan: baseRecord,
    progress: baseRecord.progress_json as never,
    victoryGoal: '科技胜利',
    adaptive: true,
  }).shouldRefresh, false)
  assert.equal(shouldRefreshStrategicPlan({
    world: makeWorld({ turn: 45 }),
    latestPlan: baseRecord,
    progress: baseRecord.progress_json as never,
    victoryGoal: '科技胜利',
    adaptive: true,
  }).reason, 'periodic')

  // Locked plan suppresses automatic refresh (including periodic/war), but honors manual force
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 40, metCivs: [{ player_id: 1, name: '罗马', leader: '图拉真', at_war: true, relationship: -30 }] }),
      latestPlan: { ...baseRecord, locked_by_user: true },
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
    }).shouldRefresh,
    false,
  )
  assert.equal(
    shouldRefreshStrategicPlan({
      world: makeWorld({ turn: 40 }),
      latestPlan: { ...baseRecord, locked_by_user: true },
      progress: baseRecord.progress_json as never,
      victoryGoal: '科技胜利',
      force: true,
    }).reason,
    'user_edit',
  )
})

test('parseStrategicPlanResponse sanitizes output and turnAdvisor injects strategic_plan + active_commitments and parses plan_updates', async () => {
  const parsed = parseStrategicPlanResponse(
    JSON.stringify({
      phase_name: '古典学院冲刺期',
      horizon_turns: [20, 50],
      grand_thesis: '先稳边防，45T 前 3 城落地并拍出双学院',
      milestones: [
        { id: 'ms-camp', title: '建成 2 座学院', due_turn: 50, status: 'active', metric_check: { kind: 'campus', target: 2 } },
      ],
      tech_focus: [{ code: 'TECH_WRITING', reason: '解锁学院' }],
      civic_focus: [{ code: 'CIVIC_POLITICAL_PHILOSOPHY', reason: '切古典政体' }],
      city_roles: [{ city_id: 1, city_name: '西安', role: '科技首都', next_projects: ['DISTRICT_CAMPUS'] }],
      diplomacy_stance: [{ target_player: 1, civ_name: '罗马', stance: 'peace_trade', note: '友好交易' }],
      resource_reservations: [
        { id: 'res-gold', resource: 'gold', amount: 120, purpose: '留金买粮仓', until_turn: 30 },
      ],
      revision_reason: '进入古典前定调',
    }),
    { turn: 20, victoryGoal: '科技胜利', cities: [{ id: 1, name: '西安' }], speedFactor: 1 },
  )
  assert.ok(parsed)
  assert.equal(parsed.milestones.length, 1)
  assert.equal(parsed.resource_reservations[0].amount, 120)

  const world = makeWorld({ turn: 22 })
  const record: StrategicPlanRecord = {
    id: 'splan-test',
    match_id: 'm1',
    session: world.session,
    player: world.player,
    ruleset: world.ruleset,
    turn_number: 20,
    version: 1,
    trigger_reason: 'initial',
    victory_goal: '科技胜利',
    locked_by_user: false,
    plan_json: parsed,
    progress_json: {},
    created_at: new Date().toISOString(),
  }
  const evaluated = evaluateStrategicProgress(world, parsed, { victoryGoal: '科技胜利', crisis: false })
  const strategicCtx = buildTurnStrategicContext(record, evaluated.progress)
  const activeCommitment = {
    id: 'c:set_production:city_id=1&item=DISTRICT_CAMPUS',
    action_code: 'set_production',
    parameters: { city_id: 1, item: 'DISTRICT_CAMPUS' },
    due_turn: 26,
    created_turn: 20,
    turns_remaining: 4,
    status: 'pending' as const,
  }

  let capturedUserPrompt = ''
  const advice = await invokeLocalModelForTurn({
    inspect: restoreInspect(world),
    world,
    units: [
      { id: 10, name: '勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', category: 'melee', x: 5, y: 5, mp: 2, hp: 100 },
    ],
    cities: [{ id: 1, name: '西安', production_item: 'BUILDING_GRANARY' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '稳健发育',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['grand_strategy'],
      action_mode: 'advise_only',
    },
    strategies: [],
    strategicPlan: strategicCtx,
    learning: {
      memory: memory(world, [], '科技胜利'),
      commitments: { active: [activeCommitment], recently_overdue: [], recently_fulfilled_count: 0 },
      lessons: [],
    },
    knowledgeRetrieverFn: async () => ({
      total_matched: 0,
      matched_titles: [],
      entries: [],
      my_identity: undefined,
    }),
    completionFn: async (req) => {
      capturedUserPrompt = req.messages[1]?.content || ''
      return {
        content: JSON.stringify({
          thought_process: '按长期战略推进',
          turn_summary: '推进学院准备并结束回合',
          monitored_domains: ['cities', 'economy', 'technology'],
          commitments: [{ action_code: 'research', parameters: { item: 'TECH_BRONZE_WORKING' }, due_turn: 28 }],
          plan_updates: [
            {
              target_kind: 'reservation',
              target_id: 'res-gold',
              op: 'release_reservation',
              reason: '粮仓即将自然完工，释放金币预留',
            },
          ],
          request_strategy_refresh: true,
          steps: [
            {
              unit_id: 10,
              action_code: 'skip_unit',
              action_label: '驻守待命',
              parameters: { unit_id: 10 },
              target: '原地',
              urgency: 'low',
              reason: '守城待命',
            },
            {
              unit_id: 0,
              action_code: 'end_turn',
              action_label: '结束本回合',
              parameters: {},
              target: '回合推进',
              urgency: 'low',
              reason: '收尾',
            },
          ],
        }),
        reasoning: '',
        elapsed_ms: 12,
      }
    },
  })

  const sentPayload = JSON.parse(capturedUserPrompt)
  assert.equal(sentPayload.strategic_plan.phase_name, '古典学院冲刺期')
  assert.equal(sentPayload.active_commitments.length, 1)
  assert.equal(sentPayload.active_commitments[0].id, activeCommitment.id)
  assert.equal(advice.plan_updates?.length, 1)
  assert.equal(advice.plan_updates?.[0].op, 'release_reservation')
  assert.equal(advice.request_strategy_refresh, true)
})

test('LLM truncation detector, event recorder hook, and context usage merge preserve truncation telemetry', async () => {
  const { isLlmResponseTruncated, recordLlmTruncationEvent, setTruncationRecorderForTest } = await import(
    '../agent/llmAudit.js'
  )
  const { mergeTurnContextUsage, usageToTurnContext } = await import('../agent/llmClient.js')

  assert.equal(isLlmResponseTruncated({ finishReason: 'length', completionTokens: 2048, maxTokens: 4096 }), true)
  assert.equal(isLlmResponseTruncated({ finishReason: 'stop', completionTokens: 4096, maxTokens: 4096 }), true)
  assert.equal(isLlmResponseTruncated({ finishReason: 'stop', completionTokens: 1200, maxTokens: 4096 }), false)

  const captured: Array<{ callSite: string; maxTokens: number }> = []
  setTruncationRecorderForTest((ev) => captured.push({ callSite: ev.callSite, maxTokens: ev.maxTokens }))
  try {
    recordLlmTruncationEvent({
      callSite: 'strategic_plan',
      model: 'local-model',
      maxTokens: 4096,
      completionTokens: 4096,
      reasoningTokens: 4096,
      contentLength: 0,
      finishReason: 'length',
      parseFailed: true,
    })
  } finally {
    setTruncationRecorderForTest(null)
  }
  assert.equal(captured.length, 1)
  assert.equal(captured[0].callSite, 'strategic_plan')

  const u1 = usageToTurnContext({
    prompt_tokens: 1000,
    completion_tokens: 4096,
    total_tokens: 5096,
    cached_tokens: 0,
    reasoning_tokens: 4096,
    context_window: 262144,
    truncated: true,
    finish_reason: 'length',
  })
  const u2 = usageToTurnContext({
    prompt_tokens: 1200,
    completion_tokens: 800,
    total_tokens: 2000,
    cached_tokens: 0,
    reasoning_tokens: 400,
    context_window: 262144,
    finish_reason: 'stop',
  })
  const merged = mergeTurnContextUsage(u1, u2)
  assert.equal(merged?.truncated_calls, 1)
  assert.equal(merged?.calls, 2)
})

test('rolling quiet plan reuses a verified unchanged state without a model and invalidates on new opportunities or expiry', async () => {
  const input = { ...adaptiveInput(), enablePreparedPlanning: true }
  let calls = 0
  const completionFn: NonNullable<TurnPlanningInput['completionFn']> = async () => {
    calls++
    return { content: JSON.stringify({ steps: [{ action_code: 'end_turn', parameters: {} }],
      rolling_plan: { turns: 3, quiet_when_unchanged: true } }), reasoning: '', elapsed_ms: 1 }
  }
  const initial = await invokeLocalModelForTurn({ ...input, completionFn })
  assert.ok(initial.prepared_plan)
  const next = { ...input, preparedPlan: initial.prepared_plan, inspect: { ...input.inspect, turn: input.inspect.turn + 1 }, completionFn }
  const reused = await invokeLocalModelForTurn(next)
  assert.equal(reused.used_prepared_plan, true)
  assert.equal(calls, 1)
  assert.deepEqual(reused.unit_final_actions.map(s => s.action_code), ['end_turn'])
  assert.equal(reused.prepared_plan?.untilTurn, initial.prepared_plan.untilTurn)
  const changed = await invokeLocalModelForTurn({ ...next, inspect: { ...next.inspect, research: null } })
  assert.equal(changed.used_prepared_plan, undefined)
  assert.equal(calls, 2)
  await invokeLocalModelForTurn({ ...next, inspect: { ...next.inspect, turn: initial.prepared_plan.untilTurn + 1 } })
  assert.equal(calls, 3)
  await invokeLocalModelForTurn({ ...next, userInstruction: '优先防御' })
  assert.equal(calls, 4)
})

test('a conditional builder follow-up is reused only after exact position, legal action and confirmed prior batch', async () => {
  const w = makeWorld({ units: { 11: { id: 11, type: 'UNIT_BUILDER', x: 5, y: 6, moves: 2, damage: 0, activity: -1 } },
    blocker: 'ENDTURN_BLOCKING_UNITS', readyUnit: 11, unitActions: { 11: ['skip_unit'] },
    builderTasks: [{ unit_id: 11, x: 5, y: 6, charges: 2, can_build_here: [], nearby_targets: [
      { x: 5, y: 7, distance: 1, terrain: 'TERRAIN_GRASS', feature: null, improvement: 'IMPROVEMENT_FARM', resource: null, resource_name: null },
    ] }],
  })
  const input = { ...adaptiveInput(w), enablePreparedPlanning: true,
    units: [{ id: 11, name: '工人', type: '建造者', raw_type: 'UNIT_BUILDER', x: 5, y: 6, mp: 2, hp: 100 }] }
  const source = await invokeLocalModelForTurn({ ...input, completionFn: async () => ({ reasoning: '', elapsed_ms: 1,
    content: JSON.stringify({ steps: [{ action_code: 'move_unit', unit_id: 11, parameters: { unit_id: 11, x: 5, y: 7 } }],
      defer_end_turn: true, rolling_plan: { turns: 3, quiet_when_unchanged: true,
        follow_up: { action_code: 'build_improvement', unit_id: 11, x: 5, y: 7, item: 'IMPROVEMENT_FARM' } } }),
  }) })
  assert.ok(source.prepared_plan?.followUp)
  const arrived = { ...w, units: { 11: { ...w.units['11'], y: 7, moves: 1 } },
    unitActions: { 11: ['build_improvement', 'skip_unit'] },
    builderTasks: [{ unit_id: 11, x: 5, y: 7, charges: 2, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [] }] }
  const next = { ...input, world: arrived, inspect: restoreInspect(arrived), units: [{ ...input.units[0], y: 7, mp: 1 }],
    preparedPlan: source.prepared_plan, sameTurnContext: { phaseIndex: 2, maxPhases: 6, executedSteps: [], previousBatchVerified: true } }
  let calls = 0
  const completionFn = async () => { calls++; return { reasoning: '', elapsed_ms: 1, content: '{"steps":[]}' } }
  const reused = await invokeLocalModelForTurn({ ...next, completionFn })
  assert.equal(reused.used_prepared_plan, true)
  assert.equal(calls, 0)
  assert.deepEqual(reused.unit_final_actions.map(s => s.action_code), ['build_improvement', 'end_turn'])
  await invokeLocalModelForTurn({ ...next, sameTurnContext: { ...next.sameTurnContext, previousBatchVerified: false }, completionFn })
  assert.equal(calls, 1)
})

test('budget detection is independent from output truncation and a hard-truncated valid prefix is never executed', async () => {
  const { reachedReasoningBudget } = await import('../agent/llmClient.js')
  assert.equal(reachedReasoningBudget('', 4113, 4096), true)
  assert.equal(reachedReasoningBudget('I have thought about this long enough; time to give my answer.', undefined, 4096), true)
  assert.equal(reachedReasoningBudget('自然结束', 400, 4096), false)
  const input = adaptiveInput()
  const requests: number[] = []
  const rejected = await invokeLocalModelForTurn({ ...input, completionFn: async request => {
    requests.push(request.reasoningBudgetTokens!)
    return { content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}', reasoning: '', elapsed_ms: 1,
      truncated: true, finish_reason: 'length' }
  } })
  assert.equal(rejected.parse_failed, true)
  assert.deepEqual(rejected.unit_final_actions, [])
  assert.deepEqual(requests, [8192, 16384])
})

test('a stopped malformed JSON answer is repaired with a small format-only call before a full replan', async () => {
  const calls: string[] = []
  const advice = await invokeLocalModelForTurn({ ...adaptiveInput(), completionFn: async r => {
    calls.push(r.callSite || '')
    return calls.length === 1
      ? { content: '{"steps":[{"action_code":"end_turn","parameters":{},}]}', reasoning: '', elapsed_ms: 10, finish_reason: 'stop' }
      : { content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}', reasoning: '', elapsed_ms: 1, finish_reason: 'stop' }
  } })
  assert.deepEqual(calls, ['turn_advisor', 'turn_advisor_repair'])
  assert.equal(advice.parse_failed, false)
  assert.equal(advice.elapsed_ms, 11)
  assert.deepEqual(advice.unit_final_actions.map(s => s.action_code), ['end_turn'])
})

test('an ordinary delegation response uses a narrow prompt and validates the model choice', async () => {
  const input = adaptiveInput(makeWorld({ units: {}, dialogue: { id: 2, other: 1, serial: 3,
    type: 'DIPLOMATIC_DELEGATION', phase: 'NONE', choices: ['WELCOME', 'REFUSE', 'EXIT'] }, active: false }))
  const result = await invokeLocalModelForTurn({ ...input, completionFn: async request => {
    assert.match(request.messages[0].content, /"action_code":"respond_to_dialogue"/)
    const prompt = JSON.parse(request.messages[1].content)
    assert.equal(prompt.dialogue.type, 'DIPLOMATIC_DELEGATION')
    assert.equal(prompt.all_units, undefined)
    assert.equal(request.reasoningBudgetTokens, 16384)
    return { content: '{"steps":[{"action_code":"respond_to_dialogue","parameters":{"dialogue_id":2,"statement_serial":3,"choice":"WELCOME"}}]}', reasoning: '', elapsed_ms: 1 }
  } })
  assert.deepEqual(result.unit_final_actions.map(s => s.action_code), ['respond_to_dialogue'])

  const aliased = await invokeLocalModelForTurn({ ...input, completionFn: async () => ({
    content: '{"steps":[{"respond_to_dialogue":{"dialogue_id":2,"statement_serial":3,"choice":"WELCOME"}}]}',
    reasoning: '',
    elapsed_ms: 1,
  }) })
  assert.deepEqual(aliased.unit_final_actions.map(s => s.action_code), ['respond_to_dialogue'])
  assert.equal(aliased.unit_final_actions[0].parameters.choice, 'WELCOME')
})

test('token limit normalization enforces 16k output headroom and describeModelRequest reflects exact sent limits', async () => {
  const { normalizeTokenLimits } = await import('../agent/llmClient.js')
  assert.deepEqual(normalizeTokenLimits(8192, 8192), { maxTokens: 24576, reasoningBudgetTokens: 8192 })
  assert.deepEqual(normalizeTokenLimits(16384, 16384), { maxTokens: 32768, reasoningBudgetTokens: 16384 })
  assert.deepEqual(normalizeTokenLimits(65536, 49152), { maxTokens: 65536, reasoningBudgetTokens: 49152 })
  assert.deepEqual(normalizeTokenLimits(32768, 57344), { maxTokens: 65536, reasoningBudgetTokens: 57344 })
  assert.deepEqual(normalizeTokenLimits(16384, undefined), { maxTokens: 16384, reasoningBudgetTokens: undefined })
  assert.deepEqual(
    describeModelRequest({ callSite: 'turn_advisor', maxTokens: 8192, reasoningBudgetTokens: 8192, reasoningEffort: 'high' }, true),
    {
      callSite: 'turn_advisor',
      maxTokens: 24576,
      reasoningBudgetTokens: 8192,
      reasoningEffort: 'high',
      thinkingIntensity: undefined,
      adaptiveTier: undefined,
    },
  )
  assert.deepEqual(
    describeModelRequest({ callSite: 'turn_advisor', maxTokens: 8192, reasoningBudgetTokens: 8192, reasoningEffort: 'high' }, false),
    {
      callSite: 'turn_advisor',
      maxTokens: 8192,
      reasoningEffort: 'high',
      thinkingIntensity: undefined,
      adaptiveTier: undefined,
    },
  )
})

test('bidirectional adaptive budget scales up fast and scales down only after 3 clean low-usage turns per tier', async () => {
  const { adjustAdaptiveReasoningBudget } = await import('../agent/planningEffort.js')
  const routineBase = { maxTokens: 32768, reasoningEffort: 'high' as const, reasoningBudgetTokens: 16384 }
  const quietBase = { maxTokens: 24576, reasoningEffort: 'low' as const, reasoningBudgetTokens: 8192 }
  const deepBase = { maxTokens: 65536, reasoningEffort: 'xhigh' as const, reasoningBudgetTokens: 32768 }

  // Fast scale-up on budget hit or >= 85% utilization.
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 16400, budgetReached: true },
    ]).reasoningBudgetTokens,
    32768,
  )
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 14000 },
    ]).reasoningBudgetTokens,
    32768,
  )
  // Scale-up also raises maxTokens to preserve >= 16k output headroom.
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 16400, budgetReached: true },
    ]).maxTokens,
    49152,
  )
  // Hold at elevated rung after only 2 low turns (no oscillation back down).
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 4000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 3500 },
    ]).reasoningBudgetTokens,
    32768,
  )
  // Scale down one rung after 3 clean turns <= 60% of lower rung (16384 * 0.6 = 9830.4).
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 6000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 8000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 9000 },
    ]).reasoningBudgetTokens,
    16384,
  )
  // Do NOT scale down if one of the 3 turns exceeded 60% of lower rung or failed.
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 5000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 10500 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 4000 },
    ]).reasoningBudgetTokens,
    32768,
  )
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 3000, parseFailed: true },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 3000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 32768, reasoningTokens: 3000 },
    ]).reasoningBudgetTokens,
    32768,
  )
  // Scale down below default to tight floor (8192 for routine, 4096 for quiet, 16384 for deep).
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 2000 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 2500 },
      { callSite: 'turn_advisor', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 3000 },
    ]).reasoningBudgetTokens,
    8192,
  )
  assert.equal(
    adjustAdaptiveReasoningBudget('quiet', quietBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'quiet', reasoningBudgetTokens: 4096, reasoningTokens: 200 },
      { callSite: 'turn_advisor', adaptiveTier: 'quiet', reasoningBudgetTokens: 4096, reasoningTokens: 300 },
      { callSite: 'turn_advisor', adaptiveTier: 'quiet', reasoningBudgetTokens: 4096, reasoningTokens: 400 },
    ]).reasoningBudgetTokens,
    4096,
  )
  assert.equal(
    adjustAdaptiveReasoningBudget('deep', deepBase, [
      { callSite: 'turn_advisor', adaptiveTier: 'deep', reasoningBudgetTokens: 49152, reasoningTokens: 50000, budgetReached: true },
    ]).reasoningBudgetTokens,
    49152,
  )
  // Ignore other tiers and non-primary call sites (e.g. turn_advisor_retry).
  assert.equal(
    adjustAdaptiveReasoningBudget('routine', routineBase, [
      { callSite: 'turn_advisor_retry', adaptiveTier: 'routine', reasoningBudgetTokens: 16384, reasoningTokens: 16400, budgetReached: true },
      { callSite: 'turn_advisor', adaptiveTier: 'important', reasoningBudgetTokens: 24576, reasoningTokens: 24600, budgetReached: true },
    ]).reasoningBudgetTokens,
    16384,
  )
})

test('runaway structured JSON detector catches repetition loops only above 32k chars and spares QA/valid long JSON', async () => {
  const { detectRunawayStructuredOutput } = await import('../agent/llmClient.js')
  const repeatedBlock = '重复的局势分析片段：秦始皇在胶东施工空中花园并等待建造者。'.repeat(15)
  assert.equal(detectRunawayStructuredOutput(repeatedBlock.repeat(5), 'turn_advisor').runaway, false)

  const hugeLoop = repeatedBlock.repeat(100)
  assert.ok(hugeLoop.length > 32768)
  assert.equal(detectRunawayStructuredOutput(hugeLoop, 'turn_advisor').runaway, true)
  assert.equal(detectRunawayStructuredOutput(hugeLoop, 'strategic_plan').runaway, true)
  assert.equal(detectRunawayStructuredOutput(hugeLoop, 'turn_qa').runaway, false)

  // Distinct valid large JSON under 48k chars must NOT trigger runaway guard.
  const distinctJson = JSON.stringify({
    steps: Array.from({ length: 400 }, (_, i) => ({
      action_code: 'move_unit',
      unit_id: i,
      parameters: { x: i % 50, y: Math.floor(i / 50) },
      reason: `单位${i}巡逻探索区域坐标_${i * 17}`,
    })),
  })
  assert.ok(distinctJson.length > 32768)
  assert.equal(detectRunawayStructuredOutput(distinctJson, 'turn_advisor').runaway, false)
})

test('runaway truncation retries with higher repetition penalty instead of doubling thinking budget', async () => {
  const input = adaptiveInput()
  const seen: Array<{ callSite?: string; budget?: number; temp?: number; penalty?: number }> = []
  const advice = await invokeLocalModelForTurn({
    ...input,
    completionFn: async (request) => {
      seen.push({
        callSite: request.callSite,
        budget: request.reasoningBudgetTokens,
        temp: request.temperature,
        penalty: request.presencePenalty,
      })
      if (seen.length === 1) {
        return {
          content: '{"thought_process":"loop'.repeat(2000),
          reasoning: '',
          elapsed_ms: 5,
          truncated: true,
          runaway_output: true,
          finish_reason: 'runaway_guard',
        }
      }
      return {
        content: '{"steps":[{"action_code":"end_turn","parameters":{}}]}',
        reasoning: '',
        elapsed_ms: 2,
        finish_reason: 'stop',
      }
    },
  })
  assert.deepEqual(seen.map((s) => s.callSite), ['turn_advisor', 'turn_advisor_retry'])
  assert.equal(seen[1].budget, seen[0].budget)
  assert.equal(seen[1].temp, 0.7)
  assert.equal(seen[1].penalty, 1.2)
  assert.equal(advice.parse_failed, false)
})

test('strategic_plan_retry keeps maxTokens=65536 on non-compact failure and turn_qa/blind_judge retry on truncation', async () => {
  const world = makeWorld()
  const planMaxTokens: number[] = []
  const plan = await generateStrategicPlan({
    adaptive: true,
    world,
    inspect: restoreInspect(world),
    triggerReason: 'city_change',
    triggerDetail: '新城市',
    config: { victory_goal: '科技胜利', intent_style: '', hard_constraints: [] },
    previousPlan: null,
    previousProgress: null,
    completionFn: async (request) => {
      planMaxTokens.push(request.maxTokens)
      return planMaxTokens.length === 1
        ? { content: '', reasoning: '', elapsed_ms: 1, truncated: true, finish_reason: 'length' }
        : { content: '{"phase_name":"铺城","grand_thesis":"科技优先"}', reasoning: '', elapsed_ms: 1, finish_reason: 'stop' }
    },
  })
  assert.ok(plan.doc)
  assert.deepEqual(planMaxTokens, [65536, 65536])

  const { invokeLocalModelForQuestion } = await import('../agent/turnAdvisor.js')
  const qaSites: string[] = []
  const qaRes = await invokeLocalModelForQuestion({
    turnNumber: 10,
    question: '当前怎么走？',
    resources: {},
    units: [],
    cities: [],
    factions: [],
    plans: [],
    pendingSteps: [],
    recentMessages: [],
    knowledgeQuestionFn: async () => [],
    identityRetrieverFn: async () => null,
    completionFn: async (request) => {
      qaSites.push(request.callSite || '')
      return qaSites.length === 1
        ? { content: '未完', reasoning: '', elapsed_ms: 1, truncated: true, finish_reason: 'length' }
        : { content: '先派侦察兵探路。', reasoning: '', elapsed_ms: 2, finish_reason: 'stop' }
    },
  })
  assert.deepEqual(qaSites, ['turn_qa', 'turn_qa_retry'])
  assert.equal(qaRes.answer, '先派侦察兵探路。')
  assert.equal(qaRes.elapsed_ms, 3)

  const { blindJudgePlans } = await import('../learning/autoGate.js')
  const judgeSites: string[] = []
  const judgeRes = await blindJudgePlans({
    worldSummary: { turn: 10 },
    deductions: [],
    baseline: { summary: 'A', steps: [], highRisks: 0 },
    proposed: { summary: 'B', steps: [], highRisks: 0 },
    swapOrder: false,
    completionFn: async (request) => {
      judgeSites.push(request.callSite || '')
      assert.equal(request.reasoningBudgetTokens, 16384)
      return judgeSites.length === 1
        ? { content: '', reasoning: '', elapsed_ms: 1, provider: 'local', truncated: true, finish_reason: 'length' }
        : { content: '{"winner":"B","reason":"更稳健"}', reasoning: '', elapsed_ms: 1, provider: 'local', finish_reason: 'stop' }
    },
  })
  assert.deepEqual(judgeSites, ['blind_judge', 'blind_judge_retry'])
  assert.equal(judgeRes.winner, 'proposed')
})
