import { createHash } from 'node:crypto'
import { frozenProtocol, modelIdentity, promoteControlledLessons } from "./experimentProtocol.js"
import { extractJsonObject, isLocalModelBusy, streamLocalChatCompletion } from '../agent/llmClient.js'
import type { TurnPlanningInput } from '../agent/turnAdvisor.js'
import { buildTurnPayloadFromLive } from '../bridge/snapshotMapper.js'
import { CONFIG } from '../config.js'
import { pool, queryAll, queryOne } from '../db.js'
import { runCoachCompletion, type CoachCompletionFn } from './coachClient.js'
import { EVALUATOR_VERSION, loadMatchEvaluations, persistTurnEvaluations, type TurnEvaluation } from './evaluator.js'
import {
  appendLessonCounterExample,
  getLessonById,
  listLessons,
  lessonFingerprint,
  matchLessonCondition,
  type LearnedLesson,
  type LessonStatus,
} from './lessonsStore.js'
import { settleLessonApplications } from './lifecycle.js'
import { reviewedPlan } from './planning.js'
import { memory, metrics, risks, VERSION, type Frame, type Step } from './policy.js'
import {
  distillUserFeedback,
  findDueMacroCheckpoint,
  gameSpeedFactor,
  getAuditedMacroCheckpoints,
  getReflectedPlanIds,
  pickReflectionTargets,
  reflectOnEvaluation,
  runStageMacroAudit,
  type MacroCheckpointDue,
  type StageMacroAuditResult,
} from './reflector.js'
import { restoreInspect, type WorldState } from '../domain/world.js'
import { evaluationFrames, frames, selectStrategies, turns, type Strategy } from './review.js'

const BLIND_JUDGE_SYSTEM_PROMPT = `你是《文明 VI》客观盲评裁判（Blind Judge）。
你会看到一个真实对局回合的局势快照、事后已知问题说明，以及两个匿名候选方案：方案 A 和方案 B。
注意：A 和 B 的顺序已随机打乱，你不知道哪个是旧方案、哪个是新方案。

请严格按照以下标准比较 A 和 B：
1. 安全性优先：避免无谓损失高价值单位（开拓者、建造者、唯一守军）或城市。
2. 合法与完整：是否处理了必做项（外交弹窗、空科技/市政/生产、空政策槽），是否没有无效空转。
3. 战略效率与发育节奏：在满足安全前提下，哪一方对长期发育节奏（万神殿信仰来源、尽早拍下学院/圣地/商业中心/港口锁锤、补齐商路、铺城与古典政体切换）和玩家胜利目标贡献更大。

严格输出单个 JSON 对象：
{
  "winner": "A" | "B" | "tie",
  "reason": "不超过 70 字的客观对比理由"
}`

export interface BlindJudgeResult {
  winner: 'proposed' | 'baseline' | 'tie'
  reason: string
  swapped: boolean
}

export async function blindJudgePlans(args: {
  worldSummary: Record<string, unknown>
  deductions: TurnEvaluation['deductions']
  baseline: { summary: string; steps: Step[]; highRisks: number }
  proposed: { summary: string; steps: Step[]; highRisks: number }
  swapOrder?: boolean
  completionFn?: CoachCompletionFn
}): Promise<BlindJudgeResult> {
  const swapped = args.swapOrder ?? Math.random() < 0.5
  const optionA = swapped ? args.proposed : args.baseline
  const optionB = swapped ? args.baseline : args.proposed
  const complete = args.completionFn ?? runCoachCompletion

  const baseArgs = {
    messages: [
      { role: 'system' as const, content: BLIND_JUDGE_SYSTEM_PROMPT },
      {
        role: 'user' as const,
        content: JSON.stringify({
          world_summary: args.worldSummary,
          observed_issues: args.deductions.slice(0, 6),
          option_A: {
            summary: optionA.summary,
            steps: optionA.steps,
            high_risk_count: optionA.highRisks,
          },
          option_B: {
            summary: optionB.summary,
            steps: optionB.steps,
            high_risk_count: optionB.highRisks,
          },
        }),
      },
    ],
    maxTokens: 32768,
    temperature: 0.2,
    reasoningEffort: 'high' as const,
    reasoningBudgetTokens: 16384,
    callSite: 'blind_judge',
  }

  let res = await complete(baseArgs)
  if (res.truncated) {
    res = await complete({
      ...baseArgs,
      maxTokens: 65536,
      reasoningBudgetTokens: 16384,
      callSite: 'blind_judge_retry',
      messages: [
        ...baseArgs.messages,
        { role: 'user', content: '上次输出未完整结束。请精简思考，直接返回合法 JSON：{"winner":"A"|"B"|"tie","reason":"..."}。' },
      ],
    })
  }

  const parsed = res.truncated ? null : (extractJsonObject(res.content) as { winner?: unknown; reason?: unknown } | null)
  const rawWinner = parsed?.winner === 'A' || parsed?.winner === 'B' || parsed?.winner === 'tie' ? parsed.winner : 'tie'
  const reason = typeof parsed?.reason === 'string' ? parsed.reason.trim().slice(0, 160) : '裁判未给出明确倾向'

  let winner: 'proposed' | 'baseline' | 'tie' = 'tie'
  if (rawWinner === 'A') winner = swapped ? 'proposed' : 'baseline'
  else if (rawWinner === 'B') winner = swapped ? 'baseline' : 'proposed'

  return { winner, reason, swapped }
}

export interface GateSampleDetail {
  planId: string
  matchId: string
  independent?: boolean
  judgeInconclusive?:boolean
  turn: number
  kind: 'pain' | 'anchor'
  baselineSummary: string
  proposedSummary: string
  baselineHighRisks: number
  proposedHighRisks: number
  parseFailed: boolean
  judgeWinner: 'proposed' | 'baseline' | 'tie'
  judgeReason: string
  passed: boolean
}

export interface AutoGateOutcome {
  lessonId: string
  verdict: 'pass' | 'fail' | 'inconclusive'
  nextStatus: LessonStatus
  summary: string
  painTested: number
  painImproved: number
  anchorTested: number
  anchorRegressed: number
  details: GateSampleDetail[]
}

export function decideGateVerdict(details: GateSampleDetail[]): {
  verdict: 'pass' | 'fail' | 'inconclusive'
  painTested: number
  painImproved: number
  anchorTested: number
  anchorRegressed: number
  summary: string
} {
  const pains = details.filter((d) => d.kind === 'pain')
  const anchors = details.filter((d) => d.kind === 'anchor')
  const painTested = pains.length
  const anchorTested = anchors.length

  if (painTested === 0 || anchorTested === 0 || !pains.some(p => p.independent) || !anchors.some(p => p.independent)) {
    return {
      verdict: 'inconclusive',
      painTested,
      painImproved: 0,
      anchorTested,
      anchorRegressed: 0,
      summary: '缺少独立开局的适用或回归样本，保留待检状态',
    }
  }

  const anyParseFail = details.some((d) => d.parseFailed)
  const anyNewHighRisk = details.some((d) => d.proposedHighRisks > d.baselineHighRisks)
  const painImproved = pains.filter(
    (d) =>
      !d.parseFailed &&
      d.proposedHighRisks <= d.baselineHighRisks &&
      (d.proposedHighRisks < d.baselineHighRisks || d.judgeWinner === 'proposed'),
  ).length
  const anchorRegressed = anchors.filter(
    (d) =>
      d.parseFailed ||
      d.proposedHighRisks > d.baselineHighRisks ||
      d.judgeWinner === 'baseline',
  ).length

  if (anyParseFail || anyNewHighRisk || anchorRegressed > 0 || !pains.some(d => d.independent && d.passed) || pains.some(d => d.judgeWinner === 'baseline')) {
    return {
      verdict: 'fail',
      painTested,
      painImproved,
      anchorTested,
      anchorRegressed,
      summary: `门禁未通过：痛点改善 ${painImproved}/${painTested}，锚点退步 ${anchorRegressed}/${anchorTested}${anyParseFail ? '，出现解析失败' : ''}${anyNewHighRisk ? '，引入新高于基线的风险' : ''}`,
    }
  }

  if (details.some(d=>d.judgeInconclusive && d.proposedHighRisks===d.baselineHighRisks)) {
    return {verdict:'inconclusive',painTested,painImproved,anchorTested,anchorRegressed,
      summary:'裁判正反顺序结论不一致，保留待检状态'}
  }
  return {
    verdict: 'pass',
    painTested,
    painImproved,
    anchorTested,
    anchorRegressed,
    summary: `门禁通过：痛点改善 ${painImproved}/${painTested}，锚点退步 ${anchorRegressed}/${anchorTested}，自动进入灰度试用`,
  }
}

/**
 * Pure fail-fast predicate strictly equivalent to `decideGateVerdict`:
 * once at least one independent pain and one independent anchor have been evaluated,
 * any fatal failure (parse failure, newly introduced high risk, or baseline winning)
 * mathematically guarantees a final `'fail'` verdict regardless of remaining samples.
 */
export function shouldShortCircuitGateFail(details: GateSampleDetail[]): boolean {
  const hasIndependentPain = details.some((d) => d.kind === 'pain' && d.independent)
  const hasIndependentAnchor = details.some((d) => d.kind === 'anchor' && d.independent)
  if (!hasIndependentPain || !hasIndependentAnchor) return false
  return details.some(
    (d) =>
      d.parseFailed ||
      d.proposedHighRisks > d.baselineHighRisks ||
      d.judgeWinner === 'baseline',
  )
}

/**
 * Order gate samples so one independent pain and one independent anchor are evaluated first,
 * allowing `shouldShortCircuitGateFail` to stop as early as possible without changing verdicts.
 */
export function orderGateSamplesForFailFast<T extends { kind: 'pain' | 'anchor'; independent: boolean }>(
  samples: T[],
): T[] {
  const firstPainIdx = samples.findIndex((s) => s.kind === 'pain' && s.independent)
  const firstAnchorIdx = samples.findIndex((s) => s.kind === 'anchor' && s.independent)
  if (firstPainIdx < 0 || firstAnchorIdx < 0) return samples
  const lead = [samples[firstPainIdx], samples[firstAnchorIdx]]
  const rest = samples.filter((_, i) => i !== firstPainIdx && i !== firstAnchorIdx)
  return [...lead, ...rest]
}

async function replayPlanWithCandidateLesson(
  matchId: string,
  planId: string,
  lesson: LearnedLesson,
  completionFn?: TurnPlanningInput['completionFn'],
) {
  const rows = await frames(matchId)
  const index = rows.findIndex((r) => r.id === planId)
  const f = rows[index]
  if (!f?.steps.length) return null
  const w = f.world
  const config = await queryOne<
    TurnPlanningInput['config'] & { load_all_strategies: boolean; disabled_strategy_ids: string[] }
  >('SELECT * FROM match_configs WHERE match_id = $1', [matchId])
  if (!config) return null
  config.victory_goal = f.previous?.victory || config.victory_goal

  const inspect = restoreInspect(w)
  const payload = buildTurnPayloadFromLive(
    {
      host: w.host,
      connection: 'connected',
      game: {
        session: w.session,
        player: w.player,
        turn: w.turn,
        ruleset: w.ruleset,
        units: w.units,
        cities: Object.values(w.cities),
      },
    },
    inspect,
  )
  const m = memory(w, turns(rows.slice(0, index)), config.victory_goal)
  const strategies = config.load_all_strategies
    ? selectStrategies(
        await queryAll<Strategy>(
          'SELECT id,title,category,trigger_condition,steps,abandon_condition,confidence,priority FROM strategies WHERE enabled AND ruleset=$1 AND NOT (id=ANY($2::text[])) ORDER BY priority DESC,id',
          [w.ruleset, config.disabled_strategy_ids],
        ),
        w,
        m,
      )
    : []

  const baseLessons = (await listLessons(w.ruleset))
    .filter(l => l.id !== lesson.id && (l.status === 'active' || l.status === 'locked_active'))
    .filter(l => matchLessonCondition(l.condition, w, m, config.victory_goal).matched)
    .slice(0, Math.max(0, CONFIG.turnLessonLimit - 1))
    .map(l => ({ rule:l.id,title:l.title,category:l.category,advice:l.advice,exit:l.antiPattern,samples:l.stats.settled }))
  const candidate = { rule:lesson.id,title:lesson.title,category:lesson.category,advice:lesson.advice,exit:lesson.antiPattern,samples:lesson.stats.settled }
  const matching = matchLessonCondition(lesson.condition, w, m, config.victory_goal).matched
  if (!matching) {
    return null
  }
  const plan = (lessons: typeof baseLessons, strategySelection?: TurnPlanningInput['strategySelection']) =>
    reviewedPlan(w, {
      inspect,
      units: payload.units,
      cities: payload.cities,
      config: { ...config, action_mode: 'advise_only' },
      strategies,
      strategySelection,
      learning: { memory: m, lessons },
      userInstruction: f.instruction || undefined,
      completionFn: completionFn ?? ((args) => streamLocalChatCompletion({ ...args, priority: 'background' })),
    })
  const { advice: baseline } = await plan(baseLessons)
  // Reuse strategy_selection from baseline: baseline and proposed share the exact same world & strategy catalog.
  const { advice: proposed } = await plan([...baseLessons, candidate], baseline.strategy_selection)
  const summarize = (advice: typeof baseline) => ({
    summary:advice.turn_summary,
    steps:advice.unit_final_actions.map(({action_code,parameters,reason}) => ({action_code,parameters,reason})),
    highRisks:risks(w,advice.unit_final_actions,m).filter(r=>r.high).length,
  })
  return { frame:f,memory:m,matching,parseFailed:baseline.parse_failed || proposed.parse_failed,
    baseline:summarize(baseline),proposed:summarize(proposed) }

}

export const INCONCLUSIVE_GATE_COOLDOWN_MS = 10 * 60 * 1000

export function isCandidateEligibleForAutoGate(
  lesson: Pick<LearnedLesson, 'status' | 'stats'>,
  currentWatermark: string,
  nowMs = Date.now(),
): boolean {
  if (lesson.status !== 'candidate') return false
  if (lesson.stats.lastGateVerdict !== 'inconclusive') return true
  if (lesson.stats.lastGateEvalWatermark && lesson.stats.lastGateEvalWatermark === currentWatermark) {
    return false
  }
  const lastGateMs = lesson.stats.lastGateAt ? Date.parse(lesson.stats.lastGateAt) : Number.NaN
  if (Number.isFinite(lastGateMs) && nowMs - lastGateMs < INCONCLUSIVE_GATE_COOLDOWN_MS) {
    return false
  }
  return true
}

export function pickAutoGateCandidates(
  lessons: LearnedLesson[],
  currentWatermark: string | ((ruleset: string) => string),
  maxGates: number,
  nowMs = Date.now(),
): LearnedLesson[] {
  if (maxGates <= 0) return []
  const resolveWatermark =
    typeof currentWatermark === 'function' ? currentWatermark : () => currentWatermark
  return lessons
    .filter((l) => isCandidateEligibleForAutoGate(l, resolveWatermark(l.ruleset), nowMs))
    .sort((a, b) => {
      const aTime = a.stats.lastGateAt ? Date.parse(a.stats.lastGateAt) : 0
      const bTime = b.stats.lastGateAt ? Date.parse(b.stats.lastGateAt) : 0
      if (aTime !== bTime) return aTime - bTime
      return (a.stats.gateRuns || 0) - (b.stats.gateRuns || 0)
    })
    .slice(0, maxGates)
}

async function getReplayableEvalWatermark(ruleset: string): Promise<string> {
  // Key on distinct replayable openings (matching runAutoGateForLesson's eligibility query)
  // so advancing turns on the same opening never re-trigger inconclusive gate runs.
  const row = await queryOne<{ opening_count: number; opening_hash: string }>(
    `WITH eligible AS (
       SELECT DISTINCT COALESCE(NULLIF(m.save_identity,''),NULLIF(m.experiment_group,''),NULLIF(m.spawn_fingerprint,''),m.id) AS opening
       FROM turn_evaluations e
       JOIN decision_plans p ON p.id = e.plan_id
       JOIN matches m ON m.id = e.match_id
       WHERE ($1 = 'ALL' OR e.ruleset = $1)
         AND e.evaluator_version = $2
         AND e.horizon_settled >= 1
         AND p.action_mode <> 'advise_only'
         AND jsonb_array_length(p.steps_json) > 0
     )
     SELECT COUNT(*)::int AS opening_count,
            COALESCE(md5(string_agg(opening, ',' ORDER BY opening)), '') AS opening_hash
     FROM eligible`,
    [ruleset, EVALUATOR_VERSION],
  )
  return `openings:${row?.opening_count ?? 0}:${row?.opening_hash ?? ''}`
}

const activeGateIds = new Set<string>()

export async function runAutoGateForLesson(
  lessonId: string,
  options: {
    planCompletionFn?: TurnPlanningInput['completionFn']
    judgeCompletionFn?: CoachCompletionFn
    maxPainSamples?: number
    maxAnchorSamples?: number
  } = {},
): Promise<AutoGateOutcome | null> {
  const lesson = await getLessonById(lessonId)
  if (!lesson) return null
  if (['locked_active','locked_disabled','gating'].includes(lesson.status)) return null

  const evalWatermark = await getReplayableEvalWatermark(lesson.ruleset)
  const claimed=await pool.query(`UPDATE learned_lessons SET status = 'gating', updated_at = NOW() WHERE id = $1 AND status=$2`,[lesson.id,lesson.status])
  if(!claimed.rowCount)return null
  activeGateIds.add(lesson.id)

  try {
    const maxPain = options.maxPainSamples ?? 3
    const maxAnchor = options.maxAnchorSamples ?? 2

    const frameCache = new Map<string, Frame[]>()

    async function getFramesCached(mid: string) {
      if (!frameCache.has(mid)) frameCache.set(mid, await frames(mid))
      return frameCache.get(mid)!
    }

    const rows = await queryAll<{
      plan_id:string; match_id:string; turn_number:number; overall_score:number;
      deductions_json:TurnEvaluation['deductions']; opening:string
    }>(
      `SELECT e.plan_id,e.match_id,e.turn_number,e.overall_score,e.deductions_json,
        COALESCE(NULLIF(m.save_identity,''),NULLIF(m.experiment_group,''),NULLIF(m.spawn_fingerprint,''),m.id) opening
       FROM turn_evaluations e JOIN decision_plans p ON p.id=e.plan_id JOIN matches m ON m.id=e.match_id
       WHERE ($1='ALL' OR e.ruleset=$1) AND e.evaluator_version=$2 AND e.horizon_settled>=1
         AND p.action_mode<>'advise_only' AND jsonb_array_length(p.steps_json)>0
       ORDER BY e.overall_score,e.turn_number,e.plan_id`,[lesson.ruleset,EVALUATOR_VERSION])
    const sourceOpenings = new Set(rows.filter(r=>lesson.sourcePlanIds.includes(r.plan_id)).map(r=>r.opening))
    // Include reflection logs with no plan ID (stage audits or feedback).
    const origins = await queryAll<{ opening:string }>(
      `SELECT DISTINCT COALESCE(NULLIF(m.save_identity,''),NULLIF(m.experiment_group,''),NULLIF(m.spawn_fingerprint,''),m.id) opening
       FROM reflection_logs r JOIN matches m ON m.id=r.match_id WHERE r.lesson_ids ? $1`,[lesson.id])
    for (const o of origins) sourceOpenings.add(o.opening)
    type Sample = { planId:string;matchId:string;kind:'pain'|'anchor';deductions:TurnEvaluation['deductions'];independent:boolean;opening:string }
    const samples:Sample[]=[]
    const used = new Set<string>()
    const candidates: Array<{ row: typeof rows[number]; matched:boolean; independent:boolean }> = []
    for (const row of rows) {
      const history=await getFramesCached(row.match_id)
      const idx=history.findIndex(f=>f.id===row.plan_id)
      if(idx<0)continue
      const f=history[idx], goal=f.previous?.victory || ''
      const m=memory(f.world,turns(history.slice(0,idx)),goal)
      const matched=matchLessonCondition(lesson.condition,f.world,m,goal).matched
      candidates.push({row,matched,independent:!sourceOpenings.has(row.opening)})
    }
    const add = (c:typeof candidates[number],kind:Sample['kind']) => {
      const key=JSON.stringify([c.row.opening,kind])
      if(used.has(key))return
      used.add(key)
      samples.push({planId:c.row.plan_id,matchId:c.row.match_id,kind,deductions:c.row.deductions_json,
        independent:c.independent,opening:c.row.opening})
    }
    for (const c of candidates.filter(c=>c.independent&&c.matched)) {
      if(samples.filter(s=>s.kind==='pain').length>=maxPain)break
      add(c,'pain')
    }
    // High scoring applicable examples are the primary regression anchors.
    for(const c of [...candidates].reverse().filter(c=>c.independent&&c.matched&&c.row.overall_score>=82)) {
      if(samples.filter(s=>s.kind==='anchor').length>=maxAnchor)break
      if(samples.some(s=>s.planId===c.row.plan_id))continue
      add(c,'anchor')
    }
    const heldOut = samples.some(s=>s.kind==='pain'&&s.independent) && samples.some(s=>s.kind==='anchor'&&s.independent)
    const orderedSamples = orderGateSamplesForFailFast(samples)
    // Evaluation is staged by sample, and survives a server restart between model windows.
    const runKey = createHash('sha256').update(JSON.stringify([modelIdentity(), lessonFingerprint(lesson), evalWatermark,
      orderedSamples.map(s => [s.planId, s.kind, s.independent, s.deductions]),
      (await listLessons(lesson.ruleset)).filter(l => l.status === 'active' || l.status === 'locked_active').map(lessonFingerprint),
    ])).digest('hex')
    const saved = await queryOne<{ details_json: GateSampleDetail[] }>(
      'SELECT details_json FROM auto_gate_progress WHERE lesson_id=$1 AND run_key=$2', [lesson.id, runKey])
    const details: GateSampleDetail[] = saved?.details_json || []
    if(heldOut && !shouldShortCircuitGateFail(details)) for (const s of orderedSamples) {
      if (details.some(d => d.planId === s.planId && d.kind === s.kind)) continue
      const rep = await replayPlanWithCandidateLesson(s.matchId,s.planId,lesson,options.planCompletionFn)
      if (!rep || !rep.matching) continue
      let judge:BlindJudgeResult={winner:'tie',reason:'解析失败',swapped:false}
      if(!rep.parseFailed) {
        if (rep.proposed.highRisks > rep.baseline.highRisks) {
          // Introducing a new high risk deterministically fails `decideGateVerdict`; skip redundant blind judge calls.
          judge = { winner: 'baseline', reason: '新方案引入高于基线的高危风险', swapped: false }
        } else {
          const args = {
            worldSummary:{ turn:rep.frame.world.turn,metrics:metrics(rep.frame.world),goal:rep.memory.goal,
              visible_hostiles:rep.frame.world.visibleHostiles },
            deductions:s.deductions, baseline:rep.baseline,proposed:rep.proposed,completionFn:options.judgeCompletionFn,
          }
          const first=await blindJudgePlans({...args,swapOrder:false})
          const second=await blindJudgePlans({...args,swapOrder:true})
          judge=first.winner===second.winner ? first : {winner:'tie',reason:'互换顺序后裁判结论不一致',swapped:false}
        }
      }
      const passed=!rep.parseFailed&&rep.proposed.highRisks<=rep.baseline.highRisks&&
        (s.kind==='pain' ? rep.proposed.highRisks<rep.baseline.highRisks||judge.winner==='proposed' : judge.winner!=='baseline')
      details.push({planId:s.planId,matchId:s.matchId,independent:s.independent,turn:rep.frame.world.turn,
        kind:s.kind,baselineSummary:rep.baseline.summary,proposedSummary:rep.proposed.summary,
        baselineHighRisks:rep.baseline.highRisks,proposedHighRisks:rep.proposed.highRisks,
        parseFailed:rep.parseFailed,judgeWinner:judge.winner,judgeInconclusive:judge.reason==='互换顺序后裁判结论不一致',judgeReason:judge.reason,passed})
      await pool.query(`INSERT INTO auto_gate_progress(lesson_id,run_key,details_json) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(lesson_id) DO UPDATE SET run_key=EXCLUDED.run_key,details_json=EXCLUDED.details_json,updated_at=NOW()`,
        [lesson.id, runKey, JSON.stringify(details)])
      if (shouldShortCircuitGateFail(details)) break
    }
    const decision = decideGateVerdict(details)
    const gateRuns = lesson.stats.gateRuns + 1
    const gatePasses = lesson.stats.gatePasses + (decision.verdict === 'pass' ? 1 : 0)

    let nextStatus: LessonStatus = lesson.status
    let nextConfidence = lesson.confidence
    if (decision.verdict === 'pass') {
      nextStatus = 'trial'
      nextConfidence = Math.max(lesson.confidence, 0.58)
    } else if (decision.verdict === 'fail') {
      nextStatus = 'retired'
      nextConfidence = Math.min(lesson.confidence, 0.35)
    } else {
      nextStatus = 'candidate'
    }

    await pool.query(
      `INSERT INTO auto_gate_runs (
         lesson_id, ruleset, verdict, summary, pain_tested, pain_improved, anchor_tested, anchor_regressed, details_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [
        lesson.id,
        lesson.ruleset,
        decision.verdict,
        decision.summary,
        decision.painTested,
        decision.painImproved,
        decision.anchorTested,
        decision.anchorRegressed,
        JSON.stringify(details),
      ],
    )

    if (decision.verdict === 'fail') {
      const failed = details.find((d) => !d.passed || d.judgeWinner === 'baseline' || d.proposedHighRisks > d.baselineHighRisks)
      await appendLessonCounterExample(lesson.id, {
        matchId: failed?.matchId,
        turn: failed?.turn,
        source: 'auto_gate',
        reason: failed ? `${failed.kind === 'anchor' ? '锚点回归' : '痛点未改善'}：${failed.judgeReason}` : decision.summary,
      })
    }
    await pool.query(
      `UPDATE learned_lessons
       SET status = $2,
           confidence = $3,
           stats_json = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1 AND status='gating'`,
      [
        lesson.id,
        nextStatus,
        nextConfidence,
        JSON.stringify({
          ...lesson.stats,
          gateRuns,
          gatePasses,
          lastGateAt: new Date().toISOString(),
          lastGateVerdict: decision.verdict,
          lastGateEvalWatermark: evalWatermark,
        }),
      ],
    )

    await pool.query('DELETE FROM auto_gate_progress WHERE lesson_id=$1', [lesson.id])
    return {
      lessonId: lesson.id,
      verdict: decision.verdict,
      nextStatus,
      summary: decision.summary,
      painTested: decision.painTested,
      painImproved: decision.painImproved,
      anchorTested: decision.anchorTested,
      anchorRegressed: decision.anchorRegressed,
      details,
    }
  } catch (err) {
    await pool
      .query(`UPDATE learned_lessons SET status = $2, updated_at = NOW() WHERE id = $1 AND status = 'gating'`, [
        lesson.id,
        lesson.status,
      ])
      .catch(() => {})
    throw err
  } finally {
    activeGateIds.delete(lesson.id)
  }
}

// ---------------- Idle-Aware Autonomous Background Worker ----------------

export interface AutonomousWorkerStatus {
  enabled: boolean
  running: boolean
  currentTask: string
  lastRunAt: string | null
  lastSummary: string
  lastError: string
}

let liveBusyCheck: () => boolean = () => false
let liveRunCheck: () => boolean = () => false
let turnUpdatedNotifier: (matchId: string, turnNumber: number) => void = () => {}
let workerRunning = false
let pendingMatchIds = new Set<string>()
let workerStatus: AutonomousWorkerStatus = {
  enabled: CONFIG.autoLearnEnabled,
  running: false,
  currentTask: '',
  lastRunAt: null,
  lastSummary: '等待触发自动复盘与门禁',
  lastError: '',
}

export function registerLiveBusyChecker(fn: () => boolean): void {
  liveBusyCheck = fn
}

export function registerLiveRunChecker(fn: () => boolean): void {
  liveRunCheck = fn
}

export function registerTurnUpdatedNotifier(fn: (matchId: string, turnNumber: number) => void): void {
  turnUpdatedNotifier = fn
}

async function appendFeedbackReceiptToTurnChain(
  matchId: string,
  turnNumber: number,
  res: { scope: 'one_off' | 'global_lesson'; summary: string; createdOrUpdated: LearnedLesson[] },
): Promise<void> {
  const row = await queryOne<{ thinking_chain_json: Array<Record<string, unknown>> }>(
    `SELECT thinking_chain_json FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNumber],
  )
  if (!row) return
  const chain = Array.isArray(row.thinking_chain_json) ? [...row.thinking_chain_json] : []
  const titles = res.createdOrUpdated.map((l) => `「${l.title}」`).join('、')
  chain.push({
    id: `distill-${Date.now()}`,
    role: 'tool_call',
    tool_name: 'distill_user_feedback',
    status: 'ok',
    summary:
      res.createdOrUpdated.length > 0
        ? `经验归纳完成：已自动沉淀为全对局经验（灰度试用）${titles} — ${res.summary}`
        : `经验归纳完成：${res.summary}（未写入长期经验库）`,
    payload: {
      scope: res.scope,
      summary: res.summary,
      lessons: res.createdOrUpdated.map((l) => ({
        id: l.id,
        title: l.title,
        status: l.status,
        condition: l.condition,
        advice: l.advice,
      })),
    },
  })
  await pool.query(
    `UPDATE match_turns SET thinking_chain_json = $3::jsonb WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNumber, JSON.stringify(chain)],
  )
  turnUpdatedNotifier(matchId, turnNumber)
}

async function appendMacroAuditReceiptToTurnChain(
  matchId: string,
  turnNumber: number,
  audit: StageMacroAuditResult,
): Promise<void> {
  const titles = audit.createdOrUpdated.map((l) => `「${l.title}」`).join('、')
  const entry = {
    id: `macro-audit-${audit.marker}-${Date.now()}`,
    role: 'tool_call',
    tool_name: 'stage_macro_audit',
    status: audit.missedOpportunities.length > 0 ? 'warning' : 'ok',
    summary:
      audit.createdOrUpdated.length > 0
        ? `阶段宏观审计 ${audit.turnRange} 完成：沉淀 ${titles} — ${audit.rootCause}`
        : `阶段宏观审计 ${audit.turnRange} 完成：${audit.rootCause}`,
    payload: {
      marker: audit.marker,
      turn_range: audit.turnRange,
      root_cause: audit.rootCause,
      missed_opportunities: audit.missedOpportunities,
      milestones: audit.digest.milestones,
      lessons: audit.createdOrUpdated.map((l) => ({
        id: l.id,
        title: l.title,
        status: l.status,
        condition: l.condition,
        advice: l.advice,
      })),
    },
  }
  const result = await pool.query(
    `UPDATE match_turns SET thinking_chain_json = thinking_chain_json || $3::jsonb
     WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNumber, JSON.stringify([entry])],
  )
  if (result.rowCount) turnUpdatedNotifier(matchId, turnNumber)
}

const activeMacroAudits = new Set<string>()

/**
 * Checks and runs a due stage audit. The idle worker can catch up previously
 * deferred checkpoints, while non-adaptive runs may still await it inline.
 */
export async function runPendingStageMacroAuditIfDue(
  matchId: string,
  options: {
    currentWorld?: WorldState | null
    preloadedFrames?: Frame[]
    victoryGoal?: string
    finished?: boolean
    force?: boolean
    onStageStart?: (due: MacroCheckpointDue) => void
  } = {},
): Promise<StageMacroAuditResult | null> {
  if (!CONFIG.autoLearnEnabled || await frozenProtocol(matchId)) return null
  if (activeMacroAudits.has(matchId)) return null

  const audited = await getAuditedMacroCheckpoints(matchId)
  if (!options.force && options.currentWorld) {
    // Fast pre-check before querying full match frame history: if this turn has no unaudited checkpoint, skip DB load.
    const preDue = findDueMacroCheckpoint({
      currentTurn: options.currentWorld.turn,
      speedFactor: gameSpeedFactor(options.currentWorld.matchMeta),
      frameCount: Number.MAX_SAFE_INTEGER,
      finished: Boolean(options.finished ?? options.currentWorld.finished),
      auditedCheckpoints: audited,
    })
    if (!preDue) return null
  }

  const rows = options.preloadedFrames ?? (options.currentWorld ? await frames(matchId) : await evaluationFrames(matchId))
  const latestWorld = options.currentWorld ?? rows.at(-1)?.world
  if (!latestWorld) return null

  const matchFrames: Frame[] = options.currentWorld
    ? [
        ...rows,
        {
          id: '',
          matchId,
          world: options.currentWorld,
          summary: '',
          model: '',
          instruction: '',
          steps: [],
          submitted: [],
          failures: [],
          duration: null,
          version: VERSION,
          applied: [],
        },
      ]
    : rows

  const sf = gameSpeedFactor(latestWorld.matchMeta)
  const due = options.force
    ? {
        checkpointTurn: latestWorld.turn,
        isFinal: Boolean(options.finished),
        marker: options.finished ? 'CP_END' : `CP${latestWorld.turn}`,
      }
    : findDueMacroCheckpoint({
        currentTurn: latestWorld.turn,
        speedFactor: sf,
        frameCount: matchFrames.length,
        finished: Boolean(options.finished ?? latestWorld.finished),
        auditedCheckpoints: audited,
      })
  if (!due) return null
  // When the idle worker catches up a missed checkpoint, keep its input and
  // receipt anchored to that checkpoint rather than letting future turns leak in.
  const checkpointFrames = matchFrames.filter((f) =>
    f.world.session === latestWorld.session && f.world.player === latestWorld.player &&
    f.world.host === latestWorld.host && f.world.ruleset === latestWorld.ruleset &&
    f.world.turn <= due.checkpointTurn
  )
  if (!checkpointFrames.length) return null

  activeMacroAudits.add(matchId)
  try {
    options.onStageStart?.(due)
    let victoryGoal = options.victoryGoal
    if (!victoryGoal) {
      const cfgRow = await queryOne<{ victory_goal: string }>(
        `SELECT victory_goal FROM match_configs WHERE match_id = $1`,
        [matchId],
      )
      victoryGoal = cfgRow?.victory_goal || '科技胜利'
    }

    workerStatus.currentTask = `阶段宏观审计 ${due.marker}（T${latestWorld.turn}，等待小模型完成）`
    const result = await runStageMacroAudit({
      matchId,
      checkpointTurn: due.checkpointTurn,
      marker: due.marker,
      isFinal: due.isFinal,
      victoryGoal,
      matchFrames: checkpointFrames,
      priority: options.currentWorld ? 'checkpoint' : 'background',
    })

    await appendMacroAuditReceiptToTurnChain(matchId, due.checkpointTurn, result)
    workerStatus.lastRunAt = new Date().toISOString()
    workerStatus.lastSummary = `阶段宏观审计 ${result.turnRange}：${result.rootCause}`
    workerStatus.lastError = ''
    return result
  } catch (err) {
    workerStatus.lastError = err instanceof Error ? err.message : String(err)
    console.error('[auto-learn] stage macro audit error:', workerStatus.lastError)
    return null
  } finally {
    if (workerStatus.currentTask.startsWith('阶段宏观审计')) {
      workerStatus.currentTask = ''
    }
    activeMacroAudits.delete(matchId)
  }
}

export function getAutonomousWorkerStatus(): AutonomousWorkerStatus {
  return { ...workerStatus, enabled: CONFIG.autoLearnEnabled }
}

async function waitUntilIdle(maxWaitMs = 120000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (!liveBusyCheck() && !isLocalModelBusy()) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return !liveBusyCheck() && !isLocalModelBusy()
}

export async function runAutonomousLearningCycle(
  matchId: string,
  options: { skipIdleWait?: boolean; maxReflections?: number; maxGates?: number } = {},
): Promise<{
  evaluated: number
  settledApps: number
  reflections: number
  gated: number
  deferred: boolean
  summary: string
}> {
  // Recover any lessons left stuck in 'gating' after an unexpected server restart (>10 min old)
  await pool.query(
    `UPDATE learned_lessons
     SET status = 'candidate', updated_at = NOW()
     WHERE status = 'gating' AND updated_at < NOW() - INTERVAL '10 minutes' AND NOT (id=ANY($1::text[]))`,
    [Array.from(activeGateIds)],
  )

  const rows = await evaluationFrames(matchId)
  const live = liveRunCheck()
  const evals = live ? (await loadMatchEvaluations(matchId)).filter(e => e.version === EVALUATOR_VERSION) : await persistTurnEvaluations(matchId, rows)
  const ruleset = rows.at(-1)?.world.ruleset || 'RULESET_EXPANSION_2'
  const settledApps = live ? 0 : await settleLessonApplications(matchId, ruleset)

  let reflections = 0
  let gated = 0
  let deferred = false

  if (CONFIG.autoLearnEnabled && !(await frozenProtocol(matchId))) {
    // 0. Drain any persisted chat-mode player feedback first (zero chance of drop across restarts)
    reflections += await drainPersistentChatFeedback(options.skipIdleWait)

    const reflectedIds = await getReflectedPlanIds(matchId)

    // 1. Prioritize distilling explicit player feedback / corrections into global cross-match lessons
    const feedbackFrames = rows.filter((r) => r.id && r.instruction.trim().length > 0 && !reflectedIds.has(r.id))
    for (const f of feedbackFrames.slice(0, options.maxReflections ?? 2)) {
      if (!options.skipIdleWait && !(await waitUntilIdle(120000))) {
        deferred = true
        break
      }
      const idx = rows.findIndex((r) => r.id === f.id)
      const prevSameTurn =
        idx > 0 &&
        rows[idx - 1].world.turn === f.world.turn &&
        rows[idx - 1].world.session === f.world.session
          ? rows[idx - 1]
          : null
      workerStatus.currentTask = `归纳玩家 T${f.world.turn} 意见为全局经验`
      const distilled = await distillUserFeedback({
        matchId,
        ruleset: f.world.ruleset,
        turn: f.world.turn,
        planId: f.id,
        userFeedback: f.instruction,
        world: f.world,
        beforePlan: prevSameTurn ? { summary: prevSameTurn.summary, steps: prevSameTurn.steps } : null,
        afterPlan: { summary: f.summary, steps: f.steps },
      })
      await appendFeedbackReceiptToTurnChain(matchId, f.world.turn, distilled)
      reflectedIds.add(f.id)
      reflections++
    }

    // 1.5. Stage audits produce candidate lessons, so do not reserve the
    // single local model during a running automatic game.
    const lastWorld = rows.at(-1)?.world
    if (lastWorld) {
      const audited = await getAuditedMacroCheckpoints(matchId)
      const checkpoint = findDueMacroCheckpoint({
        currentTurn: lastWorld.turn, speedFactor: gameSpeedFactor(lastWorld.matchMeta),
        frameCount: rows.length, finished: lastWorld.finished, auditedCheckpoints: audited,
      })
      if (checkpoint) {
        if (options.skipIdleWait || await waitUntilIdle(120000)) {
          const macroAuditRes = await runPendingStageMacroAuditIfDue(matchId, { preloadedFrames: rows })
          if (macroAuditRes) {
            reflections++
            audited.add(macroAuditRes.marker)
            if (findDueMacroCheckpoint({
              currentTurn: lastWorld.turn, speedFactor: gameSpeedFactor(lastWorld.matchMeta),
              frameCount: rows.length, finished: lastWorld.finished, auditedCheckpoints: audited,
            })) deferred = true
          }
        } else {
          deferred = true
        }
      }
    }

    // 2. Run automatic low-score / severe-incident / milestone reflection
    const targets = pickReflectionTargets(evals, reflectedIds, {
      maxTargets: options.maxReflections ?? 1,
    })

    for (const target of targets) {
      if (!options.skipIdleWait && !(await waitUntilIdle(120000))) {
        deferred = true
        break
      }
      const f = rows.find((r) => r.id === target.eval.planId)
      if (!f) continue
      workerStatus.currentTask = `自动复盘 T${target.eval.turn}（得分 ${target.eval.overallScore}）`
      await reflectOnEvaluation({
        matchId,
        frame: f,
        evaluation: target.eval,
        triggerKind: target.triggerKind,
      })
      reflections++
    }

    // Run auto-gate for up to maxGates eligible candidate lessons in this ruleset
    const allLessons = await listLessons(ruleset)
    const watermarkByRuleset = new Map<string, string>()
    for (const l of allLessons) {
      if (l.status === 'candidate' && !watermarkByRuleset.has(l.ruleset)) {
        watermarkByRuleset.set(l.ruleset, await getReplayableEvalWatermark(l.ruleset))
      }
    }
    const candidates = pickAutoGateCandidates(
      allLessons,
      (rs) => watermarkByRuleset.get(rs) ?? '',
      options.maxGates ?? 1,
    )
    for (const cand of candidates) {
      if (!options.skipIdleWait && !(await waitUntilIdle(120000))) {
        deferred = true
        break
      }
      workerStatus.currentTask = `自动门禁验证「${cand.title}」`
      await runAutoGateForLesson(cand.id)
      gated++
    }
  }

  if (CONFIG.autoLearnEnabled && await frozenProtocol(matchId)) await promoteControlledLessons()
  const summary = `评估 ${evals.length} 回合 · 结算 ${settledApps} 条应用 · 自动复盘 ${reflections} 次 · 门禁验证 ${gated} 条${deferred ? '（部分任务等待空闲重试）' : ''}`
  workerStatus.lastRunAt = new Date().toISOString()
  workerStatus.lastSummary = summary
  workerStatus.lastError = ''
  return { evaluated: evals.length, settledApps, reflections, gated, deferred, summary }
}

export function scheduleChatFeedbackDistillation(item: {
  matchId: string
  ruleset: string
  turn: number
  message: string
}): void {
  if (!CONFIG.autoLearnEnabled) return
  void pool
    .query(
      `INSERT INTO user_feedback_queue (match_id, ruleset, turn_number, message, status)
       VALUES ($1,$2,$3,$4,'pending')`,
      [item.matchId, item.ruleset, item.turn, item.message],
    )
    .then(() => scheduleAutonomousLearning(item.matchId))
    .catch((err) => {
      console.error('[auto-learn] failed to enqueue chat feedback:', err)
    })
}

async function drainPersistentChatFeedback(skipIdleWait = false): Promise<number> {
  const pending = await queryAll<{
    id: number
    match_id: string
    ruleset: string
    turn_number: number
    message: string
  }>(
    `SELECT id, match_id, ruleset, turn_number, message
     FROM user_feedback_queue
     WHERE status = 'pending' AND NOT EXISTS (SELECT 1 FROM experiment_protocols p WHERE p.match_id=user_feedback_queue.match_id)
     ORDER BY created_at ASC
     LIMIT 3`,
  )
  let processed = 0
  for (const fb of pending) {
    if (!skipIdleWait && !(await waitUntilIdle(120000))) break
    try {
      workerStatus.currentTask = `归纳玩家 T${fb.turn_number} 聊天意见为全局经验`
      const obsRow = await queryOne<{ world_json: import('../domain/world.js').WorldState }>(
        `SELECT world_json FROM observations WHERE match_id = $1 AND turn_number = $2 ORDER BY observed_at DESC LIMIT 1`,
        [fb.match_id, fb.turn_number],
      )
      const planRow = await queryOne<{ id: string; summary: string; steps_json: Step[] }>(
        `SELECT id, summary, steps_json FROM decision_plans WHERE match_id = $1 AND turn_number = $2 ORDER BY revision DESC LIMIT 1`,
        [fb.match_id, fb.turn_number],
      )
      const res = await distillUserFeedback({
        matchId: fb.match_id,
        ruleset: fb.ruleset,
        turn: fb.turn_number,
        planId: null,
        userFeedback: fb.message,
        world: obsRow?.world_json ?? null,
        beforePlan: planRow ? { summary: planRow.summary, steps: planRow.steps_json } : null,
        afterPlan: null,
      })
      await pool.query(
        `UPDATE user_feedback_queue SET status = 'processed', processed_at = NOW() WHERE id = $1`,
        [fb.id],
      )
      await appendFeedbackReceiptToTurnChain(fb.match_id, fb.turn_number, res)
      workerStatus.lastRunAt = new Date().toISOString()
      workerStatus.lastSummary = `玩家意见归纳：${res.summary}`
      workerStatus.lastError = ''
      processed++
    } catch (err) {
      await pool.query(
        `UPDATE user_feedback_queue SET status = 'failed', processed_at = NOW() WHERE id = $1`,
        [fb.id],
      )
      workerStatus.lastError = err instanceof Error ? err.message : String(err)
      console.error('[auto-learn] chat feedback distill error:', workerStatus.lastError)
    }
  }
  return processed
}

async function drainPendingWork(): Promise<void> {
  await drainPersistentChatFeedback()
  while (pendingMatchIds.size > 0) {
    const nextId = pendingMatchIds.values().next().value as string
    pendingMatchIds.delete(nextId)
    try {
      const res = await runAutonomousLearningCycle(nextId)
      if (res.deferred) {
        setTimeout(() => scheduleAutonomousLearning(nextId), 30000)
      }
    } catch (err) {
      workerStatus.lastError = err instanceof Error ? err.message : String(err)
      console.error('[auto-learn] cycle error:', workerStatus.lastError)
    }
    await drainPersistentChatFeedback()
  }
}

export function scheduleAutonomousLearning(matchId: string): void {
  if (!CONFIG.autoLearnEnabled) return
  pendingMatchIds.add(matchId)
  if (workerRunning) return

  workerRunning = true
  workerStatus.running = true
  void (async () => {
    try {
      await drainPendingWork()
    } finally {
      workerRunning = false
      workerStatus.running = false
      workerStatus.currentTask = ''
    }
  })()
}

let sweeperTimer: NodeJS.Timeout | null = null

// Periodic DB-driven sweeper: guarantees no player feedback, low-score turn, or candidate lesson
// is ever dropped across continuous auto-mode runs or server restarts.
export function startAutonomousIdleSweeper(intervalMs = 60000): void {
  if (!CONFIG.autoLearnEnabled || sweeperTimer) return
  sweeperTimer = setInterval(() => {
    if (workerRunning || liveBusyCheck() || isLocalModelBusy()) return
    void (async () => {
      try {
        const legacy = await queryOne<{match_id:string}>(
          `SELECT e.match_id FROM turn_evaluations e JOIN decision_plans p ON p.id=e.plan_id
           JOIN observations o ON o.id=p.observation_id AND o.quality='trusted'
           WHERE e.evaluator_version<>$1
           ORDER BY e.updated_at ASC LIMIT 1`,[EVALUATOR_VERSION])
        if (legacy && !liveRunCheck()) {
          const oldRows = await evaluationFrames(legacy.match_id)
          if (oldRows.length) {
            await persistTurnEvaluations(legacy.match_id,oldRows)
            await settleLessonApplications(legacy.match_id,oldRows.at(-1)!.world.ruleset)
          }
        }
        const pendingChat = await queryOne<{ match_id: string }>(
          `SELECT match_id FROM user_feedback_queue q WHERE status = 'pending'
           AND NOT EXISTS(SELECT 1 FROM experiment_protocols p WHERE p.match_id=q.match_id)
           ORDER BY created_at ASC LIMIT 1`,
        )
        if (pendingChat) {
          scheduleAutonomousLearning(pendingChat.match_id)
          return
        }
        const unreflectedFeedback = await queryOne<{ match_id: string }>(
          `SELECT p.match_id
           FROM decision_plans p
           LEFT JOIN reflection_logs r ON r.plan_id = p.id
           WHERE p.user_instruction <> '' AND r.id IS NULL
             AND NOT EXISTS(SELECT 1 FROM experiment_protocols x WHERE x.match_id=p.match_id)
           ORDER BY p.created_at DESC
           LIMIT 1`,
        )
        if (unreflectedFeedback) {
          scheduleAutonomousLearning(unreflectedFeedback.match_id)
          return
        }
        // Recover deferred adaptive checkpoints after a server restart even if
        // there is no pending feedback or lesson candidate to wake the worker.
        if (!liveRunCheck()) {
          const matches = await queryAll<{
            id: string
            world_json: WorldState
            frame_count: number
          }>(
            `SELECT m.id, o.world_json,
               (SELECT count(*)::int FROM decision_plans p
                WHERE p.match_id=m.id AND p.session=o.session) AS frame_count
             FROM matches m JOIN match_configs c ON c.match_id=m.id
             JOIN LATERAL (
               SELECT world_json, session FROM observations
               WHERE match_id=m.id AND quality='trusted'
               ORDER BY observed_at DESC LIMIT 1
             ) o ON true
             WHERE c.thinking_intensity='adaptive'
               AND NOT EXISTS (SELECT 1 FROM experiment_protocols p WHERE p.match_id=m.id)
             ORDER BY m.updated_at DESC`,
          )
          for (const match of matches) {
            const w = match.world_json
            const due = findDueMacroCheckpoint({
              currentTurn: w.turn, speedFactor: gameSpeedFactor(w.matchMeta),
              frameCount: match.frame_count, finished: w.finished,
              auditedCheckpoints: await getAuditedMacroCheckpoints(match.id),
            })
            if (due && !liveRunCheck()) {
              scheduleAutonomousLearning(match.id)
              return
            }
          }
        }
        const pendingCandidates = await queryAll<{
          ruleset: string
          status: LessonStatus
          stats_json: Partial<import('./lessonsStore.js').LessonStats> | null
        }>(
          `SELECT ruleset, status, stats_json FROM learned_lessons
           WHERE status = 'candidate' OR (status = 'gating' AND updated_at < NOW() - INTERVAL '10 minutes')
           ORDER BY updated_at ASC`,
        )
        let hasEligibleCandidate = false
        const watermarkByRuleset = new Map<string, string>()
        const nowMs = Date.now()
        for (const row of pendingCandidates) {
          if (row.status === 'gating') {
            hasEligibleCandidate = true
            break
          }
          let watermark = watermarkByRuleset.get(row.ruleset)
          if (watermark === undefined) {
            watermark = await getReplayableEvalWatermark(row.ruleset)
            watermarkByRuleset.set(row.ruleset, watermark)
          }
          const stats = {
            hits: 0,
            settled: 0,
            wins: 0,
            regressions: 0,
            avgDelta: 0,
            gateRuns: 0,
            gatePasses: 0,
            ...(row.stats_json || {}),
          }
          if (isCandidateEligibleForAutoGate({ status: row.status, stats }, watermark, nowMs)) {
            hasEligibleCandidate = true
            break
          }
        }
        if (hasEligibleCandidate) {
          const latestMatch = await queryOne<{ id: string }>(
            `SELECT id FROM matches m WHERE NOT EXISTS(SELECT 1 FROM experiment_protocols p WHERE p.match_id=m.id) ORDER BY updated_at DESC LIMIT 1`,
          )
          if (latestMatch) {
            scheduleAutonomousLearning(latestMatch.id)
          }
        }
      } catch (err) {
        console.error('[auto-learn] idle sweeper error:', err)
      }
    })()
  }, intervalMs)
  sweeperTimer.unref()
}

export async function listAutoGateRuns(ruleset?: string | null, limit = 30) {
  const filter = (ruleset || '').trim()
  if (filter && filter !== 'ALL') {
    return queryAll<{
      id: number
      lesson_id: string
      lesson_title: string
      lesson_status: string
      lesson_origin: string
      ruleset: string
      verdict: string
      summary: string
      pain_tested: number
      pain_improved: number
      anchor_tested: number
      anchor_regressed: number
      details_json: GateSampleDetail[]
      created_at: string
    }>(
      `SELECT g.id, g.lesson_id, l.title AS lesson_title, l.status AS lesson_status,
              l.origin AS lesson_origin, g.ruleset, g.verdict, g.summary,
              g.pain_tested, g.pain_improved, g.anchor_tested, g.anchor_regressed,
              g.details_json, g.created_at
       FROM auto_gate_runs g
       JOIN learned_lessons l ON l.id = g.lesson_id
       WHERE g.ruleset IN ($1, 'ALL')
       ORDER BY g.id DESC
       LIMIT $2`,
      [filter, limit],
    )
  }
  return queryAll<{
    id: number
    lesson_id: string
    lesson_title: string
    lesson_status: string
    lesson_origin: string
    ruleset: string
    verdict: string
    summary: string
    pain_tested: number
    pain_improved: number
    anchor_tested: number
    anchor_regressed: number
    details_json: GateSampleDetail[]
    created_at: string
  }>(
    `SELECT g.id, g.lesson_id, l.title AS lesson_title, l.status AS lesson_status,
            l.origin AS lesson_origin, g.ruleset, g.verdict, g.summary,
            g.pain_tested, g.pain_improved, g.anchor_tested, g.anchor_regressed,
            g.details_json, g.created_at
     FROM auto_gate_runs g
     JOIN learned_lessons l ON l.id = g.lesson_id
     ORDER BY g.id DESC
     LIMIT $1`,
    [limit],
  )
}
