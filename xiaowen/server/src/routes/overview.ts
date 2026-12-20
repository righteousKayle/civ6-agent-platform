import http from 'node:http'
import { CONFIG } from '../config.js'
import { queryOne, queryAll } from '../db.js'
import { sendJson } from '../httpUtils.js'

export async function handleOverviewRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    const dbCheck = await queryOne<{
      ok: number
      wiki_count: string
      strategy_count: string
      match_count: string
      turn_count: string
    }>(`
      SELECT
        1 AS ok,
        (SELECT COUNT(*) FROM wiki_entries) AS wiki_count,
        (SELECT COUNT(*) FROM strategies) AS strategy_count,
        (SELECT COUNT(*) FROM matches) AS match_count,
        (SELECT COUNT(*) FROM match_turns) AS turn_count
    `)

    sendJson(res, 200, {
      status: 'ok',
      service: 'xiaowen-console',
      model_preset: CONFIG.modelPreset,
      model_name: CONFIG.modelName,
      default_game_host: CONFIG.defaultGameHost,
      database: {
        engine: 'postgresql',
        connected: Boolean(dbCheck?.ok),
        tables: {
          wiki_entries: Number(dbCheck?.wiki_count ?? 0),
          strategies: Number(dbCheck?.strategy_count ?? 0),
          matches: Number(dbCheck?.match_count ?? 0),
          match_turns: Number(dbCheck?.turn_count ?? 0),
        },
      },
      checked_at: new Date().toISOString(),
    })
    return true
  }

  if (req.method === 'GET' && url.pathname === '/api/overview') {
    const counts = await queryOne<{
      ongoing_matches: string
      completed_matches: string
      total_turns: string
      enabled_strategies: string
      total_strategies: string
      wiki_entries: string
      truncations_24h: string
    }>(`
      SELECT
        (SELECT COUNT(*) FROM matches WHERE status = 'ongoing') AS ongoing_matches,
        (SELECT COUNT(*) FROM matches WHERE status = 'completed') AS completed_matches,
        (SELECT COUNT(*) FROM match_turns) AS total_turns,
        (SELECT COUNT(*) FROM strategies WHERE enabled = TRUE) AS enabled_strategies,
        (SELECT COUNT(*) FROM strategies) AS total_strategies,
        (SELECT COUNT(*) FROM wiki_entries) AS wiki_entries,
        (SELECT COUNT(*) FROM llm_truncation_events WHERE event_kind <> 'reasoning_budget' AND created_at >= NOW() - INTERVAL '24 hours') AS truncations_24h
    `)

    const recentTurns = await queryAll<{
      match_id: string
      match_title: string
      turn_number: number
      summary: string
      hostile_alert_level: string
      thinking_duration_ms: number
      unit_action_count: number
      action_mode_used: string
      created_at: string
    }>(`
      SELECT
        t.match_id,
        m.title AS match_title,
        t.turn_number,
        t.summary,
        t.hostile_alert_level,
        COALESCE(
          NULLIF(
            ROUND((
              SELECT COALESCE(SUM(
                CASE
                  WHEN (dp.learning_json->>'duration') ~ '^[0-9]+(\\.[0-9]+)?$'
                  THEN (dp.learning_json->>'duration')::numeric
                  ELSE 0
                END
              ), 0)
              + CASE
                  WHEN NOT COALESCE(BOOL_OR(dp.learning_json ? 'strategicRefreshDurationMs'), false)
                    AND jsonb_typeof(t.thinking_chain_json) = 'array'
                  THEN COALESCE(
                    (SELECT SUM(
                       CASE
                         WHEN (el->'payload'->>'elapsedMs') ~ '^[0-9]+(\\.[0-9]+)?$'
                         THEN (el->'payload'->>'elapsedMs')::numeric
                         ELSE 0
                       END
                     )
                     FROM jsonb_array_elements(t.thinking_chain_json) el
                     WHERE el->>'tool_name' = 'refresh_strategic_plan'),
                    0
                  )
                  ELSE 0
                END
              FROM decision_plans dp
              WHERE dp.match_id = t.match_id AND dp.turn_number = t.turn_number
            ))::int,
            0
          ),
          t.thinking_duration_ms
        ) AS thinking_duration_ms,
        t.unit_action_count,
        t.action_mode_used,
        t.created_at
      FROM match_turns t
      JOIN matches m ON m.id = t.match_id
      ORDER BY t.created_at DESC, t.turn_number DESC
      LIMIT 8
    `)

    sendJson(res, 200, {
      model_preset: CONFIG.modelPreset,
      model_name: CONFIG.modelName,
      default_game_host: CONFIG.defaultGameHost,
      counts: {
        ongoing_matches: Number(counts?.ongoing_matches ?? 0),
        completed_matches: Number(counts?.completed_matches ?? 0),
        total_turns: Number(counts?.total_turns ?? 0),
        enabled_strategies: Number(counts?.enabled_strategies ?? 0),
        total_strategies: Number(counts?.total_strategies ?? 0),
        wiki_entries: Number(counts?.wiki_entries ?? 0),
        truncations_24h: Number(counts?.truncations_24h ?? 0),
      },
      recent_turns: recentTurns,
    })
    return true
  }

  return false
}
