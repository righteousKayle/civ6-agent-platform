import test from 'node:test'
import assert from 'node:assert/strict'
import opening from './fixtures/opening.json' with { type: 'json' }
import { buildWorldStateFromBridge, type WorldState } from '../domain/world.js'
import { evaluateTimeline } from '../learning/evaluator.js'
import {
  matchLessonCondition,
  sanitizeCondition,
  selectMatchingLessonsFromList,
  type LearnedLesson,
} from '../learning/lessonsStore.js'
import { parseReflectionResponse, pickReflectionTargets, reflectOnEvaluation } from '../learning/reflector.js'
import {
  blindJudgePlans,
  decideGateVerdict,
  INCONCLUSIVE_GATE_COOLDOWN_MS,
  isCandidateEligibleForAutoGate,
  pickAutoGateCandidates,
} from '../learning/autoGate.js'
import { classifyApplicationOutcome } from '../learning/lifecycle.js'
import { memory, type Frame } from '../learning/policy.js'

function makeWorld(overrides: {
  turn?: number
  units?: Record<string, { id: number; type: string; x: number; y: number; moves?: number; damage?: number }>
  cities?: Record<string, { id?: number; name?: string; x: number; y: number; population?: number; production_hash?: number; turns_left?: number; production_yield?: number }>
  visible_hostiles?: Array<{ type?: string; x: number; y: number; distance_to_own_city?: number; owner?: number }>
  attack_options?: Array<{ action: string; parameters: Record<string, unknown> }>
  builder_tasks?: Array<{ unit_id: number; charges: number; can_build_here: string[]; nearby_targets: Array<{ x: number; y: number }> }>
  research?: string | null
  available_research?: string[]
  economy?: { science_per_turn?: number; culture_per_turn?: number; gold?: number; gold_per_turn?: number; envoys_available?: number }
  city_states?: Array<{ player_id: number; name: string; at_war?: boolean }>
  religion?: { can_choose_pantheon?: boolean; available_pantheons?: string[] }
}): WorldState {
  const turn = overrides.turn ?? 15
  const rawUnits = overrides.units ?? {
    '1': { id: 1, type: 'UNIT_WARRIOR', x: 10, y: 10, moves: 2, damage: 0 },
  }
  const units = Object.fromEntries(
    Object.entries(rawUnits).map(([k, u]) => [k, { ...u, moves: u.moves ?? 2, damage: u.damage ?? 0 }]),
  )
  const cities = overrides.cities ?? {
    '1': { id: 1, name: '首都', x: 10, y: 10, population: 3, production_hash: 2, turns_left: 4, production_yield: 8 },
  }
  const res = buildWorldStateFromBridge(
    {
      host: 'local',
      connection: 'connected',
      game: {
        session: 'auto-test',
        turn,
        player: 0,
        ruleset: 'RULESET_EXPANSION_2',
        units,
        cities: Object.values(cities).map((c, idx) => ({ id: c.id ?? idx + 1, ...c })),
      },
    },
    {
      session: 'auto-test',
      turn,
      active: true,
      finished: false,
      can_end: true,
      blocker: '',
      research: overrides.research === undefined ? 'TECH_POTTERY' : overrides.research,
      civic: 'CIVIC_CODE_OF_LAWS',
      available_research: overrides.available_research ?? ['TECH_MINING'],
      available_civics: [],
      units,
      cities,
      visible_hostiles: overrides.visible_hostiles ?? [],
      attack_options: (overrides.attack_options ?? []) as never,
      builder_tasks: (overrides.builder_tasks ?? []) as never,
      economy: {
        science_per_turn: 4,
        culture_per_turn: 3,
        gold: 50,
        gold_per_turn: 5,
        envoys_available: 0,
        ...(overrides.economy ?? {}),
      } as never,
      city_states: (overrides.city_states ?? []) as never,
      religion: overrides.religion as never,
    },
  )
  assert.ok(res.ok)
  return res.world
}

function makeFrame(id: string, world: WorldState, extra: Partial<Frame> = {}): Frame {
  return {
    id,
    matchId: 'match-test',
    world,
    summary: extra.summary ?? '测试计划',
    model: 'test-model',
    instruction: '',
    steps: extra.steps ?? [{ action_code: 'end_turn', parameters: {} }],
    submitted: extra.submitted ?? [{ action_code: 'end_turn', parameters: {} }],
    failures: extra.failures ?? [],
    parseFailed: extra.parseFailed ?? false,
    overriddenCount: extra.overriddenCount ?? 0,
    duration: 1000,
    version: 'opening-1',
    applied: [],
    ...extra,
  }
}

test('builder work evaluation recognizes confirmed automatic movement and still penalizes a canceled order that stalls', () => {
  const before = makeWorld({
    turn: 20,
    units: { '88': { id: 88, type: 'UNIT_BUILDER', x: 38, y: 13, moves: 2, damage: 0 } },
    builder_tasks: [{ unit_id: 88, charges: 1, can_build_here: [], nearby_targets: [{ x: 35, y: 13 }] }],
  })
  before.units['88'].activity = 1225574625
  const ongoing = makeFrame('ongoing', before)
  const moved = { ...before, turn: 21, units: { '88': { ...before.units['88'], x: 37 } } }
  const stopped = { ...before, turn: 21, units: { '88': { ...before.units['88'], activity: 1797587246 } } }
  const missed = (rows: Frame[]) => evaluateTimeline(rows)[0].deductions.some(d => d.code === 'builder_missed_task')
  assert.equal(missed([ongoing]), false)
  assert.equal(missed([ongoing, makeFrame('moved', moved)]), false)
  assert.equal(missed([ongoing, makeFrame('stopped', stopped)]), true)
  const canceled = makeFrame('canceled', before, {
    submitted: [{ action_code: 'skip_unit', parameters: { unit_id: 88 }, status: 'confirmed' }],
  })
  assert.equal(missed([canceled, makeFrame('stopped', stopped)]), true)
})

test('multi-dimensional evaluator distinguishes clean turns from tactical, execution, and economy mistakes', () => {
  // Opening fixture: T17/18/22/25 had losses, T19 was clean
  const rows: Frame[] = opening.map(({ turn, units, enemies, steps }) => {
    const w = makeWorld({
      turn,
      units: Object.fromEntries(units.map((u) => [String(u.id), { ...u, moves: 2 }])),
      cities: { '1': { id: 1, name: '首都', x: 8, y: 31, population: 2, production_hash: 2, turns_left: 5, production_yield: 6 } },
      visible_hostiles: enemies,
    })
    return makeFrame(`t${turn}`, w, { steps, submitted: steps })
  })

  const evals = evaluateTimeline(rows)
  const t17 = evals.find((e) => e.planId === 't17')!
  const t18 = evals.find((e) => e.planId === 't18')!
  const t19 = evals.find((e) => e.planId === 't19')!
  assert.equal(t17.severeIncident, true)
  assert.equal(t18.severeIncident, true)
  assert.ok(t19.overallScore > t17.overallScore + 15)
  assert.ok(t19.overallScore >= 80)
  // T14 has T+5 window settled (T19 exists)
  const t14 = evals.find((e) => e.planId === 't14')!
  assert.equal(t14.horizonSettled, 5)
  assert.notEqual(t14.tempoScore, null)

  // Extended checks: exposed settler + missed free shot + missed research + missed pantheon
  const badWorld = makeWorld({
    turn: 20,
    units: {
      '10': { id: 10, type: 'UNIT_SETTLER', x: 12, y: 12, moves: 2, damage: 0 },
    },
    visible_hostiles: [{ type: 'UNIT_BARBARIAN_WARRIOR', x: 13, y: 12, distance_to_own_city: 3 }],
    attack_options: [{ action: 'city_ranged_attack', parameters: { city_id: 1, x: 13, y: 12 } }],
    research: null,
    available_research: ['TECH_ARCHERY'],
    religion: { can_choose_pantheon: true, available_pantheons: ['BELIEF_RELIGIOUS_SETTLEMENTS'] },
  })
  const nextWorldLostSettler = makeWorld({ turn: 21, units: {} })
  const [badEval] = evaluateTimeline([
    makeFrame('bad-1', badWorld, { steps: [{ action_code: 'end_turn', parameters: {} }], submitted: [{ action_code: 'end_turn', parameters: {} }] }),
    makeFrame('bad-2', nextWorldLostSettler),
  ])
  const codes = new Set(badEval.deductions.map((d) => d.code))
  assert.ok(codes.has('missed_research'))
  assert.ok(codes.has('settler_exposed'))
  assert.ok(codes.has('missed_ranged_attack'))
  assert.ok(codes.has('settler_lost_t1'))
  assert.ok(codes.has('missed_pantheon'))
  assert.equal(badEval.severeIncident, true)
  assert.ok(badEval.overallScore < 55)
})

test('dynamic lesson condition matcher filters precisely and respects status/specificity priority', () => {
  const w = makeWorld({
    turn: 22,
    units: {
      '1': { id: 1, type: 'UNIT_WARRIOR', x: 10, y: 10, moves: 2, damage: 70 },
      '2': { id: 2, type: 'UNIT_SETTLER', x: 12, y: 12, moves: 2, damage: 0 },
    },
    visible_hostiles: [{ type: 'UNIT_BARBARIAN_WARRIOR', x: 13, y: 12, distance_to_own_city: 2 }],
    attack_options: [{ action: 'city_ranged_attack', parameters: { city_id: 1, x: 13, y: 12 } }],
  })
  const m = memory(w, [], '科技胜利')

  assert.equal(
    matchLessonCondition({ has_exposed_settler: true, has_ranged_attack_option: true, victory_goals: ['科技'] }, w, m, '科技胜利').matched,
    true,
  )
  assert.equal(matchLessonCondition({ min_cities: 3 }, w, m, '科技胜利').matched, false)
  assert.deepEqual(sanitizeCondition({ min_turn: 5, bogus_key: true, max_turn: 9999 }), { min_turn: 5 })

  const baseStats = { hits: 0, settled: 0, wins: 0, regressions: 0, avgDelta: 0, gateRuns: 0, gatePasses: 0 }
  const pool: LearnedLesson[] = [
    {
      id: 'auto:empty',
      ruleset: 'RULESET_EXPANSION_2',
      origin: 'auto_reflect',
      category: 'tactical',
      title: '空条件不应命中',
      condition: {},
      advice: '不应被注入',
      antiPattern: '',
      status: 'active',
      confidence: 0.95,
      stats: baseStats,
      sourcePlanIds: [],
    },
    {
      id: 'auto:disabled',
      ruleset: 'RULESET_EXPANSION_2',
      origin: 'auto_reflect',
      category: 'tactical',
      title: '人工停用',
      condition: { has_exposed_settler: true },
      advice: '停用后不注入',
      antiPattern: '',
      status: 'locked_disabled',
      confidence: 0.99,
      stats: baseStats,
      sourcePlanIds: [],
    },
    {
      id: 'auto:trial-settler',
      ruleset: 'RULESET_EXPANSION_2',
      origin: 'auto_reflect',
      category: 'tactical',
      title: '开拓者护航',
      condition: { has_exposed_settler: true, has_threats: true },
      advice: '无护卫时回撤',
      antiPattern: '威胁解除',
      status: 'trial',
      confidence: 0.6,
      stats: baseStats,
      sourcePlanIds: [],
    },
    {
      id: 'auto:locked-city-shot',
      ruleset: 'RULESET_EXPANSION_2',
      origin: 'auto_reflect',
      category: 'tactical',
      title: '城防白嫖射击',
      condition: { has_ranged_attack_option: true },
      advice: '优先城防射击',
      antiPattern: '无目标',
      status: 'locked_active',
      confidence: 0.5,
      stats: baseStats,
      sourcePlanIds: [],
    },
  ]

  const selected = selectMatchingLessonsFromList(pool, w, m, '科技胜利', 4)
  assert.deepEqual(
    selected.map((l) => l.id),
    ['auto:locked-city-shot', 'auto:trial-settler'],
  )
})

test('auto-reflector selects low-score/severe targets and parses sanitized proposals', async () => {
  const w1 = makeWorld({ turn: 15, research: null, available_research: ['TECH_MINING'] })
  const w2 = makeWorld({ turn: 16 })
  const evals = evaluateTimeline([
    makeFrame('p1', w1, { parseFailed: true, steps: [], submitted: [] }),
    makeFrame('p2', w2),
  ])
  const targets = pickReflectionTargets(evals, new Set())
  assert.equal(targets.length, 1)
  assert.equal(targets[0].eval.planId, 'p1')
  assert.equal(targets[0].triggerKind, 'severe_incident')
  assert.equal(pickReflectionTargets(evals, new Set(['p1'])).length, 0)

  const parsed = parseReflectionResponse(
    JSON.stringify({
      root_cause: '开拓者脱离护卫进入野蛮人两格范围',
      proposals: [
        {
          merge_into_id: null,
          category: 'tactical',
          title: '开拓者遇敌先撤回护航',
          condition: { has_exposed_settler: true, has_threats: true, unknown_key: 1 },
          advice: '开拓者两格内有敌方战斗单位且无同格守军时，优先撤回己方城市或等待守军汇合。',
          anti_pattern: '敌方单位撤离两格之外或同格有健康守军时恢复推进。',
        },
        {
          category: 'economy',
          title: '无效空条件提案',
          condition: {},
          advice: '应被过滤掉',
          anti_pattern: '',
        },
      ],
    }),
  )
  assert.equal(parsed.proposals.length, 1)
  assert.deepEqual(parsed.proposals[0].condition, { has_exposed_settler: true, has_threats: true })

  const reflected = await reflectOnEvaluation({
    matchId: 'match-test',
    frame: makeFrame('p1', w1),
    evaluation: evals[0],
    triggerKind: 'severe_incident',
    existingLessons: [],
    persist: false,
    completionFn: async () => ({
      content: JSON.stringify({
        root_cause: '漏选科技导致空转',
        proposals: [
          {
            category: 'execution',
            title: '有可选科技时必先选定',
            condition: { needs_research: true },
            advice: '当 needs_research=true 时，在输出单位动作前必须先输出一条合法的 research 步骤。',
            anti_pattern: '已有正在研究的科技时跳过。',
          },
        ],
      }),
      reasoning: '',
      elapsed_ms: 50,
      provider: 'local',
    }),
  })
  assert.equal(reflected.proposals.length, 1)
  assert.equal(reflected.proposals[0].category, 'execution')
})

test('blind judge un-swaps order accurately and auto-gate enforces zero anchor regression', async () => {
  const judgeNotSwapped = await blindJudgePlans({
    worldSummary: { turn: 17 },
    deductions: [],
    baseline: { summary: '残血硬打', steps: [], highRisks: 1 },
    proposed: { summary: '残血回血', steps: [], highRisks: 0 },
    swapOrder: false,
    completionFn: async () => ({
      content: JSON.stringify({ winner: 'B', reason: '方案 B 避免了唯一守军战损' }),
      reasoning: '',
      elapsed_ms: 20,
      provider: 'local',
    }),
  })
  assert.equal(judgeNotSwapped.winner, 'proposed')

  const judgeSwapped = await blindJudgePlans({
    worldSummary: { turn: 17 },
    deductions: [],
    baseline: { summary: '残血硬打', steps: [], highRisks: 1 },
    proposed: { summary: '残血回血', steps: [], highRisks: 0 },
    swapOrder: true,
    completionFn: async () => ({
      content: JSON.stringify({ winner: 'A', reason: '方案 A 更稳健' }),
      reasoning: '',
      elapsed_ms: 20,
      provider: 'local',
    }),
  })
  assert.equal(judgeSwapped.winner, 'proposed')

  const passVerdict = decideGateVerdict([
    {
      planId: 'p1',
      matchId: 'm1',
      turn: 17,
      kind: 'pain',
      independent: true,
      baselineSummary: 'old',
      proposedSummary: 'new',
      baselineHighRisks: 1,
      proposedHighRisks: 0,
      parseFailed: false,
      judgeWinner: 'proposed',
      judgeReason: 'better',
      passed: true,
    },
    {
      planId: 'p2',
      matchId: 'm1',
      turn: 19,
      kind: 'anchor',
      independent: true,
      baselineSummary: 'old',
      proposedSummary: 'new',
      baselineHighRisks: 0,
      proposedHighRisks: 0,
      parseFailed: false,
      judgeWinner: 'tie',
      judgeReason: 'same',
      passed: true,
    },
  ])
  assert.equal(passVerdict.verdict, 'pass')

  const failOnAnchor = decideGateVerdict([
    {
      planId: 'p1',
      matchId: 'm1',
      turn: 17,
      kind: 'pain',
      independent: true,
      baselineSummary: 'old',
      proposedSummary: 'new',
      baselineHighRisks: 1,
      proposedHighRisks: 0,
      parseFailed: false,
      judgeWinner: 'proposed',
      judgeReason: 'better',
      passed: true,
    },
    {
      planId: 'p2',
      matchId: 'm1',
      turn: 19,
      kind: 'anchor',
      independent: true,
      baselineSummary: 'old',
      proposedSummary: 'worse',
      baselineHighRisks: 0,
      proposedHighRisks: 0,
      parseFailed: false,
      judgeWinner: 'baseline',
      judgeReason: 'regressed',
      passed: false,
    },
  ])
  assert.equal(failOnAnchor.verdict, 'fail')
  assert.equal(failOnAnchor.anchorRegressed, 1)
})

test('auto-gate candidate eligibility prevents inconclusive retry loops until new evaluations arrive', () => {
  const baseStats = { hits: 0, settled: 0, wins: 0, regressions: 0, avgDelta: 0, gateRuns: 0, gatePasses: 0 }
  const makeCandidate = (id: string, statsOverrides: Partial<LearnedLesson['stats']> = {}): LearnedLesson => ({
    id,
    ruleset: 'RULESET_EXPANSION_2',
    origin: 'auto_reflect',
    category: 'expansion',
    title: id,
    condition: {},
    advice: 'advice',
    antiPattern: 'anti',
    status: 'candidate',
    confidence: 0.5,
    stats: { ...baseStats, ...statsOverrides },
    sourcePlanIds: [],
  })

  const nowMs = Date.parse('2026-12-14T00:30:00.000Z')
  const watermarkA = '42:2026-12-14 00:00:00+00'
  const watermarkB = '43:2026-12-14 00:25:00.000Z'

  // Fresh candidate is always eligible
  const fresh = makeCandidate('fresh')
  assert.equal(isCandidateEligibleForAutoGate(fresh, watermarkA, nowMs), true)

  // Inconclusive with unchanged evaluation watermark stays skipped even long after cooldown
  const stuckNoNewEvals = makeCandidate('stuck', {
    gateRuns: 3,
    lastGateVerdict: 'inconclusive',
    lastGateEvalWatermark: watermarkA,
    lastGateAt: '2026-12-13T20:00:00.000Z',
  })
  assert.equal(isCandidateEligibleForAutoGate(stuckNoNewEvals, watermarkA, nowMs), false)

  // Inconclusive with new evaluations but still inside cooldown stays skipped
  const inCooldown = makeCandidate('cooldown', {
    gateRuns: 1,
    lastGateVerdict: 'inconclusive',
    lastGateEvalWatermark: watermarkA,
    lastGateAt: new Date(nowMs - INCONCLUSIVE_GATE_COOLDOWN_MS + 60_000).toISOString(),
  })
  assert.equal(isCandidateEligibleForAutoGate(inCooldown, watermarkB, nowMs), false)

  // Inconclusive with new evaluations and past cooldown becomes eligible again
  const readyRetry = makeCandidate('ready-retry', {
    gateRuns: 1,
    lastGateVerdict: 'inconclusive',
    lastGateEvalWatermark: watermarkA,
    lastGateAt: new Date(nowMs - INCONCLUSIVE_GATE_COOLDOWN_MS - 1_000).toISOString(),
  })
  assert.equal(isCandidateEligibleForAutoGate(readyRetry, watermarkB, nowMs), true)

  const stuckOnB = makeCandidate('stuck-on-b', {
    gateRuns: 3,
    lastGateVerdict: 'inconclusive',
    lastGateEvalWatermark: watermarkB,
    lastGateAt: '2026-12-13T20:00:00.000Z',
  })

  // Picking order prioritizes never-gated before oldest-gated and excludes ineligible items
  const picked = pickAutoGateCandidates(
    [stuckOnB, readyRetry, inCooldown, fresh],
    watermarkB,
    2,
    nowMs,
  )
  assert.deepEqual(
    picked.map((l) => l.id),
    ['fresh', 'ready-retry'],
  )
})

test('lifecycle compares actual scores without optimistic baseline fabrication', () => {
  const goodEval=evaluateTimeline([makeFrame('g1',makeWorld({turn:10})),makeFrame('g2',makeWorld({turn:11}))])[0]
  assert.equal(classifyApplicationOutcome(goodEval,'tactical',78).outcome,'improved')
})

test('turn advisor downgrades unsupported per-unit alert_unit and avoids repeating blocked actions', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const inspect = {
    session: 's1',
    turn: 13,
    active: true,
    blocker: 'ENDTURN_BLOCKING_UNITS',
    can_end: false,
    finished: false,
    research: 'TECH_MINING',
    civic: 'CIVIC_FOREIGN_TRADE',
    ready_unit: 131073,
    ready_unit_actions: ['skip_unit', 'explore', 'fortify_unit', 'alert_unit'],
    unit_actions: {
      '131073': ['skip_unit', 'explore', 'fortify_unit', 'alert_unit'],
      '262146': ['skip_unit', 'fortify_unit'],
    },
    units: {
      '131073': { x: 35, y: 10, moves: 2, damage: 0, activity: 1797587246, type: 'UNIT_WARRIOR' },
      '262146': { x: 37, y: 12, moves: 2, damage: 0, activity: 1797587246, type: 'UNIT_WARRIOR' },
    },
    cities: { '65536': { x: 37, y: 12, population: 2, production_hash: 123, turns_left: 5 } },
  }
  const units = [
    { id: 131073, name: '勇士 #131073', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 35, y: 10, mp: 2, hp: 100 },
    { id: 262146, name: '勇士 #262146', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 37, y: 12, mp: 2, hp: 100 },
  ]
  const mockModel = async () => ({
    content: JSON.stringify({
      thought_process: '两名勇士警戒',
      turn_summary: '两名勇士警戒',
      steps: [
        { kind: 'unit', unit_id: 131073, action_code: 'alert_unit', parameters: { unit_id: 131073 }, reason: '警戒' },
        { kind: 'unit', unit_id: 262146, action_code: 'alert_unit', parameters: { unit_id: 262146 }, reason: '警戒' },
        { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
      ],
    }),
    reasoning: '',
    elapsed_ms: 10,
  })

  const advice1 = await invokeLocalModelForTurn({
    inspect,
    units,
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_BUILDER' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '防守反击',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    completionFn: mockModel,
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
  })
  const step262146 = advice1.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 262146)
  assert.equal(step262146?.action_code, 'skip_unit')

  // When skip_unit was also blocked this turn, the omitted-unit fallback picks the next legal action (fortify_unit)
  const advice2 = await invokeLocalModelForTurn({
    inspect,
    units,
    blockedActions: [{ action_code: 'skip_unit', unit_id: 262146 }],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_BUILDER' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '防守反击',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    completionFn: mockModel,
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
  })
  const step262146Retry = advice2.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 262146)
  assert.equal(step262146Retry?.action_code, 'fortify_unit')
})

test('experiment grouping uses save identity and computes fair common-turn deltas across repeated runs', async () => {
  const { resolveExperimentAssignment, saveIdentityKey, computeCommonTurnDelta, computeSpawnFingerprint, goldenAgeGap, readEraScore } = await import(
    '../learning/experiments.js'
  )
  assert.equal(goldenAgeGap(0, 24, null), 24)
  assert.equal(goldenAgeGap(26, null, '26 / 24（已达黄金线）'), 0)
  assert.equal(goldenAgeGap(24, 24, null), 0)
  assert.equal(goldenAgeGap(7, null, '时代分 7 · 使者可用 2'), null)
  assert.equal(goldenAgeGap(null, 24, null), null)
  assert.equal(readEraScore(0, '时代分 4'), 0)
  assert.equal(readEraScore(null, '时代分 7 · 使者可用 2'), 7)
  assert.equal(readEraScore(null, '26 / 24（已达黄金线）'), 26)
  assert.equal(readEraScore(null, 'T10 · 可用使者 0'), null)
  const w1 = makeWorld({
    turn: 1,
    units: {
      '1': { id: 1, type: 'UNIT_SETTLER', x: 37, y: 12 },
      '2': { id: 2, type: 'UNIT_WARRIOR', x: 36, y: 11 },
    },
    cities: {},
  })
  const w2SameSave = makeWorld({
    turn: 1,
    units: {
      '99': { id: 99, type: 'UNIT_WARRIOR', x: 36, y: 11 },
      '88': { id: 88, type: 'UNIT_SETTLER', x: 37, y: 12 },
    },
    cities: {},
  })
  assert.equal(computeSpawnFingerprint(w1), computeSpawnFingerprint(w2SameSave))
  assert.equal(computeSpawnFingerprint(makeWorld({ turn: 15 })), '')
  const assignments = new Map<string, number>()
  const client = {
    async query(sql: string, [group]: [string]) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
      return { rows: [{ next_run: (assignments.get(group) ?? 0) + 1 }] }
    },
  } as unknown as import('pg').PoolClient
  const firstSave = saveIdentityKey('abc-123-456-789', 0)
  const reloadedSave = saveIdentityKey('abc-123-456-789', 0)
  const restartedSave = saveIdentityKey('abc-123-456-aaa', 0)
  const first = await resolveExperimentAssignment(client, { saveIdentity: firstSave })
  assignments.set(first.experimentGroup, first.runIndex)

  assert.notEqual(first.experimentGroup, '')
  assert.deepEqual(await resolveExperimentAssignment(client, { saveIdentity: reloadedSave }), {
    experimentGroup: first.experimentGroup, runIndex: 2,
  })
  const restarted = await resolveExperimentAssignment(client, { saveIdentity: restartedSave })
  assert.notEqual(restarted.experimentGroup, first.experimentGroup)
  assert.equal(restarted.runIndex, 1)
  assert.deepEqual(await resolveExperimentAssignment(client, { saveIdentity: saveIdentityKey(undefined, 0) }), {
    experimentGroup: '', runIndex: 1,
  })
  assert.deepEqual(await resolveExperimentAssignment(client, { saveIdentity: restartedSave, explicitGroup: first.experimentGroup }), {
    experimentGroup: first.experimentGroup, runIndex: 2,
  })

  const runs = [
    {
      matchId: 'm1',
      title: 'R1',
      runIndex: 1,
      status: 'completed',
      startedAt: '',
      currentTurn: 20,
      victoryGoal: '征服胜利',
      actionMode: 'auto',
      spawnFingerprint: 'fp',
      sameSpawnAsBaseline: true,
      evaluatedTurns: 3,
      avgOverallScore: 70,
      avgExecutionScore: 80,
      avgTacticalScore: 60,
      avgEconomyScore: 70,
      severeIncidents: 2,
      blockedActions: 3,
      blockedTurns: [5, 10, 20],
      lessonsApplied: 0,
      milestones: {},
      series: [
        { turn: 5, overallScore: 80, executionScore: 80, tacticalScore: 80, economyScore: 80, tempoScore: null, severe: false, cities: 1, population: 2, units: 2, science: 3, culture: 2, production: 6, gold: 40, eraScore: 0, military: 1, faithPerTurn: null, powerScore: 50, goldenAgeGap: 24, horizonSettled: 1, goldPerTurn: 1 },
        { turn: 10, overallScore: 60, executionScore: 70, tacticalScore: 40, economyScore: 70, tempoScore: null, severe: true, cities: 1, population: 3, units: 2, science: 4, culture: 3, production: 8, gold: 55, eraScore: 4, military: 1, faithPerTurn: null, powerScore: 50, goldenAgeGap: 20, horizonSettled: 1, goldPerTurn: 2 },
        { turn: 20, overallScore: 70, executionScore: 80, tacticalScore: 60, economyScore: 70, tempoScore: null, severe: true, cities: 2, population: 5, units: 3, science: 7, culture: 5, production: 14, gold: 90, eraScore: 12, military: 1, faithPerTurn: null, powerScore: 50, goldenAgeGap: 12, horizonSettled: 1, goldPerTurn: 9 },
      ],
    },
    {
      matchId: 'm2',
      title: 'R2',
      runIndex: 2,
      status: 'ongoing',
      startedAt: '',
      currentTurn: 10,
      victoryGoal: '征服胜利',
      actionMode: 'auto',
      spawnFingerprint: 'fp',
      sameSpawnAsBaseline: true,
      evaluatedTurns: 2,
      avgOverallScore: 90,
      avgExecutionScore: 95,
      avgTacticalScore: 90,
      avgEconomyScore: 85,
      severeIncidents: 0,
      blockedActions: 0,
      blockedTurns: [],
      lessonsApplied: 2,
      milestones: {},
      series: [
        { turn: 5, overallScore: 90, executionScore: 95, tacticalScore: 90, economyScore: 85, tempoScore: null, severe: false, cities: 1, population: 2, units: 2, science: 3.5, culture: 2.5, production: 7, gold: 45, eraScore: 0, military: 1, faithPerTurn: null, powerScore: 50, goldenAgeGap: 24, horizonSettled: 1, goldPerTurn: 2 },
        { turn: 10, overallScore: 90, executionScore: 95, tacticalScore: 90, economyScore: 85, tempoScore: null, severe: false, cities: 2, population: 4, units: 3, science: 6, culture: 4.5, production: 12, gold: 70, eraScore: 7, military: 1, faithPerTurn: null, powerScore: 50, goldenAgeGap: 19, horizonSettled: 1, goldPerTurn: -1.5 },
      ],
    },
  ]
  const delta = computeCommonTurnDelta(runs)
  assert.ok(delta)
  assert.equal(delta.commonTurn, 10)
  assert.equal(delta.overallScoreDelta, 20)
  assert.equal(delta.severeIncidentsDelta, -1)
  assert.equal(delta.citiesDelta, 1)
  assert.equal(delta.scienceDelta, 2)
  assert.equal(delta.eraScoreDelta, 3)
  assert.equal(delta.goldPerTurnDelta, -3.5)
  assert.equal(delta.goldenAgeGapDelta, -1)
  assert.equal(delta.blockedActionsDelta, -2)
  const { nationalPower, powerProfile } = await import('../learning/nationalPower.js')
  const balanced = powerProfile(['科技胜利', '文化胜利'])
  const science = powerProfile(['科技胜利'])
  const point = runs[0].series[1]
  assert.equal(nationalPower(point, point, balanced), 50)
  const stronger = { ...point, science: point.science * 3 }
  assert.equal(nationalPower(stronger, point, balanced), 54.7)
  assert.equal(nationalPower(stronger, point, science), 57.1)
  assert.equal(nationalPower({ ...point, turn: 11 }, point, science), null)
  assert.equal(nationalPower({ ...point, goldPerTurn: -2 }, point, balanced), 47.5)
  assert.equal(nationalPower({ ...point, science: null, culture: null, military: null }, point, balanced), null)
  assert.equal(nationalPower({ ...point, goldenAgeGap: 0 }, point, balanced), 51.6)
  runs[1].series[1].powerScore = 57.5
  assert.equal(computeCommonTurnDelta(runs)?.powerScoreDelta, 7.5)
  assert.equal(delta.comparedTurns, 2)
  runs[0].series[0].horizonSettled = 15
  assert.equal(computeCommonTurnDelta(runs)?.overallScoreDelta, 30)
  runs[0].series.splice(1, 1)
  const sparse = computeCommonTurnDelta(runs)
  assert.equal(sparse?.overallScoreDelta, null)
  assert.equal(sparse?.comparedTurns, 0)
  assert.equal(sparse?.commonTurn, 5)
  assert.equal(sparse?.goldenAgeGapDelta, 0)
})

test('experiment assignment links legacy saves by spawn fingerprint, preserves renamed groups, and isolates distinct v5 saves', async () => {
  const { resolveExperimentAssignment, saveIdentityKey } = await import('../learning/experiments.js')

  type MockMatch = {
    id: string
    started_at: number
    experiment_group: string
    run_index: number
    save_identity: string
    spawn_fingerprint: string
    civilization: string
    leader: string
    ruleset: string
    difficulty: string
    game_speed: string
    map_type: string
  }

  const rows: MockMatch[] = [
    {
      id: 'm-legacy-r1',
      started_at: 1000,
      experiment_group: '',
      run_index: 1,
      save_identity: '',
      spawn_fingerprint: 'U:UNIT_SETTLER@43,15|U:UNIT_WARRIOR@42,15',
      civilization: '中国',
      leader: '秦始皇（天命者）',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '王子',
      game_speed: '标准',
      map_type: '千湖（决斗）',
    },
    {
      id: 'm-v5-renamed',
      started_at: 2000,
      experiment_group: '自定义科技实验组',
      run_index: 1,
      save_identity: saveIdentityKey('1111-2222-3333-4444', 0),
      spawn_fingerprint: 'U:UNIT_SETTLER@10,10|U:UNIT_WARRIOR@11,10',
      civilization: '中国',
      leader: '秦始皇（天命者）',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '王子',
      game_speed: '标准',
      map_type: '千湖（决斗）',
    },
  ]

  const mockClient = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
      if (sql.includes('WHERE save_identity = $1 AND experiment_group <>')) {
        const [saveId] = params as [string]
        const hit = rows
          .filter((r) => r.save_identity === saveId && r.experiment_group !== '')
          .sort((a, b) => a.started_at - b.started_at)[0]
        return { rows: hit ? [{ experiment_group: hit.experiment_group }] : [] }
      }
      if (sql.includes('SELECT id, experiment_group FROM matches')) {
        const [fp, civ, leader, ruleset, diff, speed, map, incomingSave] = params as string[]
        const hits = rows
          .filter(
            (r) =>
              r.spawn_fingerprint === fp &&
              r.civilization === civ &&
              r.leader === leader &&
              r.ruleset === ruleset &&
              r.difficulty === diff &&
              r.game_speed === speed &&
              r.map_type === map &&
              (r.save_identity === '' || incomingSave === ''),
          )
          .sort((a, b) => Number(b.experiment_group !== '') - Number(a.experiment_group !== '') || a.started_at - b.started_at)
        return { rows: hits.slice(0, 1).map((r) => ({ id: r.id, experiment_group: r.experiment_group })) }
      }
      if (sql.includes('SET experiment_group = $1') && sql.includes("WHERE experiment_group = ''")) {
        const [group, fp, civ, leader, ruleset, diff, speed, map, incomingSave] = params as string[]
        for (const r of rows) {
          if (
            r.experiment_group === '' &&
            r.spawn_fingerprint === fp &&
            r.civilization === civ &&
            r.leader === leader &&
            r.ruleset === ruleset &&
            r.difficulty === diff &&
            r.game_speed === speed &&
            r.map_type === map &&
            (r.save_identity === '' || incomingSave === '')
          ) {
            r.experiment_group = group
          }
        }
        return { rows: [] }
      }
      if (sql.includes('WITH ranked AS')) {
        const [group] = params as [string]
        const inGroup = rows.filter((r) => r.experiment_group === group).sort((a, b) => a.started_at - b.started_at)
        inGroup.forEach((r, idx) => {
          r.run_index = idx + 1
        })
        return { rows: [] }
      }
      if (sql.includes('COALESCE(MAX(run_index), 0)')) {
        const [group] = params as [string]
        const max = rows.filter((r) => r.experiment_group === group).reduce((m, r) => Math.max(m, r.run_index), 0)
        return { rows: [{ next_run: max + 1 }] }
      }
      throw new Error(`Unexpected SQL in test mock: ${sql}`)
    },
  } as unknown as import('pg').PoolClient

  const baseSetup = {
    civilization: '中国',
    leader: '秦始皇（天命者）',
    ruleset: 'RULESET_EXPANSION_2',
    difficulty: '王子',
    gameSpeed: '标准',
    mapType: '千湖（决斗）',
  }

  // Reloading a pre-v5 save automatically backfills the earlier run as R1 and assigns R2 to the reload.
  const reload2Save = saveIdentityKey('aaaa-bbbb-cccc-0002', 0)
  const run2 = await resolveExperimentAssignment(mockClient, {
    ...baseSetup,
    saveIdentity: reload2Save,
    spawnFingerprint: 'U:UNIT_SETTLER@43,15|U:UNIT_WARRIOR@42,15',
  })
  assert.equal(run2.experimentGroup, `存档 · ${reload2Save.slice(0, 24)}`)
  assert.equal(run2.runIndex, 2)
  assert.equal(rows[0].experiment_group, run2.experimentGroup)
  assert.equal(rows[0].run_index, 1)
  rows.push({
    id: 'm-legacy-r2',
    started_at: 3000,
    experiment_group: run2.experimentGroup,
    run_index: run2.runIndex,
    save_identity: reload2Save,
    spawn_fingerprint: 'U:UNIT_SETTLER@43,15|U:UNIT_WARRIOR@42,15',
    civilization: baseSetup.civilization,
    leader: baseSetup.leader,
    ruleset: baseSetup.ruleset,
    difficulty: baseSetup.difficulty,
    game_speed: baseSetup.gameSpeed,
    map_type: baseSetup.mapType,
  })

  // Reloading the same pre-v5 save a 3rd time (generating another fresh save_identity) joins as R3.
  const reload3Save = saveIdentityKey('aaaa-bbbb-cccc-0003', 0)
  const run3 = await resolveExperimentAssignment(mockClient, {
    ...baseSetup,
    saveIdentity: reload3Save,
    spawnFingerprint: 'U:UNIT_SETTLER@43,15|U:UNIT_WARRIOR@42,15',
  })
  assert.equal(run3.experimentGroup, run2.experimentGroup)
  assert.equal(run3.runIndex, 3)

  // Reloading a v5 save whose group was manually renamed reuses the renamed group.
  const renamedReload = await resolveExperimentAssignment(mockClient, {
    ...baseSetup,
    saveIdentity: saveIdentityKey('1111-2222-3333-4444', 0),
    spawnFingerprint: 'U:UNIT_SETTLER@10,10|U:UNIT_WARRIOR@11,10',
  })
  assert.equal(renamedReload.experimentGroup, '自定义科技实验组')
  assert.equal(renamedReload.runIndex, 2)

  // A brand-new v5 game with a different save_identity stays isolated even on identical spawn coords.
  const distinctV5 = saveIdentityKey('9999-8888-7777-6666', 0)
  const isolated = await resolveExperimentAssignment(mockClient, {
    ...baseSetup,
    saveIdentity: distinctV5,
    spawnFingerprint: 'U:UNIT_SETTLER@10,10|U:UNIT_WARRIOR@11,10',
  })
  assert.equal(isolated.experimentGroup, `存档 · ${distinctV5.slice(0, 24)}`)
  assert.equal(isolated.runIndex, 1)
})

test('exposed builder retreats into adjacent city instead of stalling on skip_unit', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 24,
    units: {
      '327683': { id: 327683, type: 'UNIT_BUILDER', x: 36, y: 12, moves: 2, damage: 0 },
      '393220': { id: 393220, type: 'UNIT_WARRIOR', x: 37, y: 12, moves: 2, damage: 0 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 3, production_hash: 1, turns_left: 4 },
    },
    visible_hostiles: [
      { type: 'UNIT_WARRIOR', x: 38, y: 13, distance_to_own_city: 2, owner: 63 },
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
    builder_tasks: [
      { unit_id: 327683, charges: 2, can_build_here: [], nearby_targets: [{ x: 35, y: 13 }] },
    ],
  })
  const m = memory(w, [], '征服胜利')
  assert.ok(m.atRisk.includes(327683))

  let sentPayload: Record<string, unknown> = {}
  const advice = await invokeLocalModelForTurn({
    inspect: {
      session: '8:423802',
      turn: 24,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_MINING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '327683': ['skip_unit', 'sleep_unit'], '393220': ['skip_unit', 'fortify_unit'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 3, production_hash: 1, turns_left: 4 } },
      visible_hostiles: w.visibleHostiles,
      builder_tasks: w.builderTasks,
    },
    units: [
      { id: 327683, name: '第 4 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 36, y: 12, mp: 2, hp: 100 },
      { id: 393220, name: '第 5 勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 37, y: 12, mp: 2, hp: 100 },
    ],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_WARRIOR' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async (args) => {
      sentPayload = JSON.parse(args.messages[1].content)
      // Simulate model confusingly outputting skip_unit for exposed builder
      return {
        reasoning: '',
        elapsed_ms: 10,
        content: JSON.stringify({
          thought_process: '建造者待命',
          turn_summary: '建造者待命',
          steps: [
            { kind: 'unit', unit_id: 327683, action_code: 'skip_unit', parameters: { unit_id: 327683 }, reason: '待命' },
            { kind: 'unit', unit_id: 393220, action_code: 'fortify_unit', parameters: { unit_id: 393220 }, reason: '驻防' },
            { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
          ],
        }),
      }
    },
  })

  // Confirm prompt uses clear available_inplace_actions and objective exposed_to_hostiles (no code-chosen retreat hint)
  const actionable = sentPayload.actionable_units as Array<Record<string, unknown>>
  assert.ok(Array.isArray(actionable[0].available_inplace_actions))
  assert.equal('available_actions' in actionable[0], false)
  assert.equal(actionable[0].exposed_to_hostiles, true)
  const hints = (sentPayload.decision_hints || {}) as Record<string, unknown>
  assert.equal(hints.exposed_builders_retreat_cities, undefined)

  // Explicit skip_unit is respected without silent code override, and risk check still flags the exposure
  const builderStep = advice.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(builderStep?.action_code, 'skip_unit')
  assert.ok(risks(w, advice.unit_final_actions, m).some((r) => r.high))
})

test('user feedback distiller separates one-off moves from global cross-match lessons', async () => {
  const { distillUserFeedback, looksLikeCorrectiveFeedback, parseUserFeedbackResponse } = await import(
    '../learning/reflector.js'
  )

  assert.equal(looksLikeCorrectiveFeedback('现在研究到哪了？'), false)
  assert.equal(looksLikeCorrectiveFeedback('以后附近有野蛮人别造粮仓，优先造投石兵'), true)
  assert.equal(looksLikeCorrectiveFeedback('这里不对，建造者应该先撤回城里'), true)

  const oneOff = parseUserFeedbackResponse(
    JSON.stringify({
      scope: 'one_off',
      summary: '仅指定单个单位微操移动',
      proposals: [
        {
          category: 'tactical',
          title: '不应入库',
          condition: { min_turn: 1 },
          advice: '忽略',
          anti_pattern: '',
        },
      ],
    }),
  )
  assert.equal(oneOff.scope, 'one_off')
  assert.equal(oneOff.proposals.length, 0)

  const distilled = await distillUserFeedback({
    matchId: 'match-test',
    ruleset: 'RULESET_EXPANSION_2',
    turn: 18,
    planId: 'plan-1',
    userFeedback: '旁边有野蛮人的时候别造粮仓，优先造投石兵防卫',
    world: makeWorld({ turn: 18, visible_hostiles: [{ type: 'UNIT_WARRIOR', x: 11, y: 11, distance_to_own_city: 2 }] }),
    beforePlan: { summary: '造粮仓', steps: [{ action_code: 'set_production', parameters: { city_id: 1, item: 'BUILDING_GRANARY' } }] },
    afterPlan: { summary: '造投石兵', steps: [{ action_code: 'set_production', parameters: { city_id: 1, item: 'UNIT_SLINGER' } }] },
    existingLessons: [],
    persist: false,
    completionFn: async () => ({
      content: JSON.stringify({
        scope: 'global_lesson',
        summary: '已归纳玩家意见：近城受威胁时生产优先造远程防卫单位而非发展建筑',
        proposals: [
          {
            merge_into_id: null,
            category: 'production',
            title: '近城遇蛮优先生产远程单位',
            condition: { recently_threatened: true, needs_production: true },
            advice: '近城存在野蛮人或敌军威胁且城市需要选产时，优先生产投石兵或弓箭手等远程防御单位，暂缓粮仓等发展建筑。',
            anti_pattern: '近城威胁解除且守军充足时恢复常规发展建设。',
          },
        ],
      }),
      reasoning: '',
      elapsed_ms: 15,
      provider: 'local',
    }),
  })
  assert.equal(distilled.scope, 'global_lesson')
  assert.equal(distilled.proposals.length, 1)
  assert.equal(distilled.proposals[0].category, 'production')
  assert.deepEqual(distilled.proposals[0].condition, { recently_threatened: true, needs_production: true })
})

test('player feedback keeps more than two independent lessons with the same trigger', async () => {
  const { parseUserFeedbackResponse } = await import('../learning/reflector.js')
  const titles = ['投石兵升级弓箭手', '尽早清理蛮族营寨', '提前规划时代分']
  const result = parseUserFeedbackResponse(JSON.stringify({
    scope: 'global_lesson',
    proposals: titles.map((title) => ({
      category: 'tactical',
      title,
      condition: { max_turn: 35 },
      advice: title,
    })),
  }))

  assert.deepEqual(result.proposals.map((proposal) => proposal.title), titles)
})

test('leader and civilization condition scoping isolates Qin Shi Huang tactics from other leaders', () => {
  const qinWorld = makeWorld({ turn: 20 })
  qinWorld.matchMeta = {
    ruleset: 'RULESET_EXPANSION_2',
    civilization_type: 'CIVILIZATION_CHINA',
    civilization_name: '中国',
    leader_type: 'LEADER_QIN',
    leader_name: '秦始皇（天命者）',
    difficulty_type: null,
    difficulty_name: null,
    game_speed_type: null,
    game_speed_name: null,
    map_script: null,
    map_name: null,
    map_size_type: null,
    map_size_name: null,
    game_modes: [],
  }
  const romeWorld = {
    ...qinWorld,
    matchMeta: {
      ...qinWorld.matchMeta,
      civilization_type: 'CIVILIZATION_ROME',
      civilization_name: '罗马',
      leader_type: 'LEADER_TRAJAN',
      leader_name: '图拉真',
    },
  }
  const m = memory(qinWorld, [], '科技胜利')
  const cond = sanitizeCondition({ leaders: ['秦始皇'], civilizations: ['中国'], min_turn: 1 })
  assert.deepEqual(cond, { leaders: ['秦始皇'], civilizations: ['中国'], min_turn: 1 })
  assert.equal(matchLessonCondition(cond, qinWorld, m, '科技胜利').matched, true)
  assert.equal(matchLessonCondition(cond, romeWorld, m, '科技胜利').matched, false)
  // Universal rule (min_turn: 1 only) matches both leaders
  assert.equal(matchLessonCondition({ min_turn: 1 }, qinWorld, m, '科技胜利').matched, true)
  assert.equal(matchLessonCondition({ min_turn: 1 }, romeWorld, m, '科技胜利').matched, true)
})

test('builder safe in city stays on skip_unit when all nearby_targets are exposed (T25 deadlock regression)', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 25,
    units: {
      '327683': { id: 327683, type: 'UNIT_BUILDER', x: 37, y: 12, moves: 2, damage: 0 },
      '196608': { id: 196608, type: 'UNIT_SCOUT', x: 31, y: 10, moves: 3, damage: 0 },
      '393220': { id: 393220, type: 'UNIT_WARRIOR', x: 37, y: 12, moves: 0, damage: 0 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 3, production_hash: 1, turns_left: 4 },
    },
    visible_hostiles: [
      { type: 'UNIT_WARRIOR', x: 38, y: 13, distance_to_own_city: 2, owner: 63 },
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
    builder_tasks: [
      {
        unit_id: 327683,
        charges: 2,
        can_build_here: [],
        nearby_targets: [{ x: 35, y: 13, improvement: 'IMPROVEMENT_MINE', resource_name: '琥珀', distance: 2 } as never],
      },
    ],
  })
  const m = memory(w, [], '征服胜利')
  assert.deepEqual(m.atRisk, [])

  let sentPayload: Record<string, unknown> = {}
  const baseInput = {
    world: w,
    inspect: {
      session: '8:423802',
      turn: 25,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_BRONZE_WORKING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '327683': ['skip_unit', 'sleep_unit'], '196608': ['skip_unit', 'explore'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 3, production_hash: 1, turns_left: 4 } },
      visible_hostiles: w.visibleHostiles,
      builder_tasks: w.builderTasks,
    },
    units: [
      { id: 327683, name: '第 4 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 37, y: 12, mp: 2, hp: 100 },
      { id: 196608, name: '第 2 侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', x: 31, y: 10, mp: 3, hp: 100 },
    ],
    cities: [{ id: 65536, name: '西安', production_item: 'BUILDING_MONUMENT' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
  }

  // Case A: model explicitly outputs skip_unit for builder in city
  const adviceExplicit = await invokeLocalModelForTurn({
    ...baseInput,
    completionFn: async (args) => {
      sentPayload = JSON.parse(args.messages[1].content)
      return {
        reasoning: '',
        elapsed_ms: 10,
        content: JSON.stringify({
          thought_process: '建造者城内待命',
          turn_summary: '建造者城内待命',
          steps: [
            { kind: 'unit', unit_id: 196608, action_code: 'explore', parameters: { unit_id: 196608 }, reason: '开图' },
            { kind: 'unit', unit_id: 327683, action_code: 'skip_unit', parameters: { unit_id: 327683 }, reason: '城内待命避险' },
            { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
          ],
        }),
      }
    },
  })
  const hints = (sentPayload.decision_hints || {}) as Record<string, unknown>
  assert.equal(hints.idle_builders_with_tasks, undefined)

  const builderStepA = adviceExplicit.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(builderStepA?.action_code, 'skip_unit')
  assert.equal(risks(w, adviceExplicit.unit_final_actions, m).filter((r) => r.high).length, 0)

  // Case B: model omits builder -> fallback must also keep builder safely on skip_unit instead of sending to (35,13)
  const adviceOmitted = await invokeLocalModelForTurn({
    ...baseInput,
    completionFn: async () => ({
      reasoning: '',
      elapsed_ms: 10,
      content: JSON.stringify({
        thought_process: '侦察兵开图',
        turn_summary: '侦察兵开图',
        steps: [
          { kind: 'unit', unit_id: 196608, action_code: 'explore', parameters: { unit_id: 196608 }, reason: '开图' },
          { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
        ],
      }),
    }),
  })
  const builderStepB = adviceOmitted.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(builderStepB?.action_code, 'skip_unit')
  assert.equal(risks(w, adviceOmitted.unit_final_actions, m).filter((r) => r.high).length, 0)
})

test('omitted builder stays on neutral skip_unit instead of code-chosen move_unit', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 25,
    units: {
      '327683': { id: 327683, type: 'UNIT_BUILDER', x: 37, y: 12, moves: 2, damage: 0 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 3, production_hash: 1, turns_left: 4 },
    },
    visible_hostiles: [
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
    builder_tasks: [
      {
        unit_id: 327683,
        charges: 2,
        can_build_here: [],
        nearby_targets: [
          { x: 35, y: 13, improvement: 'IMPROVEMENT_MINE', resource_name: '琥珀', distance: 2 } as never,
          { x: 37, y: 10, improvement: 'IMPROVEMENT_FARM', resource_name: '', distance: 2 } as never,
        ],
      },
    ],
  })
  const m = memory(w, [], '征服胜利')
  const advice = await invokeLocalModelForTurn({
    world: w,
    inspect: {
      session: '8:423802',
      turn: 25,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_MINING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '327683': ['skip_unit'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 3, production_hash: 1, turns_left: 4 } },
      visible_hostiles: w.visibleHostiles,
      builder_tasks: w.builderTasks,
    },
    units: [{ id: 327683, name: '第 4 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 37, y: 12, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_WARRIOR' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async () => ({
      reasoning: '',
      elapsed_ms: 10,
      content: JSON.stringify({ thought_process: '结束', turn_summary: '结束', steps: [{ action_code: 'end_turn', parameters: {} }] }),
    }),
  })
  const step = advice.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(step?.action_code, 'skip_unit')
  assert.equal(risks(w, advice.unit_final_actions, m).filter((r) => r.high).length, 0)
})

test('departing escort triggers automatic builder retreat to safe city even when initial atRisk is empty', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 24,
    units: {
      '327683': { id: 327683, type: 'UNIT_BUILDER', x: 36, y: 12, moves: 2, damage: 0 },
      '393220': { id: 393220, type: 'UNIT_WARRIOR', x: 36, y: 12, moves: 2, damage: 0 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 3, production_hash: 1, turns_left: 4 },
    },
    visible_hostiles: [
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
    builder_tasks: [
      { unit_id: 327683, charges: 2, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [] },
    ],
  })
  const m = memory(w, [], '征服胜利')
  assert.deepEqual(m.atRisk, [])

  const advice = await invokeLocalModelForTurn({
    world: w,
    inspect: {
      session: '8:423802',
      turn: 24,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_MINING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '327683': ['skip_unit'], '393220': ['skip_unit', 'fortify_unit'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 3, production_hash: 1, turns_left: 4 } },
      visible_hostiles: w.visibleHostiles,
      builder_tasks: w.builderTasks,
    },
    units: [
      { id: 327683, name: '第 4 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 36, y: 12, mp: 2, hp: 100 },
      { id: 393220, name: '第 5 勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 36, y: 12, mp: 2, hp: 100 },
    ],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_WARRIOR' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async () => ({
      reasoning: '',
      elapsed_ms: 10,
      content: JSON.stringify({
        thought_process: '勇士前出，建造者原地待命',
        turn_summary: '勇士前出，建造者待命',
        steps: [
          { kind: 'unit', unit_id: 327683, action_code: 'skip_unit', parameters: { unit_id: 327683 }, reason: '待命' },
          { kind: 'unit', unit_id: 393220, action_code: 'move_unit', parameters: { unit_id: 393220, x: 37, y: 13 }, reason: '拦截敌军' },
          { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
        ],
      }),
    }),
  })
  const builderStep = advice.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(builderStep?.action_code, 'skip_unit')
  assert.ok(risks(w, advice.unit_final_actions, m).some((r) => r.high))
})

test('sole defender fallback never emits explore when recentlyThreatened and fortify_unit is unavailable', async () => {
  const { invokeLocalModelForTurn } = await import('../agent/turnAdvisor.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 20,
    units: {
      '131073': { id: 131073, type: 'UNIT_WARRIOR', x: 37, y: 12, moves: 2, damage: 20 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 2, production_hash: 1, turns_left: 3 },
    },
    visible_hostiles: [
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
  })
  const m = memory(w, [], '征服胜利')
  assert.equal(m.recentlyThreatened, true)

  const advice = await invokeLocalModelForTurn({
    world: w,
    inspect: {
      session: '8:423802',
      turn: 20,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_MINING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '131073': ['skip_unit', 'explore'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 2, production_hash: 1, turns_left: 3 } },
      visible_hostiles: w.visibleHostiles,
    },
    units: [{ id: 131073, name: '第 1 勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 37, y: 12, mp: 2, hp: 80 }],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_SLINGER' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async () => ({
      reasoning: '',
      elapsed_ms: 10,
      content: JSON.stringify({ thought_process: '结束', turn_summary: '结束', steps: [{ action_code: 'end_turn', parameters: {} }] }),
    }),
  })
  const warriorStep = advice.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 131073)
  assert.equal(warriorStep?.action_code, 'skip_unit')
  assert.equal(risks(w, advice.unit_final_actions, m).filter((r) => r.high).length, 0)
})

test('reviewedPlan includes offending step in riskFeedback and converges cleanly on retry', async () => {
  const { reviewedPlan } = await import('../learning/planning.js')
  const { risks } = await import('../learning/policy.js')
  const w = makeWorld({
    turn: 25,
    units: {
      '327683': { id: 327683, type: 'UNIT_BUILDER', x: 37, y: 12, moves: 2, damage: 0 },
    },
    cities: {
      '65536': { id: 65536, name: '西安', x: 37, y: 12, population: 3, production_hash: 1, turns_left: 4 },
    },
    visible_hostiles: [
      { type: 'UNIT_SLINGER', x: 37, y: 14, distance_to_own_city: 2, owner: 63 },
    ],
    builder_tasks: [
      {
        unit_id: 327683,
        charges: 2,
        can_build_here: [],
        nearby_targets: [{ x: 35, y: 13, improvement: 'IMPROVEMENT_MINE', resource_name: '琥珀', distance: 2 } as never],
      },
    ],
  })
  const m = memory(w, [], '征服胜利')

  let attempt = 0
  let retryFeedback: string[] = []
  const result = await reviewedPlan(w, {
    inspect: {
      session: '8:423802',
      turn: 25,
      active: true,
      blocker: '',
      can_end: true,
      finished: false,
      research: 'TECH_MINING',
      civic: 'CIVIC_CRAFTSMANSHIP',
      unit_actions: { '327683': ['skip_unit'] },
      units: w.units,
      cities: { '65536': { x: 37, y: 12, name: '西安', population: 3, production_hash: 1, turns_left: 4 } },
      visible_hostiles: w.visibleHostiles,
      builder_tasks: w.builderTasks,
    },
    units: [{ id: 327683, name: '第 4 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 37, y: 12, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: 'UNIT_WARRIOR' }],
    config: {
      victory_goal: '征服胜利',
      intent_style: '稳健开局',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'auto',
    },
    strategies: [],
    learning: { memory: m, lessons: [] },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] } as never),
    completionFn: async (args) => {
      attempt++
      const payload = JSON.parse(args.messages[1].content) as { risk_feedback?: string[] }
      if (attempt === 1) {
        return {
          reasoning: '',
          elapsed_ms: 10,
          content: JSON.stringify({
            thought_process: '尝试外出挖矿',
            turn_summary: '外出挖矿',
            steps: [
              { kind: 'unit', unit_id: 327683, action_code: 'move_unit', parameters: { unit_id: 327683, x: 35, y: 13 }, reason: '挖琥珀' },
              { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
            ],
          }),
        }
      }
      retryFeedback = payload.risk_feedback || []
      return {
        reasoning: '',
        elapsed_ms: 10,
        content: JSON.stringify({
          thought_process: '收到风控反馈，改回城内待命',
          turn_summary: '建造者城内待命',
          steps: [
            { kind: 'unit', unit_id: 327683, action_code: 'skip_unit', parameters: { unit_id: 327683 }, reason: '城内待命避险' },
            { kind: 'end_turn', unit_id: 0, action_code: 'end_turn', parameters: {}, reason: '结束' },
          ],
        }),
      }
    },
  })

  assert.equal(attempt, 1)
  assert.ok(result.feedback.some((f) => f.includes('327683') && f.includes('move_unit') && f.includes('(35, 13)')))
  const builderStep = result.advice.unit_final_actions.find((s) => Number(s.parameters.unit_id) === 327683)
  assert.equal(builderStep?.action_code, 'move_unit')
  assert.equal(retryFeedback.length, 0)
})

test('lesson stage classification and provenance merge combine plan links and chat reflection links cleanly', async () => {
  const { getLessonStage, mergeLessonSources, parseTurnNumbers } = await import('../learning/lessonsStore.js')

  assert.equal(getLessonStage('active'), 'active_global')
  assert.equal(getLessonStage('locked_active'), 'active_global')
  assert.equal(getLessonStage('trial'), 'verifying')
  assert.equal(getLessonStage('gating'), 'verifying')
  assert.equal(getLessonStage('candidate'), 'verifying')
  assert.equal(getLessonStage('retired'), 'inactive')
  assert.equal(getLessonStage('locked_disabled'), 'inactive')
  assert.deepEqual(parseTurnNumbers('T18-T22 / T18'), [18, 22])

  const baseStats = { hits: 2, settled: 1, wins: 1, regressions: 0, avgDelta: 4, gateRuns: 1, gatePasses: 1 }
  const lessons: LearnedLesson[] = [
    {
      id: 'auto:abc',
      ruleset: 'RULESET_EXPANSION_2',
      origin: 'auto_reflect',
      category: 'tactical',
      title: '自动复盘经验',
      condition: { has_threats: true },
      advice: '防守',
      antiPattern: '',
      status: 'trial',
      confidence: 0.6,
      stats: baseStats,
      sourcePlanIds: ['plan-1', 'plan-2'],
    },
    {
      id: 'user:xyz',
      ruleset: 'ALL',
      origin: 'user_feedback',
      category: 'economy',
      title: '聊天纠偏经验',
      condition: { min_turn: 1 },
      advice: '尽早规划科技',
      antiPattern: '',
      status: 'active',
      confidence: 0.9,
      stats: baseStats,
      sourcePlanIds: [],
    },
  ]

  const enriched = mergeLessonSources(
    lessons,
    [
      { planId: 'plan-1', matchId: 'm1', matchTitle: '秦始皇第1轮', experimentGroup: '决斗实验', runIndex: 1, turn: 15 },
      { planId: 'plan-2', matchId: 'm1', matchTitle: '秦始皇第1轮', experimentGroup: '决斗实验', runIndex: 1, turn: 20 },
    ],
    [
      { lessonIds: ['auto:abc'], matchId: 'm2', matchTitle: '秦始皇第2轮', experimentGroup: '决斗实验', runIndex: 2, turnRange: 'T25' },
      { lessonIds: ['user:xyz'], matchId: 'm3', matchTitle: '科技局', experimentGroup: '科技胜利', runIndex: 1, turnRange: 'T8' },
    ],
  )

  assert.equal(enriched[0].stage, 'verifying')
  assert.deepEqual(enriched[0].sources, [
    { matchId: 'm1', matchTitle: '秦始皇第1轮', experimentGroup: '决斗实验', runIndex: 1, turns: [15, 20] },
    { matchId: 'm2', matchTitle: '秦始皇第2轮', experimentGroup: '决斗实验', runIndex: 2, turns: [25] },
  ])
  assert.equal(enriched[1].stage, 'active_global')
  assert.deepEqual(enriched[1].sources, [
    { matchId: 'm3', matchTitle: '科技局', experimentGroup: '科技胜利', runIndex: 1, turns: [8] },
  ])
})

test('macro pacing detects slow development without combat accidents and scales by game speed', async () => {
  const { analyzeMacroState, gameSpeedFactor, macroCheckpointTurns, macroInputFromWorld } = await import(
    '../learning/macroPacing.js'
  )

  assert.equal(gameSpeedFactor({ game_speed_type: 'GAMESPEED_ONLINE' }), 0.5)
  assert.equal(gameSpeedFactor({ game_speed_type: 'GAMESPEED_QUICK' }), 0.67)
  assert.equal(gameSpeedFactor({ game_speed_type: 'GAMESPEED_STANDARD' }), 1)
  assert.deepEqual(macroCheckpointTurns(1), [15, 30, 45, 60, 75, 90, 105, 120, 135, 150])
  assert.deepEqual(macroCheckpointTurns(0.5), [8, 15, 23, 30, 38, 45, 53, 60, 68, 75])

  // T50 peaceful match with zero districts, zero faith/pantheon, unused trade route, Granary queued despite Campus available
  const slowFrames: Frame[] = []
  for (let t = 45; t <= 50; t++) {
    const res = buildWorldStateFromBridge(
      {
        host: 'local',
        connection: 'connected',
        game: {
          session: 'slow-dev',
          turn: t,
          player: 0,
          ruleset: 'RULESET_EXPANSION_2',
          units: { '1': { id: 1, x: 10, y: 10 } },
          cities: [
            { id: 1, name: '西安' },
            { id: 2, name: '洛阳' },
          ],
        },
      },
      {
        session: 'slow-dev',
        turn: t,
        active: true,
        finished: false,
        can_end: true,
        blocker: '',
        research: 'TECH_CURRENCY',
        civic: 'CIVIC_POLITICAL_PHILOSOPHY',
        available_research: ['TECH_IRON_WORKING'],
        available_civics: ['CIVIC_GAMES_RECREATION'],
        policies: ['POLICY_URBAN_PLANNING'],
        available_policies: t === 45 ? { '0': ['POLICY_URBAN_PLANNING', 'POLICY_GOD_KING'] } : {},
        available_governments: ['GOVERNMENT_CLASSICAL_REPUBLIC'],
        available_production: { '1': ['BUILDING_GRANARY', 'UNIT_TRADER'] },
        placement_candidates: [
          {
            city_id: 1,
            items: [
              { item: 'DISTRICT_CAMPUS', kind: 'DISTRICT', turns: 8, valid_tiles: [{ x: 11, y: 10 }] },
            ],
          },
        ],
        city_districts: { '1': ['DISTRICT_CITY_CENTER'], '2': ['DISTRICT_CITY_CENTER'] },
        units: { '1': { x: 10, y: 10, moves: 2, damage: 0, type: 'UNIT_WARRIOR' } },
        cities: {
          '1': { name: '西安', x: 10, y: 10, population: 4, housing: 7, amenities: 2, amenities_needed: 1, food_surplus: 3, production_type: 'BUILDING_GRANARY', production_hash: 1, turns_left: 5, production_yield: 9 },
          '2': { name: '洛阳', x: 14, y: 10, population: 3, production_type: 'BUILDING_WATER_MILL', production_hash: 2, turns_left: 7, production_yield: 6 },
        },
        economy: {
          gold: 120,
          gold_per_turn: 8,
          science_per_turn: 6,
          culture_per_turn: 4,
          faith: 0,
          faith_per_turn: 0,
          iron: 0,
          iron_per_turn: 0,
          horses: 0,
          horses_per_turn: 0,
          envoys_available: 0,
          government: '酋邦制',
          era_score: 12,
        },
        trade: { used: 0, capacity: 1, targets: [{ city_id: 2, x: 14, y: 10, owner: 0 }] },
        religion: { can_choose_pantheon: false, available_pantheons: [] },
      },
    )
    assert.ok(res.ok)
    const steps: Frame['steps'] =
      t === 45
        ? [
            { action_code: 'set_policy_slot', parameters: { slot: 0, item: 'POLICY_URBAN_PLANNING' } },
            { action_code: 'set_production', parameters: { city_id: 1, item: 'BUILDING_GRANARY' } },
            { action_code: 'end_turn', parameters: {} },
          ]
        : [{ action_code: 'end_turn', parameters: {} }]
    slowFrames.push(makeFrame(`slow-${t}`, res.world, { steps, submitted: steps }))
  }

  const macro = analyzeMacroState(macroInputFromWorld(slowFrames[0].world), { victoryGoal: '科技胜利' })
  assert.equal(macro.pantheon.status, 'no_faith_source')
  assert.equal(macro.pantheon.canSlotGodKing, true)
  assert.equal(macro.trade.needsTrader, true)
  assert.equal(macro.districtOpportunities[0]?.item, 'DISTRICT_CAMPUS')
  assert.equal(macro.districtOpportunities[0]?.priority, 'core')

  const evals = evaluateTimeline(slowFrames)
  const t45 = evals[0]
  const codes = new Set(t45.deductions.map((d) => d.code))
  assert.equal(t45.severeIncident, false)
  assert.ok(codes.has('god_king_missed'))
  assert.ok(codes.has('unused_trade_route'))
  assert.ok(codes.has('core_district_delayed'))
  assert.ok(codes.has('delayed_pantheon'))
  assert.ok(codes.has('delayed_campus'))
  assert.ok(codes.has('delayed_core_districts'))
  assert.ok(codes.has('delayed_government'))
  assert.ok((t45.tempoScore ?? 100) < 55)
})

test('lesson selection matches macro conditions and reserves balanced slots between defense and development', () => {
  const res = buildWorldStateFromBridge(
    {
      host: 'local',
      connection: 'connected',
      game: {
        session: 'quota-test',
        turn: 28,
        player: 0,
        ruleset: 'RULESET_EXPANSION_2',
        units: { '1': { id: 1, x: 10, y: 10 } },
        cities: [{ id: 1, name: '首都' }],
      },
    },
    {
      session: 'quota-test',
      turn: 28,
      active: true,
      finished: false,
      can_end: true,
      blocker: '',
      research: 'TECH_MINING',
      civic: 'CIVIC_EARLY_EMPIRE',
      units: { '1': { x: 10, y: 10, moves: 2, damage: 70, type: 'UNIT_WARRIOR' } },
      cities: { '1': { name: '首都', x: 10, y: 10, population: 4, production_hash: 1, turns_left: 4, production_yield: 8 } },
      visible_hostiles: [{ type: 'UNIT_BARBARIAN_WARRIOR', x: 11, y: 10, distance_to_own_city: 1 }],
      placement_candidates: [
        { city_id: 1, items: [{ item: 'DISTRICT_CAMPUS', kind: 'DISTRICT', turns: 9, valid_tiles: [{ x: 10, y: 11 }] }] },
      ],
      city_districts: { '1': ['DISTRICT_CITY_CENTER'] },
      economy: {
        gold: 90,
        gold_per_turn: 6,
        science_per_turn: 4,
        culture_per_turn: 3,
        faith: 0,
        faith_per_turn: 0,
        iron: 0,
        iron_per_turn: 0,
        horses: 0,
        horses_per_turn: 0,
        envoys_available: 0,
        government: '酋邦制',
        era_score: 5,
      },
      trade: { used: 0, capacity: 1, targets: [] },
      religion: { can_choose_pantheon: false, available_pantheons: [] },
    },
  )
  assert.ok(res.ok)
  const w = res.world
  const m = memory(w, [], '科技胜利')

  assert.equal(
    matchLessonCondition(
      { needs_pantheon_faith: true, max_campuses: 0, has_district_placement: true, has_unused_trade_route: true },
      w,
      m,
      '科技胜利',
    ).matched,
    true,
  )

  const baseStats = { hits: 0, settled: 0, wins: 0, regressions: 0, avgDelta: 0, gateRuns: 0, gatePasses: 0 }
  const pool: LearnedLesson[] = [
    { id: 'def-1', ruleset: 'ALL', origin: 'auto_reflect', category: 'tactical', title: '防守1', condition: { has_threats: true }, advice: 'a', antiPattern: '', status: 'active', confidence: 0.95, stats: baseStats, sourcePlanIds: [] },
    { id: 'def-2', ruleset: 'ALL', origin: 'auto_reflect', category: 'tactical', title: '防守2', condition: { has_threats: true }, advice: 'b', antiPattern: '', status: 'active', confidence: 0.94, stats: baseStats, sourcePlanIds: [] },
    { id: 'def-3', ruleset: 'ALL', origin: 'auto_reflect', category: 'tactical', title: '防守3', condition: { has_threats: true }, advice: 'c', antiPattern: '', status: 'active', confidence: 0.93, stats: baseStats, sourcePlanIds: [] },
    { id: 'def-4', ruleset: 'ALL', origin: 'auto_reflect', category: 'execution', title: '执行4', condition: { has_threats: true }, advice: 'd', antiPattern: '', status: 'active', confidence: 0.92, stats: baseStats, sourcePlanIds: [] },
    { id: 'dev-1', ruleset: 'ALL', origin: 'auto_reflect', category: 'economy', title: '神王万神殿', condition: { needs_pantheon_faith: true }, advice: 'e', antiPattern: '', status: 'trial', confidence: 0.62, stats: baseStats, sourcePlanIds: [] },
    { id: 'dev-2', ruleset: 'ALL', origin: 'auto_reflect', category: 'production', title: '早拍学院', condition: { max_campuses: 0, has_district_placement: true }, advice: 'f', antiPattern: '', status: 'trial', confidence: 0.62, stats: baseStats, sourcePlanIds: [] },
  ]

  const picked = selectMatchingLessonsFromList(pool, w, m, '科技胜利', 4)
  const ids = picked.map((l) => l.id)
  assert.equal(picked.length, 4)
  assert.ok(ids.includes('dev-1'))
  assert.ok(ids.includes('dev-2'))
  assert.ok(ids.includes('def-1'))
  assert.ok(ids.includes('def-2'))
})

test('stage macro audit checkpoint scheduler, digest builder, and small-model audit parsing work deterministically', async () => {
  const { buildMacroAuditDigest, findDueMacroCheckpoint, runStageMacroAudit } = await import('../learning/reflector.js')

  assert.equal(
    findDueMacroCheckpoint({ currentTurn: 14, speedFactor: 1, frameCount: 14, auditedCheckpoints: new Set() }),
    null,
  )
  assert.deepEqual(
    findDueMacroCheckpoint({ currentTurn: 15, speedFactor: 1, frameCount: 12, auditedCheckpoints: new Set() }),
    { checkpointTurn: 15, isFinal: false, marker: 'CP15' },
  )
  assert.equal(
    findDueMacroCheckpoint({ currentTurn: 16, speedFactor: 1, frameCount: 13, auditedCheckpoints: new Set(['CP15']) }),
    null,
  )
  assert.deepEqual(
    findDueMacroCheckpoint({ currentTurn: 30, speedFactor: 1, frameCount: 25, auditedCheckpoints: new Set(['CP15']) }),
    { checkpointTurn: 30, isFinal: false, marker: 'CP30' },
  )
  assert.deepEqual(
    findDueMacroCheckpoint({ currentTurn: 45, speedFactor: 1, frameCount: 45, auditedCheckpoints: new Set() }),
    { checkpointTurn: 15, isFinal: false, marker: 'CP15' },
  )
  assert.deepEqual(
    findDueMacroCheckpoint({ currentTurn: 42, speedFactor: 1, frameCount: 10, finished: true, auditedCheckpoints: new Set(['CP15']) }),
    { checkpointTurn: 42, isFinal: true, marker: 'CP_END' },
  )

  const stageFrames: Frame[] = [1, 10, 20, 25].map((t) =>
    makeFrame(
      `f-${t}`,
      makeWorld({
        turn: t,
        economy: { science_per_turn: 3 + t * 0.1, culture_per_turn: 2, gold: 40, gold_per_turn: 5 },
      }),
    ),
  )

  const digest = buildMacroAuditDigest({
    matchFrames: [...stageFrames, makeFrame('future', makeWorld({ turn: 30 }))],
    victoryGoal: '科技胜利',
    checkpointTurn: 25,
    marker: 'CP25',
  })
  assert.equal(digest.turn_range, 'T1-T25 (CP25)')
  assert.equal(digest.milestones.first_campus_turn, null)
  assert.equal(digest.trajectory.length, 4)

  const audit = await runStageMacroAudit({
    matchId: 'match-macro-test',
    checkpointTurn: 25,
    marker: 'CP25',
    victoryGoal: '科技胜利',
    matchFrames: stageFrames,
    existingLessons: [],
    peerBest: null,
    persist: false,
    completionFn: async () => ({
      provider: 'local',
      elapsed_ms: 120,
      reasoning: '',
      content: JSON.stringify({
        root_cause: '前 25 回合无信仰来源且未规划分城与首座学院，节奏偏慢',
        missed_opportunities: ['未挂神王攒万神殿', '未提前安排学院锁锤'],
        proposals: [
          {
            merge_into_id: null,
            category: 'economy',
            title: '早期无信仰时挂神王抢万神殿',
            condition: { min_turn: 12, max_turn: 45, needs_pantheon_faith: true },
            advice: '若信仰小于 25 且回信为 0，在法典政策槽优先挂载神王直至开出万神殿后再切回城市规划。',
            anti_pattern: '已选定万神殿或已有稳定信仰来源时切换经济卡。',
          },
        ],
      }),
    }),
  })
  assert.equal(audit.missedOpportunities.length, 2)
  assert.equal(audit.proposals.length, 1)
  assert.deepEqual(audit.proposals[0].condition, { min_turn: 12, max_turn: 45, needs_pantheon_faith: true })
})

test('local small model slot enforces strict concurrency 1 and prioritizes live/checkpoint over background', async () => {
  const { withLocalModelSlot } = await import('../agent/llmClient.js')
  const { CONFIG } = await import('../config.js')
  const prevConcurrency = CONFIG.modelMaxConcurrency
  ;(CONFIG as { modelMaxConcurrency: number }).modelMaxConcurrency = 1

  try {
    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []

    const runTask = (name: string, delayMs: number, priority: 'live' | 'checkpoint' | 'background') =>
      withLocalModelSlot(async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        order.push(`start:${name}`)
        await new Promise((r) => setTimeout(r, delayMs))
        order.push(`end:${name}`)
        inFlight--
        return name
      }, priority)

    const p1 = runTask('bg-1', 20, 'background')
    const p2 = runTask('bg-2', 5, 'background')
    const p3 = runTask('cp-1', 5, 'checkpoint')
    const p4 = runTask('live-1', 5, 'live')

    await Promise.all([p1, p2, p3, p4])
    assert.equal(maxInFlight, 1)
    // bg-1 started immediately; then live-1 must run before cp-1, which must run before bg-2
    assert.deepEqual(order, [
      'start:bg-1',
      'end:bg-1',
      'start:live-1',
      'end:live-1',
      'start:cp-1',
      'end:cp-1',
      'start:bg-2',
      'end:bg-2',
    ])
  } finally {
    ;(CONFIG as { modelMaxConcurrency: number }).modelMaxConcurrency = prevConcurrency
  }
})

test('core macro strategies match pantheon, campus, commercial, and trade windows in selectStrategies', async () => {
  const { CORE_MACRO_STRATEGIES } = await import('../learning/macroStrategies.js')
  const { selectStrategies } = await import('../learning/review.js')

  const res = buildWorldStateFromBridge(
    {
      host: 'local',
      connection: 'connected',
      game: {
        session: 'strat-test',
        turn: 42,
        player: 0,
        ruleset: 'RULESET_EXPANSION_2',
        units: { '1': { id: 1, x: 10, y: 10 } },
        cities: [{ id: 1, name: '首都' }],
      },
    },
    {
      session: 'strat-test',
      turn: 42,
      active: true,
      finished: false,
      can_end: true,
      blocker: '',
      research: 'TECH_CURRENCY',
      civic: 'CIVIC_POLITICAL_PHILOSOPHY',
      units: { '1': { x: 10, y: 10, moves: 2, damage: 0, type: 'UNIT_WARRIOR' } },
      cities: { '1': { name: '首都', x: 10, y: 10, population: 4, production_hash: 1, turns_left: 4, production_yield: 8 } },
      placement_candidates: [
        { city_id: 1, items: [{ item: 'DISTRICT_CAMPUS', kind: 'DISTRICT', turns: 8, valid_tiles: [{ x: 11, y: 10 }] }] },
      ],
      city_districts: { '1': ['DISTRICT_CITY_CENTER'] },
      available_policies: { '0': ['POLICY_GOD_KING'] },
      economy: {
        gold: 100,
        gold_per_turn: 7,
        science_per_turn: 5,
        culture_per_turn: 3,
        faith: 0,
        faith_per_turn: 0,
        iron: 0,
        iron_per_turn: 0,
        horses: 0,
        horses_per_turn: 0,
        envoys_available: 0,
        government: '酋邦制',
        era_score: 10,
      },
      trade: { used: 0, capacity: 1, targets: [] },
      religion: { can_choose_pantheon: false, available_pantheons: [] },
    },
  )
  assert.ok(res.ok)
  const m = memory(res.world, [], '科技胜利')
  const selectedIds = selectStrategies(CORE_MACRO_STRATEGIES, res.world, m).map((s) => s.id)
  assert.ok(selectedIds.includes('strat-early-pantheon-god-king'))
  assert.ok(selectedIds.includes('strat-early-campus-lock'))
  assert.ok(selectedIds.includes('strat-commercial-harbor-trade'))
  assert.ok(selectedIds.includes('strat-expansion-and-gov-plaza'))
})

test('v2 does not manufacture an improved delta and separates confirmed construction from lost builders', async () => {
  const { aggregateTurnEvaluations, EVALUATOR_VERSION } = await import('../learning/evaluator.js')
  const unit = { id: 88, type: 'UNIT_BUILDER', x: 10, y: 10, moves: 2, damage: 0 }
  const task = { unit_id: 88, charges: 1, can_build_here: [], nearby_targets: [] }
  const a = makeFrame('move', makeWorld({turn:20,units:{'88':unit},builder_tasks:[task]}), {
    submitted:[{action_code:'move_unit',parameters:{unit_id:88,x:11,y:10},status:'confirmed'}],
  })
  const b = makeFrame('rush', makeWorld({turn:20,units:{'88':unit},builder_tasks:[task]}), {
    submitted:[{action_code:'rush_wonder',parameters:{unit_id:88},status:'confirmed'}],
  })
  const c = makeFrame('next',makeWorld({turn:21,units:{}}))
  const evals=evaluateTimeline([a,b,c])
  assert.ok(evals.slice(0,2).every(e=>!e.deductions.some(d=>d.code==='builder_lost_t1')))
  assert.equal(aggregateTurnEvaluations(evals).length,2)
  assert.equal(evals[0].version,EVALUATOR_VERSION)
  const classified=classifyApplicationOutcome({...evals[0],overallScore:88.8,severeIncident:false,deductions:[]},'tactical',92.2)
  assert.equal(classified.outcome,'neutral')
  assert.equal(classified.scoreDelta,-3.4)
  const unverified=evaluateTimeline([a,{...b,submitted:[{...b.submitted[0],status:'unverified'}]},c])
  assert.ok(unverified[0].deductions.some(d=>d.code==='builder_missing_unknown'))
  assert.ok(!unverified[0].deductions.some(d=>d.code==='builder_lost_t1'))
})

test('v2 city constraints preserve missing observations and identify growth thresholds', async () => {
  const {cityHealth,cityHealthSummary,victorySummary} = await import('../domain/cityHealth.js')
  const before={population:3,housing:4,amenities:1,amenities_needed:2,food_surplus:4,food_stored:4,food_threshold:16}
  const diagnostics=cityHealth(before)
  assert.equal(diagnostics.growthFactor,0.5)
  assert.equal(diagnostics.nextDistrictPopulation,4)
  assert.equal(diagnostics.amenityBalance,-1)
  assert.equal(diagnostics.hypotheticalTurnsWithoutHousingPenalty,3)
  assert.equal(cityHealth({population:3}).growthLimited,null)
  assert.deepEqual(cityHealthSummary([before,{population:4}]).housingLimited,{count:1,known:1,total:2})
  assert.equal(cityHealth({...before,housing:2,population:7}).growthFactor,0)
  assert.equal(victorySummary({'0':{VICTORY_CULTURE:2},'1':{VICTORY_CULTURE:5}},0,'文化胜利').leadingRival?.score,5)
  const w=makeWorld({turn:20})
  const condition={has_housing_bottleneck:false}
  assert.equal(matchLessonCondition(condition,w,memory(w,[],'科技胜利'),'科技胜利').matched,false)
})

test('v2 controlled promotion uses unique held-out saves and vetoes repeated regressions', async () => {
  const {controlledLifecycle,paretoFrontier}=await import('../learning/experimentProtocol.js')
  const wins=Array.from({length:5},()=>({save:'A',result:'improved'}))
  assert.equal(controlledLifecycle(wins,'trial').nextStatus,'trial')
  assert.equal(controlledLifecycle([...wins,{save:'B',result:'improved'},{save:'C',result:'improved'}],'trial').nextStatus,'active')
  assert.equal(controlledLifecycle([{save:'A',result:'regressed'},{save:'B',result:'regressed'}],'active').nextStatus,'retired')
  const a={differences:{science:2,production:1}}
  const b={differences:{science:1,production:2}}
  const c={differences:{science:0,production:1}}
  assert.deepEqual(paretoFrontier([a,b,c]),[a,b])
})

test('v2 commitments require confirmed matching actions after the promise and preserve expired commitments', async () => {
  const {parseCommitments,monitoringReport}=await import('../learning/monitoring.js')
  const promise=parseCommitments([{action_code:'set_production',parameters:{city_id:1,item:'DISTRICT_CAMPUS'},due_turn:21}],20)
  assert.equal(promise.length,1)
  assert.deepEqual(parseCommitments([{action_code:'end_turn',parameters:{},due_turn:21}],20),[])
  const a=makeFrame('earlier',makeWorld({turn:20}),{submitted:[{action_code:'set_production',parameters:{city_id:1,item:'DISTRICT_CAMPUS'},status:'confirmed'}]})
  const b=makeFrame('promise',makeWorld({turn:20}),{commitments:promise})
  const c=makeFrame('after',makeWorld({turn:21}),{submitted:[{...a.submitted[0],status:'unverified'}]})
  const d=makeFrame('late',makeWorld({turn:22}))
  assert.equal(monitoringReport([a,b,c,d]).overdue,1)
  assert.equal(monitoringReport([a,b,{...c,submitted:a.submitted},d]).fulfilled,1)
})

test('v2 aggregateTurnEvaluations propagates merged opportunity score and victorySummary handles ratios and disabled goals', async () => {
  const { aggregateTurnEvaluations, combineDecisionScores } = await import('../learning/evaluator.js')
  const { victorySummary } = await import('../domain/cityHealth.js')
  const { trainWinPrediction } = await import('../learning/winPrediction.js')

  const baseEval = evaluateTimeline([makeFrame('p1', makeWorld({ turn: 20 }))])[0]
  const phase1 = {
    ...baseEval,
    planId: 'p1',
    decisionQuality: { cityManagement: null, opportunity: 100, strategy: null },
    metrics: { ...baseEval.metrics, decisionQuality: { cityManagement: null, opportunity: 100, strategy: null } },
  }
  const phase2 = {
    ...baseEval,
    planId: 'p2',
    decisionQuality: { cityManagement: null, opportunity: 80, strategy: null },
    metrics: { ...baseEval.metrics, decisionQuality: { cityManagement: null, opportunity: 80, strategy: null } },
  }
  const [rollup] = aggregateTurnEvaluations([phase1, phase2])
  assert.equal(rollup.decisionQuality?.opportunity, 80)
  assert.equal(rollup.metrics.decisionQuality?.opportunity, 80)
  assert.equal(
    rollup.overallScore,
    combineDecisionScores(rollup.executionScore, rollup.tacticalScore, rollup.economyScore, rollup.decisionQuality!, rollup.severeIncident),
  )

  const sci = victorySummary(
    { '0': { enabled_VICTORY_TECHNOLOGY: 1, science_points: 2, science_needed: 5 }, '1': { science_points: 3, science_needed: 5 } },
    0,
    '科技胜利',
  )
  assert.equal(sci.unit, 'percent')
  assert.equal(sci.own, 40)
  assert.equal(sci.leadingRival?.score, 60)

  const disabled = victorySummary(
    { '0': { enabled_VICTORY_TECHNOLOGY: 0, science_points: 2, science_needed: 5 } },
    0,
    '科技胜利',
  )
  assert.equal(disabled.own, null)

  assert.equal(trainWinPrediction([{ save: 's1', features: [1, 2], won: 1 }]).status, 'insufficient')
  const samples = Array.from({ length: 30 }, (_, i) => ({
    save: `save-${String(i).padStart(2, '0')}`,
    features: [i % 2 === 0 ? 5 : 1, i % 2 === 0 ? 20 : 4],
    won: (i % 2 === 0 ? 1 : 0) as 0 | 1,
  }))
  const trained = trainWinPrediction(samples)
  assert.equal(trained.status, 'validated')
  assert.ok(trained.model && trained.brier! < trained.baselineBrier!)
})

test('v2 deterministic housing simulator, amenity tier delta, GEPA parser, and rollback guard work accurately', async () => {
  const { amenityTier, compareHousingOptions, estimateEmpireAmenityDelta } = await import('../domain/cityHealth.js')
  const { parseGepaResponse } = await import('../learning/reflector.js')
  const { canRollbackPair } = await import('../learning/lessonsStore.js')

  assert.equal(amenityTier(5)?.tier, 'ecstatic')
  assert.equal(amenityTier(3)?.nonFoodModifier, 0.1)
  assert.equal(amenityTier(2)?.nonFoodModifier, 0)
  assert.equal(amenityTier(-1)?.nonFoodModifier, -0.1)
  assert.equal(amenityTier(null), null)

  // Pop 3, Housing 4 (+1 room => 0.5x growth). Net food 4, stored 4, threshold 16 => 12 food left => 6 turns.
  const city = { id: 1, name: '西安', population: 3, housing: 4, food_surplus: 4, food_stored: 4, food_threshold: 16, amenities: 2, amenities_needed: 0, science: 10, production: 10 }
  const plan = compareHousingOptions(
    city,
    [{ item: 'BUILDING_GRANARY', turns: 2, cost: 65 }],
    [{ item: 'BUILDING_GRANARY', currency: 'gold', cost: 200 }],
    250,
  )
  assert.ok(plan)
  assert.equal(plan.keepCurrentTurns, 6)
  assert.equal(plan.unlocksDistrictOnGrow, true)
  assert.equal(plan.bestOption?.mode, 'buy_gold')
  assert.equal(plan.bestOption?.turnsToGrow, 3)
  assert.equal(plan.bestOption?.turnsSaved, 3)
  assert.ok((plan.horizon15FoodDelta ?? 0) > 0)
  assert.equal(compareHousingOptions({ population: 3 }), null)

  const plus1 = estimateEmpireAmenityDelta([city], 1)
  assert.equal(plus1.crossedCities.length, 1)
  assert.equal(plus1.crossedCities[0].after.tier, 'happy')
  assert.equal(plus1.totalYieldDelta?.science, 1)
  assert.equal(plus1.totalYieldDelta?.production, 1)

  const gepa = parseGepaResponse(JSON.stringify({
    rationale: '分化稳健与激进两条假设',
    variants: [
      { category: 'economy', title: '稳健保增长', condition: { has_housing_bottleneck: true }, advice: '优先比较买粮仓与锁区域', anti_pattern: '无威胁时禁用', expected_outcome: '缩短到4人口回合', failure_condition: '科研显著落后' },
      { category: 'economy', title: '激进抢学院', condition: { max_campuses: 0 }, advice: '直接拍学院并完工', anti_pattern: '人口停滞时禁用', expected_outcome: '提升T+15科研', failure_condition: '城防受损' },
      { category: 'economy', title: '动态权衡', condition: { has_housing_bottleneck: true }, advice: '先锁区域再切粮仓', anti_pattern: '缺少食物时禁用', expected_outcome: '兼顾锁价与增长', failure_condition: '双目标均退步' },
    ],
  }))
  assert.equal(gepa.variants.length, 3)
  assert.equal(gepa.variants[0].expectedOutcome, '缩短到4人口回合')
  assert.equal(gepa.variants[0].failureCondition, '科研显著落后')

  const baseLesson = {
    id: 'auto:a', ruleset: 'ALL', origin: 'auto_reflect' as const, category: 'economy' as const,
    title: 'A', condition: {}, advice: 'x', antiPattern: '', status: 'active' as const,
    confidence: 0.6, stats: { hits: 0, settled: 0, wins: 0, regressions: 0, avgDelta: 0, gateRuns: 0, gatePasses: 0 },
    sourcePlanIds: [],
  }
  const childLesson = { ...baseLesson, id: 'auto:b', parentId: 'auto:a' }
  const builtin = { ...baseLesson, id: 'builtin:c', origin: 'builtin' as const }
  assert.equal(canRollbackPair(childLesson, baseLesson, new Set(['auto:a'])), true)
  assert.equal(canRollbackPair(childLesson, builtin, new Set(['builtin:c'])), false)
  assert.equal(canRollbackPair(childLesson, { ...baseLesson, id: 'auto:unrelated' }, new Set(['auto:a'])), false)
})

test('autoGate fail-fast short-circuit and sample ordering are strictly verdict-equivalent', async () => {
  const { orderGateSamplesForFailFast, shouldShortCircuitGateFail } = await import('../learning/autoGate.js')

  const samples = [
    { id: 'p1', kind: 'pain' as const, independent: true },
    { id: 'p2', kind: 'pain' as const, independent: true },
    { id: 'p3', kind: 'pain' as const, independent: true },
    { id: 'a1', kind: 'anchor' as const, independent: true },
    { id: 'a2', kind: 'anchor' as const, independent: true },
  ]
  const ordered = orderGateSamplesForFailFast(samples)
  assert.deepEqual(
    ordered.map((s) => s.id),
    ['p1', 'a1', 'p2', 'p3', 'a2'],
  )

  const baseDetail = {
    planId: 'p1',
    matchId: 'm1',
    independent: true,
    turn: 10,
    kind: 'pain' as const,
    baselineSummary: 'b',
    proposedSummary: 'p',
    baselineHighRisks: 0,
    proposedHighRisks: 0,
    parseFailed: false,
    judgeWinner: 'proposed' as const,
    judgeReason: 'ok',
    passed: true,
  }

  // Must NOT short-circuit before both an independent pain and an independent anchor are evaluated.
  assert.equal(
    shouldShortCircuitGateFail([{ ...baseDetail, judgeWinner: 'baseline', passed: false }]),
    false,
  )

  // Once both independent pain and anchor exist, any fatal condition guarantees fail verdict.
  const passingAnchor = { ...baseDetail, planId: 'a1', kind: 'anchor' as const, judgeWinner: 'tie' as const }
  assert.equal(shouldShortCircuitGateFail([baseDetail, passingAnchor]), false)
  assert.equal(
    shouldShortCircuitGateFail([{ ...baseDetail, judgeWinner: 'baseline', passed: false }, passingAnchor]),
    true,
  )
  assert.equal(
    shouldShortCircuitGateFail([baseDetail, { ...passingAnchor, judgeWinner: 'baseline', passed: false }]),
    true,
  )
  assert.equal(
    shouldShortCircuitGateFail([baseDetail, { ...passingAnchor, proposedHighRisks: 1, passed: false }]),
    true,
  )
  assert.equal(
    shouldShortCircuitGateFail([baseDetail, { ...passingAnchor, parseFailed: true, passed: false }]),
    true,
  )
})

test('background learning cannot take a live slot but receives one explicit turn-boundary request', async () => {
  const { registerBackgroundModelAdmission, runBackgroundModelWindow, notifyModelAdmissionChanged, withLocalModelSlot } = await import('../agent/llmClient.js')
  const { CONFIG } = await import('../config.js')
  const previous = CONFIG.modelMaxConcurrency
  ;(CONFIG as { modelMaxConcurrency: number }).modelMaxConcurrency = 1
  let playing = true
  registerBackgroundModelAdmission(() => !playing)
  const order: string[] = []
  try {
    const first = withLocalModelSlot(async () => { order.push('background-1') }, 'background')
    const second = withLocalModelSlot(async () => { order.push('background-2') }, 'background')
    await withLocalModelSlot(async () => { order.push('live') }, 'live')
    assert.deepEqual(order, ['live'])
    assert.equal(await runBackgroundModelWindow(), true)
    await first
    assert.deepEqual(order, ['live', 'background-1'])
    await withLocalModelSlot(async () => { order.push('next-live') }, 'live')
    playing = false
    notifyModelAdmissionChanged()
    await second
    assert.deepEqual(order, ['live', 'background-1', 'next-live', 'background-2'])
  } finally {
    ;(CONFIG as { modelMaxConcurrency: number }).modelMaxConcurrency = previous
    registerBackgroundModelAdmission(() => true)
  }
})
