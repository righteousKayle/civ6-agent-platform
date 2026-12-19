-- Run on the Xiaowen PostgreSQL database in a fresh session. Aggregate only.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '20s';

SELECT to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS shanghai_time,
       count(*) AS games, count(*) FILTER (WHERE status = 'ongoing') AS ongoing,
       count(DISTINCT nullif(experiment_group, '')) AS groups, max(current_turn) AS furthest,
       count(DISTINCT leader) AS leaders, count(DISTINCT difficulty) AS difficulties,
       count(DISTINCT ruleset) AS rulesets, count(DISTINCT game_speed) AS speeds,
       (SELECT count(*) FROM match_turns) AS snapshots
FROM matches;

-- A plan is not a turn. Inspect ties among the rows the experiment query can pick.
WITH ranked AS (
  SELECT *, dense_rank() OVER (PARTITION BY match_id, turn_number ORDER BY updated_at DESC) AS recency
  FROM turn_evaluations
), turns AS (
  SELECT match_id, turn_number, count(*) AS n,
         count(DISTINCT overall_score) FILTER (WHERE recency = 1) AS scores,
         count(DISTINCT severe_incident) FILTER (WHERE recency = 1) AS incident_flags
  FROM ranked GROUP BY 1, 2
)
SELECT sum(n) AS plans, count(*) AS turns, count(*) FILTER (WHERE n > 1) AS multi,
       count(*) FILTER (WHERE scores > 1) AS conflicting_scores,
       count(*) FILTER (WHERE incident_flags > 1) AS conflicting_incidents
FROM turns;

SELECT horizon_settled, count(*) AS plans, round(avg(overall_score)::numeric, 2) AS mean_score,
       count(*) FILTER (WHERE overall_score >= 85) AS high,
       count(*) FILTER (WHERE economy_score = 100) AS full_economy,
       count(*) FILTER (WHERE severe_incident) AS incidents,
       count(*) FILTER (WHERE severe_incident AND overall_score >= 85) AS high_despite_incident
FROM turn_evaluations GROUP BY 1 ORDER BY 1;

-- Read the original score pair from the application log, not a subsequently rewritten evaluation.
-- Track format coverage. For newer plans join the cited step itself to confirmation evidence.
WITH apps AS (
  SELECT a.*, e.horizon_settled, p.learning_json ? 'providedLessons' AS has_trace,
         regexp_match(a.detail, '综合 ([0-9.]+)，基线 ([0-9.]+)') AS pair,
         EXISTS (
           SELECT 1 FROM jsonb_array_elements(p.steps_json) s
           JOIN action_executions x ON x.plan_id = p.id AND x.step_id = s->>'step_id'
           WHERE s->'lesson_ids' ? a.lesson_id AND x.status = 'confirmed'
         ) AS confirmed
  FROM lesson_applications a LEFT JOIN decision_plans p ON p.id = a.plan_id
  LEFT JOIN turn_evaluations e ON e.plan_id = a.plan_id
)
SELECT CASE WHEN grouping(has_trace) = 1 THEN 'all' WHEN has_trace THEN 'traced' ELSE 'legacy' END AS cohort,
       count(*) AS applications, count(DISTINCT plan_id) AS plans,
       count(DISTINCT (match_id, turn_number, lesson_id)) AS lesson_turns,
       count(*) FILTER (WHERE outcome = 'improved') AS improved,
       count(*) FILTER (WHERE outcome = 'improved' AND pair IS NOT NULL) AS parsed,
       count(*) FILTER (WHERE outcome = 'improved' AND pair[1]::numeric < pair[2]::numeric) AS below_baseline,
       count(*) FILTER (WHERE outcome = 'improved' AND has_trace AND NOT confirmed) AS traced_win_without_confirmation,
       count(*) FILTER (WHERE horizon_settled = 15) AS plan_at_15,
       count(*) FILTER (WHERE horizon_settled = 15 AND settled_horizon = 5) AS stuck_at_5
FROM apps GROUP BY GROUPING SETS ((has_trace), ()) ORDER BY 1;

SELECT verdict, count(*) AS gate_runs, count(DISTINCT lesson_id) AS lessons,
       count(*) FILTER (WHERE pain_tested = 0) AS no_pain
FROM auto_gate_runs GROUP BY 1 ORDER BY 1;

SELECT count(*) AS city_snapshots, count(*) FILTER (WHERE c->>'housing' IS NOT NULL) AS housing,
       count(*) FILTER (WHERE c->>'amenities' IS NOT NULL) AS amenities,
       count(*) FILTER (WHERE (c->>'loyalty')::numeric = 100) AS loyalty_100
FROM match_turns CROSS JOIN LATERAL jsonb_array_elements(cities_json) c;

-- Evidence to investigate, not automatic exoneration. Match the unit and session.
WITH losses AS (
  SELECT e.*, d->>'unitId' AS unit_id, task->>'charges' AS charges
  FROM turn_evaluations e JOIN decision_plans p ON p.id = e.plan_id
  JOIN observations o ON o.id = p.observation_id
  CROSS JOIN LATERAL jsonb_array_elements(e.deductions_json) d
  LEFT JOIN LATERAL jsonb_array_elements(o.world_json->'builderTasks') task
    ON task->>'unit_id' = d->>'unitId'
  WHERE d->>'code' = 'builder_lost_t1'
)
SELECT l.turn_number, l.charges, l.overall_score, l.severe_incident,
       array_agg(DISTINCT concat(x.action_code, '/', x.status,
                 CASE WHEN x.plan_id = l.plan_id THEN '/same' ELSE '/other' END))
         FILTER (WHERE x.step_id IS NOT NULL) AS actions
FROM losses l LEFT JOIN action_executions x
  ON x.match_id = l.match_id AND x.turn_number = l.turn_number AND x.expected_session = l.session
  AND x.parameters_json->>'unit_id' = l.unit_id
GROUP BY l.plan_id, l.unit_id, l.turn_number, l.charges, l.overall_score, l.severe_incident
ORDER BY l.turn_number, l.overall_score;

-- Compare a fixed turn within the same nonempty save identity, without exposing save identifiers.
WITH runs AS (
  SELECT id, run_index, dense_rank() OVER (ORDER BY save_identity) AS save_no
  FROM matches WHERE save_identity <> ''
)
SELECT r.save_no, r.run_index, t.turn_number, c.victory_goal,
       jsonb_array_length(t.cities_json) AS cities,
       (SELECT sum((city->>'population')::int) FROM jsonb_array_elements(t.cities_json) city) AS pop,
       t.resources_json->>'science_per_turn' AS science, t.resources_json->>'culture_per_turn' AS culture,
       (SELECT sum(coalesce((city->>'production_yield')::numeric,
                CASE WHEN jsonb_typeof(city->'production') = 'number' THEN (city->>'production')::numeric END))
        FROM jsonb_array_elements(t.cities_json) city) AS production,
       e.horizon_settled, count(e.plan_id) AS plans, min(e.overall_score) AS min_score, max(e.overall_score) AS max_score
FROM runs r JOIN match_turns t ON t.match_id = r.id JOIN match_configs c ON c.match_id = r.id
LEFT JOIN turn_evaluations e ON e.match_id = r.id AND e.turn_number = t.turn_number
WHERE t.turn_number IN (30, 50)
GROUP BY r.save_no, r.run_index, t.id, c.victory_goal, e.horizon_settled
ORDER BY 1, 3, 2, e.horizon_settled;
ROLLBACK;
