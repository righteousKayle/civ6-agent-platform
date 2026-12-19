import { buildExperimentComparison } from "./experiments.js"
import { nationalPower, powerProfile } from "./nationalPower.js"
import { extractJsonObject } from '../agent/llmClient.js'
import { pool, queryAll, queryOne } from '../db.js'
import { translateCode } from '../domain/i18n.js'
import type { WorldState } from '../domain/world.js'
import { runCoachCompletion, type CoachCompletionFn } from './coachClient.js'
import type { TurnEvaluation } from './evaluator.js'
import {
  listLessons,
  sanitizeCategory,
  sanitizeCondition,
  upsertAutoLesson,
  type LearnedLesson,
  type LessonCategory,
  type LessonCondition,
} from './lessonsStore.js'
import {
  analyzeMacroState,
  gameSpeedFactor,
  macroCheckpointTurns,
  macroInputFromWorld,
} from './macroPacing.js'
import { metrics, type Frame, type Step } from './policy.js'

const REFLECTOR_SYSTEM_PROMPT = `你是《文明 VI》AI「小文」的自动复盘官（Auto-Reflector）。
你会收到一个低分或发生事故的历史回合（当时的局势摘要、小文做出的决策、系统扣分项、以及后续 1、5、15 回合的真实结果），以及经验库中已有的相关经验。

你的任务：
1. 精准归因：判断真正导致失分或事故的决策原因（不要事后诸葛亮编造当时不可见的信息）。
2. 判断是否需要提炼或更新一条**可复用的通用经验**：
   - 如果问题纯属偶发或现有经验已完整覆盖，输出 "proposals": []。
   - 否则输出 1~2 条具有不同适用条件和可验证预期的经验。每条经验必须带有结构化的 condition（用于程序精确匹配触发时机，禁止全空 condition）。
3. 可用的 condition 字段（仅限以下键，按需填写 1~4 个最关键的）：
   - 数字范围：min_turn, max_turn, min_cities, max_cities, min_defenders, max_defenders, max_campuses, max_holy_sites, max_commercials, max_specialty_districts
   - 布尔状态：has_threats, recently_threatened, has_low_hp_defender, has_exposed_builder, has_exposed_settler, has_builder, has_settler, has_idle_builder, needs_production, needs_research, needs_civic, has_surplus_luxury, has_met_civs, has_diplomacy_dialogue, has_ranged_attack_option, needs_pantheon_faith, has_district_placement, has_unused_trade_route, can_upgrade_government
   - 城市诊断布尔值：has_housing_bottleneck, has_amenity_deficit, has_food_deficit, has_loyalty_risk
   - 胜利方向数组：victory_goals（例如 ["科技", "征服"]）
4. 可用的 category：tactical | economy | expansion | production | diplomacy | execution

严格输出单个 JSON 对象：
{
  "root_cause": "一句话归因（不超过 80 字）",
  "proposals": [
    {
      "merge_into_id": null,
      "category": "tactical",
      "title": "简短标题（8-18字）",
      "condition": { "has_threats": true, "has_settler": true },
      "advice": "具体可执行的决策指导（30-120字，告诉规划模型优先比较什么、避免什么）",
      "anti_pattern": "何时不适用或解除条件（15-60字）"
    }
  ]
}`

export interface ReflectionProposal {
  mergeIntoId: string | null
  category: LessonCategory
  title: string
  condition: LessonCondition
  advice: string
  antiPattern: string
  expectedOutcome?: string
  failureCondition?: string
}

export interface ReflectionResult {
  rootCause: string
  proposals: ReflectionProposal[]
  createdOrUpdated: LearnedLesson[]
  triggerKind: 'low_score' | 'severe_incident' | 'periodic_milestone' | 'macro_audit' | 'manual_trigger'
  planId: string
  turn: number
}

export function pickReflectionTargets(
  evals: TurnEvaluation[],
  reflectedPlanIds: Set<string>,
  options: { scoreThreshold?: number; maxTargets?: number } = {},
): Array<{ eval: TurnEvaluation; triggerKind: 'low_score' | 'severe_incident' | 'periodic_milestone' }> {
  const threshold = options.scoreThreshold ?? 72
  const maxTargets = options.maxTargets ?? 2
  const candidates: Array<{
    eval: TurnEvaluation
    triggerKind: 'low_score' | 'severe_incident' | 'periodic_milestone'
    priority: number
  }> = []

  for (const e of evals) {
    if (reflectedPlanIds.has(e.planId)) continue
    // Wait for T+1 settlement unless it was a severe immediate failure (like parse_failed / action_failures)
    const immediateExecFail = e.deductions.some(
      (d) => d.code === 'parse_failed' || (d.code === 'action_failures' && d.severity === 'severe'),
    )
    if (e.horizonSettled < 1 && !immediateExecFail) continue

    if (e.severeIncident) {
      candidates.push({ eval: e, triggerKind: 'severe_incident', priority: 100 - e.overallScore + 25 })
    } else if (e.overallScore < threshold) {
      candidates.push({ eval: e, triggerKind: 'low_score', priority: 100 - e.overallScore })
    }
  }

  // Periodic milestone check: if T+5 settled on a multiple of 10 and tempoScore < 75
  for (const e of evals) {
    if (reflectedPlanIds.has(e.planId)) continue
    if (e.turn % 10 === 0 && e.tempoScore !== null && e.tempoScore < 75) {
      if (!candidates.some((c) => c.eval.planId === e.planId)) {
        candidates.push({ eval: e, triggerKind: 'periodic_milestone', priority: 80 - e.tempoScore })
      }
    }
  }

  return candidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, maxTargets)
    .map(({ eval: ev, triggerKind }) => ({ eval: ev, triggerKind }))
}

export function parseReflectionResponse(raw: string, maxProposals = 2): {
  rootCause: string
  proposals: ReflectionProposal[]
} {
  const parsed = extractJsonObject(raw) as {
    root_cause?: unknown
    proposals?: unknown[]
  } | null
  if (!parsed || typeof parsed !== 'object') {
    return { rootCause: '复盘输出未能解析为合法 JSON', proposals: [] }
  }
  const rootCause =
    typeof parsed.root_cause === 'string' && parsed.root_cause.trim()
      ? parsed.root_cause.trim().slice(0, 160)
      : '自动复盘完成'
  const rawProposals = Array.isArray(parsed.proposals) ? parsed.proposals : []
  const proposals: ReflectionProposal[] = []

  for (const item of rawProposals.slice(0, maxProposals)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    const advice = typeof rec.advice === 'string' ? rec.advice.trim() : ''
    const antiPattern = typeof rec.anti_pattern === 'string' ? rec.anti_pattern.trim() : ''
    const condition = sanitizeCondition(rec.condition)
    // Require non-empty title, advice, and at least one structured trigger condition
    if (!title || !advice || Object.keys(condition).length === 0) continue
    proposals.push({
      mergeIntoId: typeof rec.merge_into_id === 'string' && rec.merge_into_id.trim() ? rec.merge_into_id.trim() : null,
      category: sanitizeCategory(rec.category),
      title: title.slice(0, 60),
      condition,
      advice: advice.slice(0, 260),
      antiPattern: antiPattern.slice(0, 180),
      expectedOutcome: typeof rec.expected_outcome === 'string' ? rec.expected_outcome.trim().slice(0, 180) : undefined,
      failureCondition: typeof rec.failure_condition === 'string' ? rec.failure_condition.trim().slice(0, 180) : undefined,
    })
  }
  return { rootCause, proposals }
}

export async function reflectOnEvaluation(args: {
  matchId: string
  frame: Frame
  evaluation: TurnEvaluation
  triggerKind: 'low_score' | 'severe_incident' | 'periodic_milestone' | 'manual_trigger'
  existingLessons?: LearnedLesson[]
  completionFn?: CoachCompletionFn
  persist?: boolean
}): Promise<ReflectionResult> {
  const { matchId, frame, evaluation, triggerKind } = args
  const persist = args.persist !== false
  const existing = args.existingLessons ?? (persist ? await listLessons(frame.world.ruleset) : [])
  const complete = args.completionFn ?? runCoachCompletion

  const macroNow = analyzeMacroState(macroInputFromWorld(frame.world), {
    victoryGoal: frame.previous?.victory || '',
  })
  const payload = {
    turn: frame.world.turn,
    ruleset: frame.world.ruleset,
    goal: frame.previous?.goal || '',
    victory: frame.previous?.victory || '',
    scores: {
      overall: evaluation.overallScore,
      execution: evaluation.executionScore,
      tactical: evaluation.tacticalScore,
      economy: evaluation.economyScore,
      tempo: evaluation.tempoScore,
      horizon_settled: evaluation.horizonSettled,
    },
    deductions: evaluation.deductions,
    world_summary: {
      metrics_now: evaluation.metrics.now,
      metrics_t1: evaluation.metrics.t1 ?? null,
      metrics_t5: evaluation.metrics.t5 ?? null,
      metrics_t15: evaluation.metrics.t15 ?? null,
      macro_state: {
        districts: macroNow.districts,
        pantheon: macroNow.pantheon.status,
        trade: macroNow.trade,
        district_opportunities: macroNow.districtOpportunities.slice(0, 4).map((d) => ({
          city: d.city_name,
          item: d.item_name,
          turns: d.turns,
        })),
        pacing_gaps: macroNow.gaps.map((g) => g.summary),
      },
      visible_hostiles: frame.world.visibleHostiles.slice(0, 8),
      builder_tasks: frame.world.builderTasks.slice(0, 5),
      cities: Object.values(frame.world.cities).map((c) => ({
        id: c.id,
        name: c.name,
        pop: c.population,
        prod: c.productionType,
        turnsLeft: c.turnsLeft,
      })),
    },
    decision: {
      summary: frame.summary,
      planned_steps: frame.steps.slice(0, 12),
      submitted_steps: frame.submitted.slice(0, 12),
      failures: frame.failures.slice(0, 6),
    },
    existing_lessons: existing.slice(0, 15).map((l) => ({
      id: l.id,
      category: l.category,
      title: l.title,
      status: l.status,
      condition: l.condition,
      advice: l.advice,
    })),
  }

  const res = await complete({
    messages: [
      { role: 'system', content: REFLECTOR_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload, null, 2) },
    ],
    maxTokens: 32768,
    temperature: 0.35,
    reasoningEffort: 'high',
    reasoningBudgetTokens: 16384,
    callSite: 'reflector',
    matchId: args.matchId,
    turnNumber: args.evaluation.turn,
  })

  const { rootCause, proposals } = parseReflectionResponse(res.content)
  const createdOrUpdated: LearnedLesson[] = []

  if (persist) {
    for (const p of proposals) {
      const saved = await upsertAutoLesson({
        ruleset: frame.world.ruleset,
        category: p.category,
        title: p.title,
        condition: p.condition,
        advice: p.advice,
        antiPattern: p.antiPattern,
        expectedOutcome: p.expectedOutcome,
        failureCondition: p.failureCondition,
        sourcePlanId: frame.id,
        mergeIntoId: p.mergeIntoId,
      })
      createdOrUpdated.push(saved)
    }

    await pool.query(
      `INSERT INTO reflection_logs (match_id, trigger_kind, turn_range, plan_id, summary, lesson_ids)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        matchId,
        triggerKind,
        `T${frame.world.turn}`,
        frame.id,
        rootCause,
        JSON.stringify(createdOrUpdated.map((l) => l.id)),
      ],
    )
  }

  return {
    rootCause,
    proposals,
    createdOrUpdated,
    triggerKind,
    planId: frame.id,
    turn: frame.world.turn,
  }
}

export async function getReflectedPlanIds(matchId: string): Promise<Set<string>> {
  const rows = await queryAll<{ plan_id: string | null }>(
    `SELECT DISTINCT plan_id FROM reflection_logs WHERE match_id = $1 AND plan_id IS NOT NULL`,
    [matchId],
  )
  return new Set(rows.map((r) => r.plan_id).filter((x): x is string => Boolean(x)))
}

export async function listReflectionLogs(matchId: string, limit = 25) {
  return queryAll<{
    id: number
    match_id: string
    match_title: string
    experiment_group: string
    run_index: number
    trigger_kind: string
    turn_range: string
    plan_id: string | null
    summary: string
    lesson_ids: string[]
    created_at: string
  }>(
    `SELECT r.id, r.match_id,
            COALESCE(m.title, r.match_id) AS match_title,
            COALESCE(m.experiment_group, '') AS experiment_group,
            COALESCE(m.run_index, 1)::int AS run_index,
            r.trigger_kind, r.turn_range, r.plan_id, r.summary, r.lesson_ids, r.created_at
     FROM reflection_logs r
     LEFT JOIN matches m ON m.id = r.match_id
     WHERE r.match_id = $1
     ORDER BY r.id DESC
     LIMIT $2`,
    [matchId, limit],
  )
}

export async function listGlobalReflectionLogs(ruleset?: string | null, limit = 40) {
  const filter = (ruleset || '').trim()
  if (filter && filter !== 'ALL') {
    return queryAll<{
      id: number
      match_id: string
      match_title: string
      experiment_group: string
      run_index: number
      ruleset: string
      trigger_kind: string
      turn_range: string
      plan_id: string | null
      summary: string
      lesson_ids: string[]
      created_at: string
    }>(
      `SELECT r.id, r.match_id,
              COALESCE(m.title, r.match_id) AS match_title,
              COALESCE(m.experiment_group, '') AS experiment_group,
              COALESCE(m.run_index, 1)::int AS run_index,
              COALESCE(m.ruleset, '') AS ruleset,
              r.trigger_kind, r.turn_range, r.plan_id, r.summary, r.lesson_ids, r.created_at
       FROM reflection_logs r
       LEFT JOIN matches m ON m.id = r.match_id
       WHERE m.ruleset = $1
       ORDER BY r.id DESC
       LIMIT $2`,
      [filter, limit],
    )
  }
  return queryAll<{
    id: number
    match_id: string
    match_title: string
    experiment_group: string
    run_index: number
    ruleset: string
    trigger_kind: string
    turn_range: string
    plan_id: string | null
    summary: string
    lesson_ids: string[]
    created_at: string
  }>(
    `SELECT r.id, r.match_id,
            COALESCE(m.title, r.match_id) AS match_title,
            COALESCE(m.experiment_group, '') AS experiment_group,
            COALESCE(m.run_index, 1)::int AS run_index,
            COALESCE(m.ruleset, '') AS ruleset,
            r.trigger_kind, r.turn_range, r.plan_id, r.summary, r.lesson_ids, r.created_at
     FROM reflection_logs r
     LEFT JOIN matches m ON m.id = r.match_id
     ORDER BY r.id DESC
     LIMIT $1`,
    [limit],
  )
}

const USER_FEEDBACK_SYSTEM_PROMPT = `你是《文明 VI》AI「小文」的玩家意见归纳官。
玩家在某个回合里提出了一个问题、提醒、纠偏或建议。你的任务是判断这条消息是否包含**可以跨所有对局复用**的通用策略原则，并将其自动抽象为全局动态经验。

严格规则：
1. 判断范围（scope）：
   - "one_off"：纯信息查询（例如“现在科技进度是多少？”“对面是谁？”）或纯一次性微操（仅指明某一个具体坐标或具体单位 ID 怎么走且不包含可复用规律）。此时 proposals 必须为空 []。
   - "global_lesson"：包含可在所有未来对局复用的战术、领袖/文明特色能力运用、奇观、生产、扩张、经济、外交或执行原则（即使玩家以提问或委婉语气提出，例如“领袖的能力你好像没用上，比如可以工人加速奇观这种”“旁边有野蛮人别造粮仓先造投石兵”“建造者别站在敌人旁边”）。
2. 去具体化与精准作用域（极其重要）：
   - 严禁包含具体单位 ID（如 131073）、具体地图坐标（如 (36,12)）或具体城市名（如 西安）。
   - **严格区分「跨所有文明的通用原则」与「特定领袖/文明专属技巧」**：
     * 如果玩家在强调通用原则并顺口举了当前领袖的例子（例如“领袖能力你好像没用上，比如工人加速奇观”），通用原则的 advice 必须写成适用于所有文明的泛化规则（如“每回合先核对 my_identity 中的当前文明与领袖特色能力，并主动围绕其规划生产/奇观/改良/单位”），**绝不能把某个领袖才有的具体机制写进无 leaders 限定的全局规则里！**
     * 如果同时要提炼某位领袖或文明专属的具体操作技巧（例如秦始皇建造者加速远古/古典奇观），**必须在 condition 中明确写上 leaders（如 ["秦始皇"]）或 civilizations（如 ["中国"]）**，确保只在玩该领袖/文明时才触发，绝不误用于其他文明！
3. 可用的 condition 字段（按需填 1~4 个最匹配的；若为全文明全对局始终适用的通用原则，可填 {"min_turn": 1}）：
   - 数字范围：min_turn, max_turn, min_cities, max_cities, min_defenders, max_defenders, max_campuses, max_holy_sites, max_commercials, max_specialty_districts
   - 布尔状态：has_threats, recently_threatened, has_low_hp_defender, has_exposed_builder, has_exposed_settler, has_builder, has_settler, has_idle_builder, needs_production, needs_research, needs_civic, has_surplus_luxury, has_met_civs, has_diplomacy_dialogue, has_ranged_attack_option, needs_pantheon_faith, has_district_placement, has_unused_trade_route, can_upgrade_government
   - 字符串数组筛选：victory_goals、leaders（如 ["秦始皇", "LEADER_QIN"]）、civilizations（如 ["中国", "CIVILIZATION_CHINA"]）
4. 可用的 category：tactical | economy | expansion | production | diplomacy | execution
5. 先拆分消息里的独立问题、提醒和建议，每条可复用的决策原则单独生成一条 proposal，最多 8 条。混合消息中的纯查询和一次性微操可跳过。例如“考虑投石兵升级弓箭手，同时及时清除蛮族营寨”应拆成生产选择和清营寨两条经验。
6. 拆分后逐条与 existing_lessons 比较。只有已有非内置经验解决的是同一个决策问题、核心做法和作用域一致时，才填写它的 merge_into_id，并保留已有建议中仍适用的内容。类别或触发条件相同不足以合并。每个已有 ID 在同一次输出中最多使用一次，没有对应项就填 null。

严格输出单个 JSON 对象：
{
  "scope": "global_lesson" | "one_off",
  "summary": "一句话说明玩家指出了什么问题以及归纳结果（不超过 80 字）",
  "proposals": [
    {
      "merge_into_id": null,
      "category": "production",
      "title": "简短标题（8-18字）",
      "condition": { "recently_threatened": true, "needs_production": true },
      "advice": "跨局通用的具体决策指导（30-120字）",
      "anti_pattern": "何时不适用或解除条件（15-60字）"
    }
  ]
}`

const CORRECTIVE_FEEDBACK_PATTERN =
  /应该|不要|别再|别去|别造|别出|别打|别动|别用|以后|下次|记住|优先|不对|错了|不合理|太蠢|太慢|太早|太晚|为什么不|建议|改为|先造|先出|先买|先打|先撤|先回|先研究|先选|注意|总是|尽量|禁止|必须|不能/

export function looksLikeCorrectiveFeedback(message: string): boolean {
  const text = message.trim()
  if (text.length < 4) return false
  return CORRECTIVE_FEEDBACK_PATTERN.test(text)
}

export function parseUserFeedbackResponse(raw: string): {
  scope: 'one_off' | 'global_lesson'
  summary: string
  proposals: ReflectionProposal[]
} {
  const parsed = extractJsonObject(raw) as {
    scope?: unknown
    summary?: unknown
    proposals?: unknown[]
  } | null
  if (!parsed || typeof parsed !== 'object') {
    return { scope: 'one_off', summary: '玩家意见归纳返回未能解析为合法 JSON', proposals: [] }
  }
  const scope: 'one_off' | 'global_lesson' =
    parsed.scope === 'global_lesson' ? 'global_lesson' : 'one_off'
  const summary =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 160)
      : scope === 'global_lesson'
        ? '已将玩家意见归纳为跨局通用经验'
        : '判定为一次性微操指令，未写入长期经验库'

  if (scope === 'one_off') {
    return { scope, summary, proposals: [] }
  }

  const { proposals } = parseReflectionResponse(
    JSON.stringify({ root_cause: summary, proposals: parsed.proposals }),
    8,
  )
  return {
    scope: proposals.length > 0 ? 'global_lesson' : 'one_off',
    summary,
    proposals,
  }
}

export interface UserFeedbackDistillResult {
  scope: 'one_off' | 'global_lesson'
  summary: string
  proposals: ReflectionProposal[]
  createdOrUpdated: LearnedLesson[]
  turn: number
  planId: string | null
}

export async function distillUserFeedback(args: {
  matchId: string
  ruleset: string
  turn: number
  planId?: string | null
  userFeedback: string
  world?: WorldState | null
  beforePlan?: { summary: string; steps: Step[] } | null
  afterPlan?: { summary: string; steps: Step[] } | null
  existingLessons?: LearnedLesson[]
  completionFn?: CoachCompletionFn
  persist?: boolean
}): Promise<UserFeedbackDistillResult> {
  const persist = args.persist !== false
  const existing = args.existingLessons ?? (persist ? await listLessons(args.ruleset) : [])
  const complete = args.completionFn ?? runCoachCompletion

  const payload = {
    turn: args.turn,
    ruleset: args.ruleset,
    my_identity: args.world?.matchMeta
      ? {
          leader_code: args.world.matchMeta.leader_type,
          leader_name: args.world.matchMeta.leader_name,
          civilization_code: args.world.matchMeta.civilization_type,
          civilization_name: args.world.matchMeta.civilization_name,
        }
      : null,
    player_feedback: args.userFeedback,
    world_summary: args.world
      ? {
          metrics: metrics(args.world),
          visible_hostiles: args.world.visibleHostiles.slice(0, 8),
          cities: Object.values(args.world.cities).map((c) => ({
            name: c.name,
            pop: c.population,
            prod: c.productionType,
          })),
        }
      : null,
    before_plan: args.beforePlan
      ? { summary: args.beforePlan.summary, steps: args.beforePlan.steps.slice(0, 10) }
      : null,
    after_plan: args.afterPlan
      ? { summary: args.afterPlan.summary, steps: args.afterPlan.steps.slice(0, 10) }
      : null,
    existing_lessons: existing.slice(0, 18).map((l) => ({
      id: l.id,
      origin: l.origin,
      category: l.category,
      title: l.title,
      status: l.status,
      condition: l.condition,
      advice: l.advice,
    })),
  }

  const res = await complete({
    messages: [
      { role: 'system', content: USER_FEEDBACK_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload, null, 2) },
    ],
    maxTokens: 32768,
    temperature: 0.25,
    reasoningEffort: 'high',
    reasoningBudgetTokens: 16384,
    callSite: 'user_feedback',
    matchId: args.matchId,
    turnNumber: args.turn,
  })

  const { scope, summary, proposals } = parseUserFeedbackResponse(res.content)
  const createdOrUpdated: LearnedLesson[] = []

  if (persist) {
    if (scope === 'global_lesson') {
      const mergedLessonIds = new Set<string>()
      for (const p of proposals) {
        const target = existing.find((lesson) =>
          lesson.id === p.mergeIntoId &&
          lesson.origin !== 'builtin' &&
          lesson.category === p.category &&
          !mergedLessonIds.has(lesson.id),
        )
        const saved = await upsertAutoLesson({
          ruleset: args.ruleset,
          origin: 'user_feedback',
          category: p.category,
          title: p.title,
          condition: p.condition,
          advice: p.advice,
          antiPattern: p.antiPattern,
          sourcePlanId: args.planId || '',
          mergeIntoId: target?.id,
          initialStatus: 'trial',
          initialConfidence: 0.72,
        })
        mergedLessonIds.add(saved.id)
        createdOrUpdated.push(saved)
      }
    }

    await pool.query(
      `INSERT INTO reflection_logs (match_id, trigger_kind, turn_range, plan_id, summary, lesson_ids)
       VALUES ($1,'user_feedback',$2,$3,$4,$5::jsonb)`,
      [
        args.matchId,
        `T${args.turn}`,
        args.planId ?? null,
        summary,
        JSON.stringify(createdOrUpdated.map((l) => l.id)),
      ],
    )
  }

  return {
    scope,
    summary,
    proposals,
    createdOrUpdated,
    turn: args.turn,
    planId: args.planId ?? null,
  }
}

// ---------------- Stage Macro Audit (Checkpoint Opportunity-Cost Reflection) ----------------

const MACRO_AUDIT_SYSTEM_PROMPT = `你是《文明 VI》AI「小文」的阶段宏观节奏审计官（Macro Audit）。
你收到的不是单回合事故，而是整段发育轨迹摘要：里程碑达成回合、每城生产流水、产值曲线、当前节奏缺口以及同存档对照数据。
很多对局没有大事故，但存在「慢性拖延 / 机会成本」：例如长期不挂神王错过万神殿、学院/圣地/商业中心/港口拖得很晚、空余商路不派商人、城市队列被粮仓水磨挤满、不及时铺城或切换古典政体。

任务：
1. 诊断本阶段最主要的 1~3 个节奏滞后或机会成本（严格基于输入事实，若整体节奏良好则如实说明，不要硬凑问题）。
2. 仅当确实存在可复用的宏观发育缺陷且现有经验尚未覆盖时，提炼 1~2 条结构化通用经验（否则 proposals 输出 []）。
3. 严禁写入具体坐标、单位 ID、城市名；仅在领袖/文明专属技巧时才填 leaders/civilizations。
4. 可用 condition 字段（按需填 1~4 个，禁止全空）：
   - 数字范围：min_turn, max_turn, min_cities, max_cities, min_defenders, max_defenders, max_campuses, max_holy_sites, max_commercials, max_specialty_districts
   - 布尔状态：has_threats, recently_threatened, has_builder, has_settler, needs_production, needs_research, needs_civic, has_surplus_luxury, needs_pantheon_faith, has_district_placement, has_unused_trade_route, can_upgrade_government
   - 字符串数组：victory_goals, leaders, civilizations
5. 可用 category：economy | expansion | production | diplomacy | tactical | execution

严格输出单个 JSON 对象：
{
  "root_cause": "本阶段整体发育节奏诊断（不超过 90 字）",
  "missed_opportunities": ["具体慢发育/机会成本 1", "具体慢发育/机会成本 2"],
  "proposals": [
    {
      "merge_into_id": null,
      "category": "production",
      "title": "简短标题（8-18字）",
      "condition": { "min_turn": 25, "max_campuses": 0, "has_district_placement": true, "recently_threatened": false },
      "advice": "具体可执行的宏观决策指导（30-120字）",
      "anti_pattern": "何时不适用或解除条件（15-60字）"
    }
  ]
}`

export interface MacroCheckpointDue {
  checkpointTurn: number
  isFinal: boolean
  marker: string
}

export function findDueMacroCheckpoint(args: {
  currentTurn: number
  speedFactor: number
  frameCount: number
  finished?: boolean
  auditedCheckpoints: Set<string>
}): MacroCheckpointDue | null {
  const { currentTurn, speedFactor, frameCount, finished, auditedCheckpoints } = args
  if (finished) {
    if (frameCount >= 3 && !auditedCheckpoints.has('CP_END')) {
      return { checkpointTurn: currentTurn, isFinal: true, marker: 'CP_END' }
    }
    return null
  }
  if (frameCount < 5) return null
  const checkpoints = macroCheckpointTurns(speedFactor)
  const eligible = checkpoints.filter((cp) => cp <= currentTurn)
  if (eligible.length === 0) return null
  const latestCp = eligible[eligible.length - 1]
  const marker = `CP${latestCp}`
  if (auditedCheckpoints.has(marker)) return null
  return { checkpointTurn: latestCp, isFinal: false, marker }
}

export interface PeerBestSnapshot {
  runIndex: number
  turn: number
  cities: number
  population: number
  science: number | null
  culture: number | null
  faithPerTurn: number | null
  goldPerTurn: number | null
  production: number
}

export interface StageMacroAuditDigest {
  stage: string
  turn_range: string
  identity: {
    leader: string
    civilization: string
    difficulty: string
    game_speed: string
    victory_goal: string
  }
  milestones: {
    city_2_turn: number | null
    city_3_turn: number | null
    city_4_turn: number | null
    pantheon_turn: number | null
    first_campus_turn: number | null
    first_holy_site_turn: number | null
    first_commercial_or_harbor_turn: number | null
    first_gov_plaza_turn: number | null
    classical_gov_turn: number | null
    first_trade_route_turn: number | null
  }
  trajectory: Array<{
    turn: number
    cities: number
    pop: number
    sci: number | null
    cul: number | null
    faith_pt: number | null
    gold_pt: number | null
    prod: number
    districts: number
    campuses: number
    holy_sites: number
    commercials: number
    trade: string
    city_health?: ReturnType<typeof metrics>['cityHealth']
  }>
  city_build_history: Array<{ city: string; pop: number; builds: string[] }>
  current_gaps: string[]
  current_opportunities: Array<{ city: string; item: string; priority: string; turns: number }>
  pantheon_state: {
    status: string
    faith: number | null
    faith_per_turn: number | null
    can_slot_god_king: boolean
  }
  peer_best_at_stage: PeerBestSnapshot | null
}

function collapseFramesByTurn(rows: Frame[]): Frame[] {
  const out: Frame[] = []
  for (const r of rows) {
    const prev = out.at(-1)
    if (
      prev &&
      prev.world.session === r.world.session &&
      prev.world.player === r.world.player &&
      prev.world.turn === r.world.turn
    ) {
      out[out.length - 1] = {
        ...r,
        submitted: [...prev.submitted, ...r.submitted],
        failures: [...prev.failures, ...r.failures],
      }
    } else {
      out.push(r)
    }
  }
  return out
}

export function buildMacroAuditDigest(args: {
  matchFrames: Frame[]
  victoryGoal: string
  checkpointTurn: number
  marker: string
  isFinal?: boolean
  peerBest?: PeerBestSnapshot | null
}): StageMacroAuditDigest {
  const timeline = collapseFramesByTurn(args.matchFrames)
  const latest = timeline.at(-1)
  const firstTurn = timeline[0]?.world.turn ?? 1
  const endTurn = latest?.world.turn ?? args.checkpointTurn

  const milestones: StageMacroAuditDigest['milestones'] = {
    city_2_turn: null,
    city_3_turn: null,
    city_4_turn: null,
    pantheon_turn: null,
    first_campus_turn: null,
    first_holy_site_turn: null,
    first_commercial_or_harbor_turn: null,
    first_gov_plaza_turn: null,
    classical_gov_turn: null,
    first_trade_route_turn: null,
  }

  const cityBuilds = new Map<string, { city: string; pop: number; builds: string[] }>()
  let pantheonChosen = false

  for (const f of timeline) {
    const w = f.world
    const t = w.turn
    const m = analyzeMacroState(macroInputFromWorld(w), {
      victoryGoal: args.victoryGoal,
      pantheonChosenInHistory: pantheonChosen,
    })

    if (f.submitted.some((s) => s.action_code === 'choose_pantheon')) {
      pantheonChosen = true
      if (milestones.pantheon_turn === null) milestones.pantheon_turn = t
    } else if (milestones.pantheon_turn === null && m.pantheon.status === 'founded') {
      milestones.pantheon_turn = t
    }
    if (milestones.city_2_turn === null && m.citiesCount >= 2) milestones.city_2_turn = t
    if (milestones.city_3_turn === null && m.citiesCount >= 3) milestones.city_3_turn = t
    if (milestones.city_4_turn === null && m.citiesCount >= 4) milestones.city_4_turn = t
    if (milestones.first_campus_turn === null && m.districts.campus > 0) milestones.first_campus_turn = t
    if (milestones.first_holy_site_turn === null && m.districts.holySite > 0) milestones.first_holy_site_turn = t
    if (milestones.first_commercial_or_harbor_turn === null && m.districts.commercial > 0) {
      milestones.first_commercial_or_harbor_turn = t
    }
    if (milestones.first_gov_plaza_turn === null && m.districts.governmentPlaza > 0) {
      milestones.first_gov_plaza_turn = t
    }
    if (
      milestones.classical_gov_turn === null &&
      m.government.current &&
      !m.government.isChiefdom
    ) {
      milestones.classical_gov_turn = t
    }
    if (milestones.first_trade_route_turn === null && m.trade.used > 0) {
      milestones.first_trade_route_turn = t
    }

    for (const c of Object.values(w.cities || {})) {
      const key = String(c.id)
      let rec = cityBuilds.get(key)
      if (!rec) {
        rec = { city: c.name || `城市#${c.id}`, pop: c.population, builds: [] }
        cityBuilds.set(key, rec)
      }
      rec.pop = c.population
      if (c.productionType) {
        const label = translateCode(c.productionType)
        if (rec.builds.at(-1) !== label) rec.builds.push(label)
      }
    }
  }

  // Sample up to 6 evenly spaced trajectory snapshots including first and latest
  const maxSamples = 6
  const sampledFrames: Frame[] = []
  if (timeline.length <= maxSamples) {
    sampledFrames.push(...timeline)
  } else {
    for (let i = 0; i < maxSamples; i++) {
      const idx = Math.round((i * (timeline.length - 1)) / (maxSamples - 1))
      const f = timeline[idx]
      if (f && sampledFrames.at(-1)?.world.turn !== f.world.turn) {
        sampledFrames.push(f)
      }
    }
  }

  const trajectory = sampledFrames.map((f) => {
    const m = metrics(f.world)
    return {
      turn: m.turn,
      cities: m.cities,
      pop: m.population,
      sci: m.science,
      cul: m.culture,
      faith_pt: m.faithPerTurn,
      gold_pt: m.income,
      prod: m.production,
      districts: m.districts,
      campuses: m.campuses,
      holy_sites: m.holySites,
      commercials: m.commercials,
      trade: `${m.tradeUsed}/${m.tradeCapacity}`,
      city_health:m.cityHealth,
    }
  })

  const latestMacro = latest
    ? analyzeMacroState(macroInputFromWorld(latest.world), {
        victoryGoal: args.victoryGoal,
        pantheonChosenInHistory: pantheonChosen,
      })
    : null
  const meta = latest?.world.matchMeta

  return {
    stage: args.isFinal ? `终局审计 (${args.marker})` : `阶段审计 (${args.marker})`,
    turn_range: `T${firstTurn}-T${endTurn} (${args.marker})`,
    identity: {
      leader: meta?.leader_name || meta?.leader_type || '未知领袖',
      civilization: meta?.civilization_name || meta?.civilization_type || '未知文明',
      difficulty: meta?.difficulty_name || '标准',
      game_speed: meta?.game_speed_name || '标准',
      victory_goal: args.victoryGoal || '科技胜利',
    },
    milestones,
    trajectory,
    city_build_history: Array.from(cityBuilds.values())
      .slice(0, 5)
      .map((r) => ({ city: r.city, pop: r.pop, builds: r.builds.slice(-6) })),
    current_gaps: latestMacro ? latestMacro.gaps.map((g) => g.summary) : [],
    current_opportunities: latestMacro
      ? latestMacro.districtOpportunities.slice(0, 4).map((d) => ({
          city: d.city_name,
          item: d.item_name,
          priority: d.priority,
          turns: d.turns,
        }))
      : [],
    pantheon_state: latestMacro
      ? {
          status: latestMacro.pantheon.status,
          faith: latestMacro.pantheon.faith,
          faith_per_turn: latestMacro.pantheon.faithPerTurn,
          can_slot_god_king: latestMacro.pantheon.canSlotGodKing,
        }
      : { status: 'unknown', faith: null, faith_per_turn: null, can_slot_god_king: false },
    peer_best_at_stage: args.peerBest ?? null,
  }
}

export function parseMacroAuditResponse(raw: string): {
  rootCause: string
  missedOpportunities: string[]
  proposals: ReflectionProposal[]
} {
  const parsed = extractJsonObject(raw) as {
    root_cause?: unknown
    missed_opportunities?: unknown[]
    proposals?: unknown[]
  } | null
  if (!parsed || typeof parsed !== 'object') {
    return {
      rootCause: '阶段宏观审计输出未能解析为合法 JSON',
      missedOpportunities: [],
      proposals: [],
    }
  }
  const missedOpportunities = Array.isArray(parsed.missed_opportunities)
    ? parsed.missed_opportunities
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 80))
        .slice(0, 4)
    : []
  const { rootCause, proposals } = parseReflectionResponse(
    JSON.stringify({ root_cause: parsed.root_cause, proposals: parsed.proposals }),
    2,
  )
  return { rootCause, missedOpportunities, proposals }
}

export async function getAuditedMacroCheckpoints(matchId: string): Promise<Set<string>> {
  const rows = await queryAll<{ turn_range: string }>(
    `SELECT turn_range FROM reflection_logs WHERE match_id = $1 AND trigger_kind = 'macro_audit'`,
    [matchId],
  )
  const out = new Set<string>()
  for (const r of rows) {
    const m = r.turn_range.match(/CP(?:\d+|_END)/g)
    if (m) {
      for (const token of m) out.add(token)
    }
  }
  return out
}

export async function findPeerBestAtTurn(matchId: string, targetTurn: number): Promise<PeerBestSnapshot | null> {
  const cur = await queryOne<{ experiment_group: string }>(
    `SELECT experiment_group FROM matches WHERE id = $1`,
    [matchId],
  )
  if (!cur?.experiment_group) return null

  const comparison = await buildExperimentComparison(matchId,cur.experiment_group)
  const current = comparison.runs.find(r=>r.matchId===matchId)
  const base = current?.series.find(p=>p.turn===targetTurn && p.hasSnapshot!==false)
  if (!current || !base) return null
  const profile=powerProfile([current.victoryGoal])
  const peers=comparison.runs.filter(r=>r.matchId!==matchId && r.sameSpawnAsBaseline && current.sameSpawnAsBaseline &&
    r.victoryGoal===current.victoryGoal).flatMap(r=>{
      const p=r.series.find(point=>point.turn===targetTurn && point.hasSnapshot!==false)
      const score=p?nationalPower(p,base,profile):null
      return p&&score!=null?[{r,p,score}]:[]
    }).sort((a,b)=>b.score-a.score)
  const best=peers[0]
  if(!best)return null
  return {runIndex:best.r.runIndex,turn:best.p.turn,cities:best.p.cities,population:best.p.population,
    science:best.p.science,culture:best.p.culture,faithPerTurn:best.p.faithPerTurn,
    goldPerTurn:best.p.goldPerTurn,production:best.p.production}

}

export interface StageMacroAuditResult {
  marker: string
  checkpointTurn: number
  turnRange: string
  rootCause: string
  missedOpportunities: string[]
  proposals: ReflectionProposal[]
  createdOrUpdated: LearnedLesson[]
  digest: StageMacroAuditDigest
}

export async function runStageMacroAudit(args: {
  matchId: string
  checkpointTurn: number
  marker: string
  isFinal?: boolean
  victoryGoal: string
  matchFrames: Frame[]
  existingLessons?: LearnedLesson[]
  peerBest?: PeerBestSnapshot | null
  completionFn?: CoachCompletionFn
  persist?: boolean
}): Promise<StageMacroAuditResult> {
  const persist = args.persist !== false
  const latest = args.matchFrames.at(-1)
  const ruleset = latest?.world.ruleset || 'RULESET_EXPANSION_2'
  const existing = args.existingLessons ?? (persist ? await listLessons(ruleset) : [])
  const peerBest =
    args.peerBest !== undefined
      ? args.peerBest
      : persist
        ? await findPeerBestAtTurn(args.matchId, args.checkpointTurn)
        : null
  const digest = buildMacroAuditDigest({
    matchFrames: args.matchFrames,
    victoryGoal: args.victoryGoal,
    checkpointTurn: args.checkpointTurn,
    marker: args.marker,
    isFinal: args.isFinal,
    peerBest,
  })
  const complete = args.completionFn ?? runCoachCompletion

  const payload = {
    audit: digest,
    existing_lessons: existing.slice(0, 12).map((l) => ({
      id: l.id,
      category: l.category,
      title: l.title,
      status: l.status,
      condition: l.condition,
      advice: l.advice,
    })),
  }

  const res = await complete({
    messages: [
      { role: 'system', content: MACRO_AUDIT_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload, null, 2) },
    ],
    maxTokens: 32768,
    temperature: 0.3,
    reasoningEffort: 'high',
    reasoningBudgetTokens: 16384,
    priority: 'checkpoint',
    callSite: 'macro_audit',
    matchId: args.matchId,
    turnNumber: args.checkpointTurn,
  })

  const { rootCause, missedOpportunities, proposals } = parseMacroAuditResponse(res.content)
  const createdOrUpdated: LearnedLesson[] = []
  const sourcePlanId = latest?.id || ''

  if (persist) {
    for (const p of proposals) {
      const saved = await upsertAutoLesson({
        ruleset,
        origin: 'auto_reflect',
        category: p.category,
        title: p.title,
        condition: p.condition,
        advice: p.advice,
        antiPattern: p.antiPattern,
        expectedOutcome: p.expectedOutcome,
        failureCondition: p.failureCondition,
        sourcePlanId,
        mergeIntoId: p.mergeIntoId,
        // Candidates remain isolated until they have independent evidence.
        // immediately on the next turn and are promoted/retired by real-match lifecycle tracking.
        initialStatus: 'candidate',
        initialConfidence: 0.62,
      })
      createdOrUpdated.push(saved)
    }

    const summaryText = missedOpportunities.length > 0
      ? `${rootCause}（机会成本：${missedOpportunities.join('；')}）`.slice(0, 240)
      : rootCause

    await pool.query(
      `INSERT INTO reflection_logs (match_id, trigger_kind, turn_range, plan_id, summary, lesson_ids)
       VALUES ($1,'macro_audit',$2,$3,$4,$5::jsonb)`,
      [
        args.matchId,
        digest.turn_range,
        sourcePlanId || null,
        summaryText,
        JSON.stringify(createdOrUpdated.map((l) => l.id)),
      ],
    )
  }

  return {
    marker: args.marker,
    checkpointTurn: args.checkpointTurn,
    turnRange: digest.turn_range,
    rootCause,
    missedOpportunities,
    proposals,
    createdOrUpdated,
    digest,
  }
}

const GEPA_SYSTEM_PROMPT = `你是《文明 VI》策略进化引擎（GEPA）。
你会收到一条基线经验（或一组帕累托前沿优势策略）以及历史失败/反例摘要。
请针对同一类决策问题，生成 **3 条彼此策略取向明显不同、可独立对照验证** 的候选经验变体：
- 变体 A：偏向稳健/安全/低风险（conservative）
- 变体 B：偏向激进/节奏/高收益（aggressive）
- 变体 C：偏向条件动态权衡（adaptive，例如同时考虑住房、宜居度、军事威胁或机会成本）

每条变体必须包含：
- category（tactical | economy | expansion | production | diplomacy | execution）
- title（8-20字，能体现与基线的策略区别）
- condition（1-4个精确条件字段，禁止全空）
- advice（30-120字，明确给出行动规则）
- anti_pattern（15-60字，何时不适用）
- expected_outcome（15-60字，预期改善的核心指标）
- failure_condition（15-60字，什么结果算证伪/回滚）

严格输出单个 JSON 对象：
{
  "rationale": "一句话说明本次多候选分叉的对比假设（不超过80字）",
  "variants": [
    {
      "category": "economy",
      "title": "...",
      "condition": { "min_turn": 10 },
      "advice": "...",
      "anti_pattern": "...",
      "expected_outcome": "...",
      "failure_condition": "..."
    }
  ]
}`

export function parseGepaResponse(raw: string, maxVariants = 3): {
  rationale: string
  variants: ReflectionProposal[]
} {
  const parsed = extractJsonObject(raw) as { rationale?: unknown; variants?: unknown[] } | null
  if (!parsed || typeof parsed !== 'object') {
    return { rationale: 'GEPA 输出未能解析为合法 JSON', variants: [] }
  }
  const rationale =
    typeof parsed.rationale === 'string' && parsed.rationale.trim()
      ? parsed.rationale.trim().slice(0, 160)
      : '生成多候选策略变体'
  const { proposals } = parseReflectionResponse(
    JSON.stringify({ root_cause: rationale, proposals: parsed.variants }),
    maxVariants,
  )
  return { rationale, variants: proposals }
}

export interface GepaEvolutionResult {
  rationale: string
  parentLessonId: string | null
  variants: ReflectionProposal[]
  createdCandidates: LearnedLesson[]
}

export async function evolveCandidateStrategies(args: {
  parentLesson: LearnedLesson
  paretoPeers?: Array<{ title: string; delta: number | null; incidentDelta: number | null; differences: Record<string, number | null> | null }>
  completionFn?: CoachCompletionFn
  persist?: boolean
}): Promise<GepaEvolutionResult> {
  const persist = args.persist !== false
  const complete = args.completionFn ?? runCoachCompletion
  const payload = {
    parent_lesson: {
      id: args.parentLesson.id,
      ruleset: args.parentLesson.ruleset,
      category: args.parentLesson.category,
      title: args.parentLesson.title,
      condition: args.parentLesson.condition,
      advice: args.parentLesson.advice,
      anti_pattern: args.parentLesson.antiPattern,
      expected_outcome: args.parentLesson.expectedOutcome ?? '',
      failure_condition: args.parentLesson.failureCondition ?? '',
      counter_examples: (args.parentLesson.counterExamples ?? []).slice(0, 6),
    },
    pareto_frontier_peers: (args.paretoPeers ?? []).slice(0, 6),
  }
  const res = await complete({
    messages: [
      { role: 'system', content: GEPA_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload, null, 2) },
    ],
    maxTokens: 32768,
    temperature: 0.55,
    reasoningEffort: 'high',
    reasoningBudgetTokens: 16384,
    callSite: 'gepa_evolve',
  })
  const { rationale, variants } = parseGepaResponse(res.content, 3)
  const createdCandidates: LearnedLesson[] = []
  if (persist) {
    for (const v of variants) {
      const saved = await upsertAutoLesson({
        ruleset: args.parentLesson.ruleset === 'ALL' ? 'ALL' : args.parentLesson.ruleset,
        origin: 'auto_reflect',
        category: v.category,
        title: v.title,
        condition: v.condition,
        advice: v.advice,
        antiPattern: v.antiPattern,
        expectedOutcome: v.expectedOutcome,
        failureCondition: v.failureCondition,
        sourcePlanId: args.parentLesson.sourcePlanIds[0] ?? '',
        mergeIntoId: args.parentLesson.id,
        initialStatus: 'candidate',
        initialConfidence: 0.5,
      })
      if (saved.id !== args.parentLesson.id) createdCandidates.push(saved)
    }
  }
  return {
    rationale,
    parentLessonId: args.parentLesson.id,
    variants,
    createdCandidates,
  }
}

export { gameSpeedFactor }
