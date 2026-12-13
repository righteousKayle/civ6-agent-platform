import { pool, queryAll, queryOne } from '../db.js'
import type { TurnEvaluation } from './evaluator.js'
import { getLessonById, type LearnedLesson, type LessonStats, type LessonStatus } from './lessonsStore.js'

export interface SettledApplicationInput {
  outcome: 'improved' | 'neutral' | 'regressed'
  scoreDelta: number
  turn: number
}

export function classifyApplicationOutcome(
  ev: TurnEvaluation,
  lessonCategory: string,
  baselineScore: number,
): { outcome: 'improved' | 'neutral' | 'regressed'; scoreDelta: number; detail: string } {
  const delta = Math.round((ev.overallScore - baselineScore) * 10) / 10
  const dimDeductions = ev.deductions.filter((d) => {
    if (lessonCategory === 'tactical') return d.dim === 'tactical'
    if (lessonCategory === 'economy') return d.dim === 'economy'
    if (lessonCategory === 'execution') return d.dim === 'execution'
    if (lessonCategory === 'expansion' || lessonCategory === 'production') {
      return d.dim === 'tempo' || d.dim === 'economy' || d.code === 'risk_production'
    }
    return false
  })

  if (ev.severeIncident) {
    return {
      outcome: 'regressed',
      scoreDelta: Math.min(-15, delta),
      detail: `命中后发生严重失误/扣分（综合 ${ev.overallScore}，基线 ${baselineScore}）`,
    }
  }
  if (delta <= -8) {
    return {
      outcome: 'regressed',
      scoreDelta: delta,
      detail: `命中后综合得分明显低于基线（${ev.overallScore} vs ${baselineScore}）`,
    }
  }
  if (delta >= 3 || (ev.overallScore >= 85 && dimDeductions.length === 0)) {
    return {
      outcome: 'improved',
      scoreDelta: Math.max(delta, ev.overallScore >= 85 ? 3 : delta),
      detail: `命中后表现稳健且优于基线（综合 ${ev.overallScore}，基线 ${baselineScore}）`,
    }
  }
  return {
    outcome: 'neutral',
    scoreDelta: delta,
    detail: `命中后表现持平（综合 ${ev.overallScore}，基线 ${baselineScore}）`,
  }
}

export function computeLifecycleTransition(
  lesson: Pick<LearnedLesson, 'origin' | 'status' | 'confidence' | 'stats'>,
  settledApps: SettledApplicationInput[],
): { nextStatus: LessonStatus; nextConfidence: number; nextStats: LessonStats } {
  const baseConf = lesson.origin === 'builtin' ? 0.85 : lesson.origin === 'user_feedback' ? 0.72 : 0.58
  let conf = baseConf
  let wins = 0
  let regressions = 0
  let deltaSum = 0
  let lastTurn = lesson.stats.lastAppliedTurn

  for (const app of settledApps) {
    deltaSum += app.scoreDelta
    if (lastTurn === undefined || app.turn > lastTurn) lastTurn = app.turn
    if (app.outcome === 'improved') {
      wins++
      conf += 0.07
    } else if (app.outcome === 'regressed') {
      regressions++
      conf -= 0.14
    } else {
      conf += 0.01
    }
  }
  conf = Math.round(Math.max(0.1, Math.min(0.98, conf)) * 100) / 100

  const nextStats: LessonStats = {
    ...lesson.stats,
    settled: settledApps.length,
    wins,
    regressions,
    avgDelta: settledApps.length > 0 ? Math.round((deltaSum / settledApps.length) * 10) / 10 : 0,
    lastAppliedTurn: lastTurn,
  }

  // Respect explicit human lock overrides
  if (lesson.status === 'locked_active' || lesson.status === 'locked_disabled') {
    return { nextStatus: lesson.status, nextConfidence: conf, nextStats }
  }

  let nextStatus: LessonStatus = lesson.status
  if (lesson.status === 'trial') {
    if ((settledApps.length >= 2 && regressions >= 2) || conf < 0.35) {
      nextStatus = 'retired'
    } else if (settledApps.length >= 3 && wins >= 2 && regressions <= 1 && conf >= 0.65) {
      nextStatus = 'active'
    }
  } else if (lesson.status === 'active' && lesson.origin !== 'builtin') {
    if (conf < 0.35 || (settledApps.length >= 4 && regressions > wins + 1)) {
      nextStatus = 'retired'
    }
  }

  return { nextStatus, nextConfidence: conf, nextStats }
}

export async function recordLessonApplications(args: {
  lessons: LearnedLesson[]
  planId: string
  matchId: string
  turn: number
}): Promise<void> {
  if (args.lessons.length === 0) return
  for (const lesson of args.lessons) {
    await pool.query(
      `INSERT INTO lesson_applications (lesson_id, plan_id, match_id, turn_number, status_at_apply)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (lesson_id, plan_id) DO NOTHING`,
      [lesson.id, args.planId, args.matchId, args.turn, lesson.status],
    )
    await pool.query(
      `UPDATE learned_lessons
       SET stats_json = jsonb_set(
             coalesce(stats_json, '{}'::jsonb),
             '{hits}',
             to_jsonb(coalesce((stats_json->>'hits')::int, 0) + 1)
           ),
           updated_at = NOW()
       WHERE id = $1`,
      [lesson.id],
    )
  }
}

export async function settleLessonApplications(matchId: string, ruleset: string): Promise<number> {
  const pending = await queryAll<{
    id: number
    lesson_id: string
    plan_id: string
    turn_number: number
    settled_horizon: number
    category: string
  }>(
    `SELECT a.id, a.lesson_id, a.plan_id, a.turn_number, a.settled_horizon, l.category
     FROM lesson_applications a
     JOIN learned_lessons l ON l.id = a.lesson_id
     WHERE a.match_id = $1 AND a.settled_horizon < 5`,
    [matchId],
  )
  if (pending.length === 0) return 0

  // Compute baseline overall score across this ruleset (excluding severe outliers or using median-like avg)
  const baselineRow = await queryOne<{ avg_score: number | null; cnt: number }>(
    `SELECT AVG(overall_score)::float AS avg_score, COUNT(*)::int AS cnt
     FROM turn_evaluations
     WHERE ruleset = $1 AND horizon_settled >= 1`,
    [ruleset],
  )
  const baselineScore =
    baselineRow && baselineRow.cnt >= 3 && baselineRow.avg_score !== null
      ? Math.round(baselineRow.avg_score * 10) / 10
      : 78

  const touchedLessonIds = new Set<string>()
  let settledCount = 0

  for (const app of pending) {
    const evRow = await queryOne<{
      plan_id: string
      match_id: string
      turn_number: number
      session: string
      ruleset: string
      overall_score: number
      execution_score: number
      tactical_score: number
      economy_score: number
      tempo_score: number | null
      horizon_settled: number
      severe_incident: boolean
      deductions_json: TurnEvaluation['deductions']
      metrics_json: TurnEvaluation['metrics']
    }>(`SELECT * FROM turn_evaluations WHERE plan_id = $1`, [app.plan_id])
    if (!evRow || evRow.horizon_settled < 1 || evRow.horizon_settled <= app.settled_horizon) {
      continue
    }

    const ev: TurnEvaluation = {
      planId: evRow.plan_id,
      matchId: evRow.match_id,
      turn: evRow.turn_number,
      session: evRow.session,
      ruleset: evRow.ruleset,
      overallScore: Number(evRow.overall_score),
      executionScore: Number(evRow.execution_score),
      tacticalScore: Number(evRow.tactical_score),
      economyScore: Number(evRow.economy_score),
      tempoScore: evRow.tempo_score == null ? null : Number(evRow.tempo_score),
      horizonSettled: evRow.horizon_settled,
      severeIncident: evRow.severe_incident,
      deductions: evRow.deductions_json || [],
      metrics: evRow.metrics_json,
    }
    const { outcome, scoreDelta, detail } = classifyApplicationOutcome(ev, app.category, baselineScore)
    await pool.query(
      `UPDATE lesson_applications
       SET settled_horizon = $2, outcome = $3, score_delta = $4, detail = $5
       WHERE id = $1`,
      [app.id, ev.horizonSettled, outcome, scoreDelta, detail],
    )
    touchedLessonIds.add(app.lesson_id)
    settledCount++
  }

  for (const lessonId of touchedLessonIds) {
    const lesson = await getLessonById(lessonId)
    if (!lesson) continue
    const apps = await queryAll<{
      outcome: 'improved' | 'neutral' | 'regressed'
      score_delta: number | null
      turn_number: number
    }>(
      `SELECT outcome, score_delta, turn_number
       FROM lesson_applications
       WHERE lesson_id = $1 AND outcome <> 'pending'
       ORDER BY created_at ASC`,
      [lessonId],
    )
    const { nextStatus, nextConfidence, nextStats } = computeLifecycleTransition(
      lesson,
      apps.map((a) => ({
        outcome: a.outcome,
        scoreDelta: Number(a.score_delta ?? 0),
        turn: a.turn_number,
      })),
    )
    await pool.query(
      `UPDATE learned_lessons
       SET status = $2, confidence = $3, stats_json = $4::jsonb, updated_at = NOW()
       WHERE id = $1`,
      [lessonId, nextStatus, nextConfidence, JSON.stringify(nextStats)],
    )
  }

  return settledCount
}
