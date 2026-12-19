import { pool, queryAll } from '../db.js'
import { EVALUATOR_VERSION, type TurnEvaluation } from './evaluator.js'
import { type LearnedLesson } from './lessonsStore.js'

export function classifyApplicationOutcome(
  ev: TurnEvaluation,
  _lessonCategory: string,
  baselineScore: number,
): { outcome: 'improved' | 'neutral' | 'regressed'; scoreDelta: number; detail: string } {
  const delta = Math.round((ev.overallScore - baselineScore) * 10) / 10
  if (ev.severeIncident || delta <= -8) {
    return { outcome: 'regressed', scoreDelta: delta, detail: `综合 ${ev.overallScore}，基线 ${baselineScore}；存在事故或退步` }
  }
  if (delta >= 3) {
    return { outcome: 'improved', scoreDelta: delta, detail: `综合 ${ev.overallScore}，基线 ${baselineScore}` }
  }
  return { outcome: 'neutral', scoreDelta: delta, detail: `综合 ${ev.overallScore}，基线 ${baselineScore}；差值未达改善阈值` }

}

export async function recordLessonApplications(args: {
  lessons: LearnedLesson[]
  planId: string
  matchId: string
  turn: number
}): Promise<void> {
  if (!args.lessons.length) return
  for (const lesson of args.lessons) {
    await pool.query(
      `WITH inserted AS (
         INSERT INTO lesson_applications (lesson_id, plan_id, match_id, turn_number, status_at_apply, lesson_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (lesson_id, plan_id) DO NOTHING RETURNING lesson_id
       )
       UPDATE learned_lessons l SET stats_json = jsonb_set(coalesce(stats_json, '{}'::jsonb), '{hits}',
         to_jsonb(coalesce((stats_json->>'hits')::int, 0) + 1)), updated_at=NOW()
       FROM inserted WHERE l.id=inserted.lesson_id AND NOT EXISTS(SELECT 1 FROM experiment_protocols p WHERE p.match_id=$3)`,
      [lesson.id, args.planId, args.matchId, args.turn, lesson.status, JSON.stringify(lesson)],
    )
  }
}

export function observationForLesson(ev: TurnEvaluation, category: string) {
  const now = ev.metrics.now
  const end = ev.horizonSettled === 15 ? ev.metrics.t15 : ev.horizonSettled === 5 ? ev.metrics.t5 : ev.metrics.t1
  if (!end) return null
  const change = (a: number | null | undefined, b: number | null | undefined) => a == null || b == null ? null : b - a
  const metrics = {
    tactical: { military: change(now.military, end.military), cities: change(now.cities, end.cities),
      settlers: change(now.settlers, end.settlers), builders: change(now.builders, end.builders) },
    execution: { score: ev.executionScore },
    economy: { income: change(now.income, end.income), gold: change(now.gold, end.gold),
      trade: change(now.tradeUsed, end.tradeUsed), production: change(now.production, end.production) },
    expansion: { cities: change(now.cities, end.cities), population: change(now.population, end.population) },
    production: { production: change(now.production, end.production), districts: change(now.districts, end.districts),
      science: change(now.science, end.science), culture: change(now.culture, end.culture) },
    diplomacy: { influence: change(now.diplomaticInfluence, end.diplomaticInfluence) },
  }
  return { category, changes: metrics[category as keyof typeof metrics] ?? {}, incidents: ev.deductions.filter(d => d.severity === 'severe') }
}

/** Store factual evidence at each available window. Only controlled experiment results can rewrite efficacy. */
export async function settleLessonApplications(matchId: string, _ruleset: string): Promise<number> {
  const samples = await queryAll<{
    id: number; horizon: number; evaluation_json: TurnEvaluation; category: string; snapshot: LearnedLesson | null
    confirmed_steps: Array<{ stepId: string; actionCode: string; parameters: Record<string, unknown> }>
  }>(
    `SELECT a.id,h.horizon,COALESCE(h.latest_json,h.evaluation_json) AS evaluation_json,l.category,a.lesson_snapshot AS snapshot,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('stepId',x.step_id,'actionCode',x.action_code,'parameters',x.parameters_json)
                          ORDER BY x.step_index)
         FROM jsonb_array_elements(p.steps_json) s JOIN action_executions x
           ON x.plan_id=p.id AND x.step_id=s->>'step_id' AND x.expected_session=p.session
         WHERE s->'lesson_ids' ? a.lesson_id AND x.status='confirmed'
       ),'[]'::jsonb) AS confirmed_steps
     FROM lesson_applications a JOIN decision_plans p ON p.id=a.plan_id
     JOIN learned_lessons l ON l.id=a.lesson_id
     JOIN evaluation_history h ON h.plan_id=a.plan_id AND h.evaluator_version=$2 AND h.horizon IN (1,5,15)
     WHERE a.match_id=$1`, [matchId, EVALUATOR_VERSION])
  if (!samples.length) return 0
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    let written = 0
    for (const sample of samples) {
      const observed = sample.snapshot != null && sample.confirmed_steps.length > 0
      const evidence = observationForLesson(sample.evaluation_json, sample.snapshot?.category || sample.category)
      const result = await client.query(
        `INSERT INTO lesson_outcomes(application_id,evaluator_version,horizon,confirmed_steps,evidence_json,outcome)
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6)
         ON CONFLICT(application_id,evaluator_version,horizon) DO UPDATE SET
           confirmed_steps=EXCLUDED.confirmed_steps,evidence_json=EXCLUDED.evidence_json,outcome=EXCLUDED.outcome
         WHERE lesson_outcomes.outcome IN ('unverified','observed') AND
           (lesson_outcomes.confirmed_steps IS DISTINCT FROM EXCLUDED.confirmed_steps OR
            lesson_outcomes.evidence_json IS DISTINCT FROM EXCLUDED.evidence_json OR lesson_outcomes.outcome <> EXCLUDED.outcome)`,
        [sample.id,EVALUATOR_VERSION,sample.horizon,JSON.stringify(sample.confirmed_steps),
          JSON.stringify({ ...evidence, lesson: sample.snapshot, control: null }), observed ? 'observed' : 'unverified'])
      written += result.rowCount ?? 0
    }
    // Legacy improvements remain in the original table. New applications receive a maturity marker only.
    await client.query(
      `UPDATE lesson_applications a SET settled_horizon=g.horizon,
       outcome='neutral',score_delta=NULL,detail='已达到观察窗口，等待独立对照'
       FROM (SELECT application_id,max(horizon) horizon FROM lesson_outcomes
             WHERE evaluator_version=$2 AND outcome='observed' GROUP BY application_id) g
       WHERE a.id=g.application_id AND a.match_id=$1 AND a.lesson_snapshot IS NOT NULL
         AND a.settled_horizon < g.horizon`, [matchId,EVALUATOR_VERSION])
    await client.query('COMMIT')
    return written
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function lessonEvidenceSummary() {
  return queryAll<{
    lessonId: string; horizon: number; opportunities: number; confirmed: number; independentMatches: number
  }>(
    `SELECT a.lesson_id AS "lessonId",o.horizon,
     count(DISTINCT (a.match_id,a.turn_number))::int AS opportunities,
     count(DISTINCT (a.match_id,a.turn_number)) FILTER(WHERE o.outcome='observed')::int AS confirmed,
     count(DISTINCT a.match_id) FILTER(WHERE o.outcome='observed')::int AS "independentMatches"
     FROM lesson_outcomes o JOIN lesson_applications a ON a.id=o.application_id
     WHERE o.evaluator_version=$1 GROUP BY a.lesson_id,o.horizon ORDER BY a.lesson_id,o.horizon`, [EVALUATOR_VERSION])
}
