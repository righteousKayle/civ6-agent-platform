-- 当前 match_turns 的只读诊断。按 start-live 生成的 ID 筛选，排除内置演示对局。
-- 每回合只保留当前投影，不能据此推算完整动作成功率或单次对局总耗时。
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT count(DISTINCT match_id) AS matches,
       count(*) AS recorded_turns,
       count(*) FILTER (WHERE status = 'settled') AS marked_settled,
       round((percentile_cont(0.5) WITHIN GROUP (ORDER BY thinking_duration_ms)
              FILTER (WHERE status = 'settled' AND thinking_duration_ms > 0) / 1000)::numeric, 1) AS p50_seconds,
       round((percentile_cont(0.95) WITHIN GROUP (ORDER BY thinking_duration_ms)
              FILTER (WHERE status = 'settled' AND thinking_duration_ms > 0) / 1000)::numeric, 1) AS p95_seconds
FROM match_turns WHERE match_id LIKE 'match-live-%';

SELECT entry->'payload'->>'status' AS bridge_status,
       entry->>'status' AS app_status, count(*) AS tool_records
FROM match_turns CROSS JOIN LATERAL jsonb_array_elements(thinking_chain_json) AS entry
WHERE match_id LIKE 'match-live-%' AND entry->>'tool_name' LIKE 'execute_game_action%'
GROUP BY 1, 2 ORDER BY 1, 2;

SELECT match_id, turn_number, status AS turn_status, entry->>'tool_name' AS tool,
       entry->'payload'->>'status' AS bridge_status, entry->'payload'->>'detail' AS detail,
       ARRAY(SELECT step->>'execution_status' FROM jsonb_array_elements(unit_final_actions_json) AS step
             WHERE entry->>'tool_name' = 'execute_game_action (' || (step->>'action_code') || ')')
           AS same_action_statuses
FROM match_turns CROSS JOIN LATERAL jsonb_array_elements(thinking_chain_json) AS entry
WHERE match_id LIKE 'match-live-%' AND entry->>'tool_name' LIKE 'execute_game_action%'
  AND entry->>'status' = 'ok' AND entry->'payload'->>'status' IN ('blocked', 'rejected', 'unknown', 'duplicate')
ORDER BY match_id, turn_number;

SELECT count(*) FILTER (WHERE enabled) AS enabled_strategies,
       count(*) FILTER (WHERE enabled AND steps <> '[]'::jsonb) AS with_steps
FROM strategies;

SELECT entry->>'strategy_title' AS displayed_strategy, count(*) AS records
FROM match_turns CROSS JOIN LATERAL jsonb_array_elements(thinking_chain_json) AS entry
WHERE match_id LIKE 'match-live-%' AND entry->>'role' = 'strategy_match'
GROUP BY 1 ORDER BY 2 DESC;

ROLLBACK;
