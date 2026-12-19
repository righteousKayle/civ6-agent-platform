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
  parseStrategicPlanResponse,
  shouldRefreshStrategicPlan,
  type StrategicPlanDoc,
  type StrategicPlanRecord,
} from '../agent/strategicPlanner.js'
import { invokeLocalModelForTurn } from '../agent/turnAdvisor.js'
import { memory } from '../learning/policy.js'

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
