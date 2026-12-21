import { describeUnitProgression } from '../domain/unitProgression.js'
import http from 'node:http'
import { pool, queryAll, queryOne } from '../db.js'
import { CONFIG } from '../config.js'
import { parseCsvOrArray, readJsonBody, sendError, sendJson } from '../httpUtils.js'
import { buildMapPayloadFromLive, buildTurnPayloadFromLive } from '../bridge/snapshotMapper.js'
import { fetchLiveMapSnapshot, type LiveMapSnapshot } from '../bridge/mcpClient.js'
import { captureTrustedWorldState, persistObservation, restoreInspect, type WorldState } from '../domain/world.js'
import { confirmedSites, leaderPlan } from '../agent/leaderPlan.js'
import {
  applyPlanUpdatesToDoc,
  evaluateStrategicProgress,
  generateStrategicPlan,
  getLatestStrategicPlan,
  getLatestStrategicPlanForMatch,
  listStrategicPlanHistory,
  saveStrategicPlanVersion,
  updateStrategicPlanInPlace,
  type StrategicPlanDoc,
  type StrategicPlanRecord,
} from '../agent/strategicPlanner.js'
import { frames } from '../learning/review.js'
import { parsePlanUpdates, reconcileCommitments } from '../learning/monitoring.js'
import { defender } from '../learning/policy.js'
import {
  executeVerifiedAction,
  resolveEffectivePlannedBaseline,
} from '../execution/executor.js'
import { getMatchLlmTruncationSummary } from '../agent/llmAudit.js'
import { mergeTurnContextUsage, type TurnContextUsage } from '../agent/llmClient.js'
import { invokeLocalModelForQuestion } from '../agent/turnAdvisor.js'
import { DEFAULT_THINKING_INTENSITY } from '../agent/planningEffort.js'
import {
  computeSpawnFingerprint,
  resequenceExperimentGroup,
  resolveExperimentAssignment,
  saveIdentityKey,
} from '../learning/experiments.js'
import { scheduleChatFeedbackDistillation } from '../learning/autoGate.js'
import {
  approveAgentNextStep,
  broadcastMatchEvent,
  clearLiveStream,
  createLiveCompletionReporter,
  getAgentStatus,
  pauseAgentLoop,
  startAgentLoop,
  subscribeMatchStream,
  updateLiveStream,
} from '../agentGraph.js'

const VALID_INTENSITIES = new Set(['fast', 'standard', 'deep', 'adaptive'])
const VALID_ACTION_MODES = new Set(['auto', 'manual', 'advise_only'])

function formatNowTime(): string {
  const now = new Date()
  return now.toTimeString().slice(0, 8)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function handleMatchesRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): Promise<boolean> {
  if (req.method === 'DELETE' && url.pathname === '/api/matches') {
    await pool.query(`TRUNCATE TABLE match_turns, match_configs, matches RESTART IDENTITY CASCADE`)
    sendJson(res, 200, { deleted_all: true })
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/matches/start-live') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    const victoryGoal = typeof body.victory_goal === 'string' ? body.victory_goal.trim() : ''
    if (!victoryGoal) {
      sendError(res, 400, '请先选择胜利目标并确认对局配置')
      return true
    }
    const actionMode = VALID_ACTION_MODES.has(String(body.action_mode)) ? String(body.action_mode) : 'manual'
    const thinkingIntensity = VALID_INTENSITIES.has(String(body.thinking_intensity))
      ? String(body.thinking_intensity)
      : DEFAULT_THINKING_INTENSITY
    const obs = await captureTrustedWorldState({ maxAttempts: 3, retryDelayMs: 350 })
    if (!obs.ok) {
      sendError(res, 503, `实机观测未就绪（${obs.code}）：${obs.detail}`)
      return true
    }
    const { world, rawState: state, rawInspect: inspect } = obs
    const rawMap = await fetchLiveMapSnapshot()
    const payload = buildTurnPayloadFromLive(state, inspect)
    const mapPayload = buildMapPayloadFromLive(rawMap, inspect)
    const meta = payload.matchMeta

    const id = `match-live-${Date.now().toString(36)}`
    const leader = String(body.leader || meta.leader || '玩家 0').trim()
    const civilization = String(body.civilization || meta.civilization || '实机文明').trim()
    const difficulty = String(body.difficulty || meta.difficulty || '标准').trim()
    const gameSpeed = String(body.game_speed || meta.gameSpeed || '标准').trim()
    const mapType = String(body.map_type || meta.mapType || '实机地图').trim()
    const gameModes = Array.isArray(body.game_modes) ? body.game_modes : meta.gameModes
    const spawnFingerprint = computeSpawnFingerprint(world)
    const saveIdentity = saveIdentityKey(state.game.save_identity, world.player)
    const explicitGroup = typeof body.experiment_group === 'string' ? body.experiment_group.trim() : ''

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { experimentGroup, runIndex } = await resolveExperimentAssignment(client, {
        saveIdentity,
        explicitGroup,
        spawnFingerprint,
        civilization,
        leader,
        ruleset: payload.ruleset,
        difficulty,
        gameSpeed,
        mapType,
      })
      const title =
        String(body.title || '').trim() ||
        (meta.civilization && meta.leader
          ? `${civilization} · ${leader}（${meta.rulesetLabel}）`
          : `${meta.rulesetLabel}实机对局 · Session ${payload.session}`)

      await client.query(
        `INSERT INTO matches (
           id, title, leader, civilization, ruleset, game_modes, difficulty, game_speed, map_type,
           status, result, current_turn, host_name, external_match_id,
           experiment_group, run_index, spawn_fingerprint, save_identity
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,'ongoing','',$10,$11,$12,$13,$14,$15,$16)`,
        [
          id,
          title,
          leader,
          civilization,
          payload.ruleset,
          JSON.stringify(gameModes),
          difficulty,
          gameSpeed,
          mapType,
          payload.turnNumber,
          state.host || CONFIG.defaultGameHost,
          payload.session,
          experimentGroup,
          runIndex,
          spawnFingerprint,
          saveIdentity,
        ]
      )
      await client.query(
        `INSERT INTO match_configs (
           match_id, load_all_strategies, disabled_strategy_ids, victory_goal, intent_style,
           style_tags, hard_constraints, thinking_intensity, thinking_scope, action_mode,
           enable_long_term_plan
         ) VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10,$11)`,
        [
          id,
          body.load_all_strategies !== false,
          JSON.stringify(parseCsvOrArray(body.disabled_strategy_ids)),
          victoryGoal,
          String(body.intent_style ?? '稳健开局 · 防守反击').trim(),
          JSON.stringify(parseCsvOrArray(body.style_tags ?? ['首发探索开图', '稳健坐城发育', '优先保边防'])),
          JSON.stringify(parseCsvOrArray(body.hard_constraints ?? ['开拓者不得无护航进入迷雾', '不主动挑起早战'])),
          thinkingIntensity,
          JSON.stringify(parseCsvOrArray(body.thinking_scope ?? ['tactical', 'economy', 'diplomacy', 'grand_strategy'])),
          actionMode,
          body.enable_long_term_plan !== false,
        ]
      )

      const modesDesc =
        meta.gameModes.length > 0 ? meta.gameModes.map((m) => m.name).join('、') : '标准模式（未开启特殊模式）'

      const initialChain = [
        {
          id: `sys-${Date.now()}`,
          role: 'system',
          title: `实机对局已接入（Session ${payload.session} · T${payload.turnNumber}）`,
          timestamp: formatNowTime(),
          content: `从 ${state.host || CONFIG.defaultGameHost} 同步实机快照：${civilization} · ${leader} · ${difficulty} · ${gameSpeed} · ${mapType} · 游戏模式：${modesDesc}。观测到 ${payload.units.length} 个单位、${payload.cities.length} 座城市，阻塞项 ${inspect.blocker || '无'}。小文将按已确认的对局配置开始思考。`,
        },
        {
          id: `tool-init-${Date.now()}`,
          role: 'tool_call',
          tool_name: 'inspect_game',
          status: 'ok',
          summary: `实时读取游戏内单位与阻塞状态：ready_unit=${inspect.ready_unit ?? '无'}，可执行 ${(inspect.ready_unit_actions || []).join(', ') || '无'}`,
          payload: {
            session: payload.session,
            turn: payload.turnNumber,
            blocker: inspect.blocker,
            ready_unit: inspect.ready_unit,
            ready_unit_actions: inspect.ready_unit_actions,
            units: inspect.units,
          },
        },
      ]

      await client.query(
        `INSERT INTO match_turns (
           match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
           unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
           factions_json, plans_json, thinking_chain_json, unit_final_actions_json, map_json
         ) VALUES ($1,$2,'synced',$3,$4,0,0,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,'[]'::jsonb,$12::jsonb)`,
        [
          id,
          payload.turnNumber,
          `T${payload.turnNumber} 实机快照已同步（${payload.units.length} 单位 · ${payload.cities.length} 城），等待小文思考`,
          actionMode,
          payload.hostileAlert,
          JSON.stringify(payload.resources),
          JSON.stringify(payload.units),
          JSON.stringify(payload.cities),
          JSON.stringify(payload.factions),
          JSON.stringify(payload.plans),
          JSON.stringify(initialChain),
          JSON.stringify(mapPayload),
        ]
      )
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }

    await persistObservation(world, id)

    const match = await queryOne(`SELECT * FROM matches WHERE id = $1`, [id])
    const config = await queryOne(`SELECT * FROM match_configs WHERE match_id = $1`, [id])
    const turn = await queryOne(
      `SELECT * FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
      [id, payload.turnNumber]
    )
    // Automatically kick off the LangGraph self-looping engine for the new live match
    const agentStatus = await startAgentLoop(id)
    sendJson(res, 201, { match, config, turn, agent_status: agentStatus })
    return true
  }

  if (req.method === 'GET' && url.pathname === '/api/matches') {
    const statusFilter = (url.searchParams.get('status') || '').trim()
    const params: unknown[] = []
    let whereSql = ''
    if (statusFilter === 'ongoing' || statusFilter === 'completed') {
      params.push(statusFilter)
      whereSql = `WHERE m.status = $1`
    }

    const items = await queryAll(
      `SELECT
         m.*,
         (SELECT COUNT(*)::int FROM matches m2 WHERE m2.experiment_group = m.experiment_group AND m.experiment_group <> '') AS group_run_count,
         c.load_all_strategies,
         c.disabled_strategy_ids,
         c.victory_goal,
         c.intent_style,
         c.style_tags,
         c.hard_constraints,
         c.thinking_intensity,
         c.thinking_scope,
         c.action_mode,
         (SELECT COUNT(*)::int FROM match_turns t WHERE t.match_id = m.id) AS recorded_turns,
         (SELECT t.summary FROM match_turns t WHERE t.match_id = m.id ORDER BY t.turn_number DESC LIMIT 1) AS latest_turn_summary,
         (SELECT t.resources_json FROM match_turns t WHERE t.match_id = m.id ORDER BY t.turn_number DESC LIMIT 1) AS latest_resources
       FROM matches m
       LEFT JOIN match_configs c ON c.match_id = m.id
       ${whereSql}
       ORDER BY (m.status = 'ongoing') DESC, m.updated_at DESC`,
      params
    )

    sendJson(res, 200, { items })
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/matches') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    const title = String(body.title || '').trim()
    if (!title) {
      sendError(res, 400, '对局名称不能为空')
      return true
    }
    const id = String(body.id || '').trim() || `match-${Date.now().toString(36)}`
    const leader = String(body.leader || '秦始皇').trim()
    const civilization = String(body.civilization || '中国').trim()
    const ruleset = String(body.ruleset || 'RULESET_EXPANSION_2').trim()
    const gameModes = Array.isArray(body.game_modes) ? body.game_modes : []
    const difficulty = String(body.difficulty || '神级').trim()
    const gameSpeed = String(body.game_speed || '标准').trim()
    const mapType = String(body.map_type || '盘古大陆').trim()
    const status = body.status === 'completed' ? 'completed' : 'ongoing'
    const currentTurn = Math.max(1, Number(body.current_turn ?? 1) || 1)
    const victoryGoal = String(body.victory_goal || '科技胜利').trim()
    const intentStyle = String(body.intent_style || '防守反击').trim()
    const actionMode = VALID_ACTION_MODES.has(String(body.action_mode))
      ? String(body.action_mode)
      : 'manual'
    const thinkingIntensity = VALID_INTENSITIES.has(String(body.thinking_intensity))
      ? String(body.thinking_intensity)
      : DEFAULT_THINKING_INTENSITY

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { experimentGroup, runIndex } = await resolveExperimentAssignment(client, {
        explicitGroup: typeof body.experiment_group === 'string' ? body.experiment_group : '',
      })
      await client.query(
        `INSERT INTO matches (
           id, title, leader, civilization, ruleset, game_modes, difficulty, game_speed, map_type,
           status, result, current_turn, experiment_group, run_index
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          title,
          leader,
          civilization,
          ruleset,
          JSON.stringify(gameModes),
          difficulty,
          gameSpeed,
          mapType,
          status,
          status === 'completed' ? String(body.result || '已完成') : '',
          currentTurn,
          experimentGroup,
          runIndex,
        ]
      )
      await client.query(
        `INSERT INTO match_configs (match_id, load_all_strategies, victory_goal, intent_style, thinking_intensity, action_mode)
         VALUES ($1, TRUE, $2, $3, $4, $5)`,
        [id, victoryGoal, intentStyle, thinkingIntensity, actionMode]
      )
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }

    const created = await queryOne(`SELECT * FROM matches WHERE id = $1`, [id])
    sendJson(res, 201, { item: created })
    return true
  }

  // POST /api/matches/:id/sync-turn
  const syncMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/sync-turn$/)
  if (syncMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(syncMatch[1])
    const match = await queryOne(`SELECT * FROM matches WHERE id = $1`, [matchId])
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const obs = await captureTrustedWorldState({ maxAttempts: 3, retryDelayMs: 350 })
    if (!obs.ok) {
      sendError(res, 503, `实机观测同步失败（${obs.code}）：${obs.detail}`)
      return true
    }
    const { world, rawState: state, rawInspect: inspect } = obs
    if (match.save_identity && match.external_match_id !== world.session) {
      sendError(res, 409, '实机已切换对局或读档。请接入实机创建新记录。')
      return true
    }
    await persistObservation(world, matchId)
    const rawMap = await fetchLiveMapSnapshot()
    const payload = buildTurnPayloadFromLive(state, inspect)
    const mapPayload = buildMapPayloadFromLive(rawMap, inspect)

    const existing = await queryOne<{
      thinking_chain_json: unknown[]
      unit_final_actions_json: unknown[]
      thinking_duration_ms: number
      summary: string
      status: string
      action_mode_used: string
    }>(
      `SELECT thinking_chain_json, unit_final_actions_json, thinking_duration_ms, summary, status, action_mode_used
       FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
      [matchId, payload.turnNumber]
    )

    const chain = Array.isArray(existing?.thinking_chain_json) && existing.thinking_chain_json.length > 0
      ? existing.thinking_chain_json
      : [
          {
            id: `sys-sync-${Date.now()}`,
            role: 'system',
            title: `同步实机回合 T${payload.turnNumber}（Session ${payload.session}）`,
            timestamp: formatNowTime(),
            content: `观测到 ${payload.units.length} 个单位、${payload.cities.length} 座城市，阻塞项 ${inspect.blocker || '无'}。`,
          },
          {
            id: `tool-sync-${Date.now()}`,
            role: 'tool_call',
            tool_name: 'inspect_game',
            status: 'ok',
            summary: `ready_unit=${inspect.ready_unit ?? '无'}，actions=${(inspect.ready_unit_actions || []).join(', ') || '无'}`,
            payload: { blocker: inspect.blocker, units: inspect.units, cities: inspect.cities },
          },
        ]

    const actions = Array.isArray(existing?.unit_final_actions_json) ? existing.unit_final_actions_json : []
    const summary =
      existing?.summary && existing.status !== 'synced'
        ? existing.summary
        : `T${payload.turnNumber} 实机快照已同步（${payload.units.length} 单位 · ${payload.cities.length} 城）`

    const upserted = await queryOne(
      `INSERT INTO match_turns (
         match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
         unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
         factions_json, plans_json, thinking_chain_json, unit_final_actions_json, map_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb)
       ON CONFLICT (match_id, turn_number) DO UPDATE SET
         hostile_alert_level = EXCLUDED.hostile_alert_level,
         resources_json = EXCLUDED.resources_json,
         units_json = EXCLUDED.units_json,
         cities_json = EXCLUDED.cities_json,
         factions_json = EXCLUDED.factions_json,
         plans_json = EXCLUDED.plans_json,
         map_json = CASE WHEN EXCLUDED.map_json <> '{}'::jsonb THEN EXCLUDED.map_json ELSE match_turns.map_json END
       RETURNING *`,
      [
        matchId,
        payload.turnNumber,
        existing?.status || 'synced',
        summary,
        existing?.action_mode_used || 'manual',
        existing?.thinking_duration_ms || 0,
        actions.length,
        payload.hostileAlert,
        JSON.stringify(payload.resources),
        JSON.stringify(payload.units),
        JSON.stringify(payload.cities),
        JSON.stringify(payload.factions),
        JSON.stringify(payload.plans),
        JSON.stringify(chain),
        JSON.stringify(actions),
        JSON.stringify(mapPayload),
      ]
    )

    const meta = payload.matchMeta
    const curMatch = match as {
      leader?: string
      civilization?: string
      ruleset?: string
      difficulty?: string
      game_speed?: string
      map_type?: string
      game_modes?: unknown[]
    }
    const nextLeader =
      meta.leader && (!curMatch.leader || curMatch.leader === '玩家 0') ? meta.leader : curMatch.leader || meta.leader || '玩家 0'
    const nextCiv =
      meta.civilization && (!curMatch.civilization || curMatch.civilization === '实机文明')
        ? meta.civilization
        : curMatch.civilization || meta.civilization || '实机文明'
    const nextDifficulty =
      meta.difficulty && (!curMatch.difficulty || curMatch.difficulty === '标准')
        ? meta.difficulty
        : curMatch.difficulty || meta.difficulty || '标准'
    const nextSpeed =
      meta.gameSpeed && (!curMatch.game_speed || curMatch.game_speed === '标准')
        ? meta.gameSpeed
        : curMatch.game_speed || meta.gameSpeed || '标准'
    const nextMap =
      meta.mapType && (!curMatch.map_type || curMatch.map_type === '实机地图')
        ? meta.mapType
        : curMatch.map_type || meta.mapType || '实机地图'
    const nextGameModes =
      meta.gameModes.length > 0
        ? meta.gameModes
        : Array.isArray(curMatch.game_modes)
        ? curMatch.game_modes
        : []

    await pool.query(
      `UPDATE matches
       SET current_turn = GREATEST(current_turn, $2),
           external_match_id = $3,
           ruleset = $4,
           leader = $5,
           civilization = $6,
           difficulty = $7,
           game_speed = $8,
           map_type = $9,
           game_modes = $10::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        matchId,
        payload.turnNumber,
        payload.session,
        payload.ruleset,
        nextLeader,
        nextCiv,
        nextDifficulty,
        nextSpeed,
        nextMap,
        JSON.stringify(nextGameModes),
      ]
    )

    sendJson(res, 200, { turn: upserted })
    return true
  }

  // GET /api/matches/:id/stream (Real-time SSE stream for thinking tokens & LangGraph node transitions)
  const streamMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/stream$/)
  if (streamMatch && req.method === 'GET') {
    const matchId = decodeURIComponent(streamMatch[1])
    await subscribeMatchStream(matchId, req, res)
    return true
  }

  // GET /api/matches/:id/agent-status
  const agentStatusMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/agent-status$/)
  if (agentStatusMatch && req.method === 'GET') {
    const matchId = decodeURIComponent(agentStatusMatch[1])
    const status = await getAgentStatus(matchId)
    sendJson(res, 200, { agent_status: status })
    return true
  }

  // POST /api/matches/:id/agent/start
  const agentStartMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/agent\/start$/)
  if (agentStartMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(agentStartMatch[1])
    const exists = await queryOne(`SELECT id FROM matches WHERE id = $1`, [matchId])
    if (!exists) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const status = await startAgentLoop(matchId)
    sendJson(res, 202, { agent_status: status })
    return true
  }

  // POST /api/matches/:id/agent/pause
  const agentPauseMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/agent\/pause$/)
  if (agentPauseMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(agentPauseMatch[1])
    const status = await pauseAgentLoop(matchId)
    sendJson(res, 200, { agent_status: status })
    return true
  }

  // POST /api/matches/:id/think (Delegates asynchronously to LangGraph observe -> plan_and_think -> human_gate)
  const thinkMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/think$/)
  if (thinkMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(thinkMatch[1])
    const match = await queryOne(`SELECT * FROM matches WHERE id = $1`, [matchId])
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const status = await startAgentLoop(matchId, '', true)
    sendJson(res, 202, { agent_status: status })
    return true
  }

  // POST /api/matches/:id/chat (Interactive Q&A or directed re-think)
  const chatMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/chat$/)
  if (chatMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(chatMatch[1])
    const body = await readJsonBody<{
      turn_number?: number
      message?: string
      mode?: 'ask' | 'rethink'
    }>(req)

    const message = String(body.message || '').trim()
    if (!message) {
      sendError(res, 400, '请输入问题或指令内容')
      return true
    }
    const mode = body.mode === 'rethink' ? 'rethink' : 'ask'

    const match = await queryOne<{ id: string; current_turn: number; external_match_id: string | null }>(
      `SELECT id, current_turn, external_match_id FROM matches WHERE id = $1`,
      [matchId]
    )
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }

    const turnNumber = Number(body.turn_number ?? match.current_turn)
    const existing = await queryOne<{
      turn_number: number
      resources_json: unknown
      units_json: unknown
      cities_json: unknown
      factions_json: unknown
      plans_json: unknown
      thinking_chain_json: Array<Record<string, unknown>>
      unit_final_actions_json: Array<Record<string, unknown>>
      thinking_duration_ms: number
      summary: string
      map_json?: LiveMapSnapshot | null
      context_usage_json?: Partial<TurnContextUsage> | null
    }>(
      `SELECT * FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
      [matchId, turnNumber]
    )

    if (!existing) {
      sendError(res, 404, `未找到第 ${turnNumber} 回合记录`)
      return true
    }

    const chain = Array.isArray(existing.thinking_chain_json)
      ? [...existing.thinking_chain_json]
      : []

    chain.push({
      id: `user-${Date.now()}`,
      role: 'user',
      title: mode === 'rethink' ? '玩家指令 · 重新思考决策' : '玩家提问',
      timestamp: formatNowTime(),
      content: message,
    })

    if (mode === 'ask') {
      const recentMessages = chain
        .filter((s) => s.role === 'user' || s.role === 'assistant')
        .map((s) => ({ role: String(s.role), content: String(s.content || '') }))

      updateLiveStream(matchId, {
        active: true,
        kind: 'qa',
        turnNumber,
        reasoning: '',
        content: '',
        elapsedMs: 0,
      })

      const matchRow = await queryOne<{
        civilization: string
        leader: string
        ruleset: string
        difficulty: string
        game_speed: string
        map_type: string
        game_modes: unknown
      }>(
        `SELECT civilization, leader, ruleset, difficulty, game_speed, map_type, game_modes FROM matches WHERE id = $1`,
        [matchId]
      )
      const asksAboutProgression = /升级|晋升|升[到为]?\s*[一二三四五六七0-9]+\s*级|经验|散兵|upgrade|promot/i.test(message)
      const asksAboutBuilderOrWonder = /加速|奇观|建造者|工人|区域|施工|选址|rush|wonder|builder/i.test(message)
      const savedObsRow = await queryOne<{ world_json: WorldState }>(
        `SELECT world_json FROM observations
         WHERE match_id = $1 AND turn_number = $2
         ORDER BY observed_at DESC LIMIT 1`,
        [matchId, turnNumber]
      )
      const modelReporter = createLiveCompletionReporter(matchId, turnNumber, 'qa')
      let qa
      try {
        const observation =
          (asksAboutProgression || asksAboutBuilderOrWonder) &&
          match.external_match_id &&
          turnNumber === match.current_turn
            ? await captureTrustedWorldState({ maxAttempts: 2, snapshotRecoveryWaitMs: 0 })
            : null
        const live = observation?.ok && observation.world.session === match.external_match_id &&
          observation.world.turn === turnNumber && observation.world.active ? observation : null
        const livePayload = live ? buildTurnPayloadFromLive(live.rawState, live.rawInspect) : null
        const effectiveInspect = live?.rawInspect || (savedObsRow?.world_json ? restoreInspect(savedObsRow.world_json) : undefined)
        const effectiveWorld = live?.world || savedObsRow?.world_json
        const historySites =
          effectiveInspect?.match_meta?.leader_type === 'LEADER_QIN' &&
          !(effectiveInspect.active_wonder_sites && effectiveInspect.active_wonder_sites.length > 0)
            ? confirmedSites(await frames(matchId, effectiveWorld))
            : []
        const qaLeaderPlan = effectiveInspect ? leaderPlan(effectiveInspect, historySites) : undefined
        qa = await invokeLocalModelForQuestion({
          unitProgression: asksAboutProgression ? {
            source: live ? 'live' : 'saved_turn_only',
            units: live ? describeUnitProgression(live.rawState, live.rawInspect) : undefined,
          } : undefined,
          question: message,
          turnNumber,
          matchInfo: matchRow
            ? {
                ...matchRow,
                leader_type: effectiveInspect?.match_meta?.leader_type || undefined,
              }
            : undefined,
          resources: livePayload?.resources || existing.resources_json,
          units: livePayload?.units || existing.units_json,
          cities: livePayload?.cities || existing.cities_json,
          factions: existing.factions_json,
          plans: existing.plans_json,
          pendingSteps: existing.unit_final_actions_json,
          activeWonderSites: effectiveInspect?.active_wonder_sites,
          builderTasks: effectiveInspect?.builder_tasks,
          unitActions: effectiveInspect?.unit_actions,
          leaderPlan: qaLeaderPlan,
          mapInfo: effectiveInspect?.map_info,
          rawMap: existing.map_json || null,
          inspect: effectiveInspect || null,
          recentMessages: recentMessages.slice(0, -1),
          completionFn: modelReporter.completionFn,
        })
      } finally {
        clearLiveStream(matchId, turnNumber)
      }

      if (qa.knowledge_titles && qa.knowledge_titles.length > 0) {
        chain.push({
          id: `wiki-qa-${Date.now()}`,
          role: 'tool_call',
          tool_name: 'retrieve_civ6_knowledge',
          status: 'ok',
          summary: `回答前自动检索官方百科 ${qa.knowledge_titles.length} 条：${qa.knowledge_titles.slice(0, 6).join('、')}`,
          payload: { matched_titles: qa.knowledge_titles },
        })
      }

      if (qa.reasoning) {
        chain.push({
          id: `thought-qa-${Date.now()}`,
          role: 'thought',
          title: `Thought for ${(qa.elapsed_ms / 1000).toFixed(1)}s · 回答分析`,
          duration_ms: qa.elapsed_ms,
          content: qa.reasoning,
          model_requests: modelReporter.requests,
        })
      }

      let matchedStrategies: Array<{ id: string; title: string }> = []
      let foundStrategyReport = false
      let matchedLessons: Array<{ id: string; title: string; category?: string; status?: string; applied?: boolean }> = []
      for (let i = chain.length - 1; i >= 0; i--) {
        const s = chain[i]
        const p = (s.payload || {}) as Record<string, unknown>
        if (!foundStrategyReport && s.role === 'decision' && Array.isArray(p.matched_strategies)) {
          matchedStrategies = p.matched_strategies as typeof matchedStrategies
          foundStrategyReport = true
        }
        if (!foundStrategyReport && s.tool_name === 'select_turn_strategies') {
          const ids = Array.isArray(p.ids) ? p.ids.map(String) : []
          const titles = Array.isArray(p.titles) ? p.titles.map(String) : []
          matchedStrategies = ids.map((id, idx) => ({ id, title: titles[idx] || id }))
          foundStrategyReport = true
        }
        if (matchedLessons.length === 0 && s.tool_name === 'review_turn_memory') {
          const appliedIds = new Set(Array.isArray(p.appliedLessons) ? p.appliedLessons.map(String) : [])
          const rawLessons = Array.isArray(p.lessons) ? p.lessons : []
          matchedLessons = rawLessons
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map((item) => {
              const id = String(item.rule || item.id || '')
              return {
                id,
                title: String(item.title || id),
                category: item.category ? String(item.category) : undefined,
                status: item.status ? String(item.status) : undefined,
                applied: appliedIds.has(id),
              }
            })
        }
        if (foundStrategyReport && matchedLessons.length > 0) break
      }

      chain.push({
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        title: `小文回复 · ${(qa.elapsed_ms / 1000).toFixed(1)}s`,
        timestamp: formatNowTime(),
        content: qa.answer,
        ...(!qa.reasoning ? { model_requests: modelReporter.requests } : {}),
        payload: {
          matched_strategies: matchedStrategies,
          matched_lessons: matchedLessons,
        },
      })

      const mergedUsage = mergeTurnContextUsage(existing.context_usage_json, qa.context_usage)
      const updatedTurn = await queryOne(
        `UPDATE match_turns
         SET thinking_chain_json = $3::jsonb,
             context_usage_json = CASE WHEN $4::jsonb <> '{}'::jsonb THEN $4::jsonb ELSE context_usage_json END
         WHERE match_id = $1 AND turn_number = $2
         RETURNING *`,
        [matchId, turnNumber, JSON.stringify(chain), JSON.stringify(mergedUsage || {})]
      )

      broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
      // Status questions can contain unverified observations. Keep them out of global strategy lessons.
      if (!asksAboutProgression && message.length >= 3) {
        scheduleChatFeedbackDistillation({
          matchId,
          ruleset: matchRow?.ruleset || 'RULESET_EXPANSION_2',
          turn: turnNumber,
          message,
        })
      }
      sendJson(res, 200, { mode: 'ask', turn: updatedTurn })
      return true
    }

    // mode === 'rethink': record user directive and resume LangGraph plan_and_think asynchronously
    const updatedTurn = await queryOne(
      `UPDATE match_turns
       SET thinking_chain_json = $3::jsonb
       WHERE match_id = $1 AND turn_number = $2
       RETURNING *`,
      [matchId, turnNumber, JSON.stringify(chain)]
    )

    const agentStatus = await startAgentLoop(matchId, message, true)
    sendJson(res, 202, { mode: 'rethink', turn: updatedTurn, agent_status: agentStatus })
    return true
  }

  // POST /api/matches/:id/next-step (Resumes LangGraph human_gate -> execute_steps -> observe(T+1) -> plan_and_think(T+1))
  const nextStepMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/next-step$/)
  if (nextStepMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(nextStepMatch[1])
    const match = await queryOne<{ id: string }>(`SELECT id FROM matches WHERE id = $1`, [matchId])
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const status = await approveAgentNextStep(matchId)
    sendJson(res, 202, { agent_status: status })
    return true
  }

  // POST /api/matches/:id/execute-action (Unified verified executor shared with LangGraph)
  const execMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/execute-action$/)
  if (execMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(execMatch[1])
    const body = await readJsonBody<{
      turn_number?: number
      unit_id?: number
      step_id?: string
      plan_id?: string
      action_code?: string
      parameters?: Record<string, unknown>
    }>(req)

    const actionCode = String(body.action_code || '').trim()
    if (!actionCode) {
      sendError(res, 400, '缺少 action_code')
      return true
    }

    const matchRow = await queryOne<{ host_name: string; external_match_id: string; current_turn: number }>(
      `SELECT host_name, external_match_id, current_turn FROM matches WHERE id = $1`,
      [matchId]
    )
    if (!matchRow) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const cfgRow = await queryOne<{ action_mode: 'auto' | 'manual' | 'advise_only' }>(
      `SELECT action_mode FROM match_configs WHERE match_id = $1`,
      [matchId]
    )
    const actionMode = cfgRow?.action_mode || 'manual'
    const turnNumber = Number(body.turn_number ?? matchRow.current_turn)

    const existing = await queryOne<{
      thinking_chain_json: Array<Record<string, unknown>>
      unit_final_actions_json: Array<Record<string, unknown>>
      status: string
    }>(
      `SELECT thinking_chain_json, unit_final_actions_json, status FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
      [matchId, turnNumber]
    )

    const allSteps = existing?.unit_final_actions_json || []
    const matchedIdx = allSteps.findIndex(
      (a) =>
        (body.step_id && String(a.step_id) === body.step_id) ||
        (Number(a.unit_id) === Number(body.unit_id) && String(a.action_code) === actionCode)
    )
    const matchedStep = matchedIdx >= 0 ? allSteps[matchedIdx] : undefined

    const expectedSession = String(matchedStep?.expected_session || matchRow.external_match_id || '')
    const expectedTurn = Number(matchedStep?.expected_turn ?? turnNumber)
    const rawParams = body.parameters || (body.unit_id != null ? { unit_id: Number(body.unit_id) } : {})
    const effectivePlannedBaseline = resolveEffectivePlannedBaseline(
      actionCode,
      rawParams,
      matchedStep?.planned_baseline != null ? String(matchedStep.planned_baseline) : undefined,
      matchedIdx > 0 ? allSteps.slice(0, matchedIdx) : []
    )

    const outcome = await executeVerifiedAction({
      matchId,
      planId: String(body.plan_id || matchedStep?.plan_id || '') || null,
      stepId: body.step_id || (matchedStep?.step_id ? String(matchedStep.step_id) : undefined),
      requestId: matchedStep?.request_id ? String(matchedStep.request_id) : undefined,
      actionCode,
      parameters: rawParams,
      expectedSession,
      expectedTurn,
      actionMode,
      host: matchRow.host_name || CONFIG.defaultGameHost,
      plannedBaseline: effectivePlannedBaseline,
    })

    const updatedActions = (existing?.unit_final_actions_json || []).map((a) => {
      const isTarget =
        (body.step_id && String(a.step_id) === body.step_id) ||
        (Number(a.unit_id) === Number(body.unit_id) && String(a.action_code) === actionCode)
      if (isTarget) {
        return {
          ...a,
          step_id: outcome.stepId,
          request_id: outcome.requestId,
          execution_status: outcome.status,
          submit_status: outcome.submitStatus,
          verification_status: outcome.verificationStatus,
          verification_summary: outcome.verificationSummary,
          verification_evidence: outcome.evidence,
          player_override_detected: outcome.playerOverrideDetected,
        }
      }
      return a
    })

    const updatedChain = [
      ...(existing?.thinking_chain_json || []),
      {
        id: `tool-manual-${Date.now()}`,
        role: 'tool_call',
        tool_name: `execute_game_action (${actionCode})`,
        status: outcome.status === 'confirmed' ? 'ok' : 'warning',
        summary: `人工触发动作 ${actionCode} → ${outcome.verificationSummary}`,
        payload: {
          step_id: outcome.stepId,
          request_id: outcome.requestId,
          status: outcome.status,
          submit_status: outcome.submitStatus,
          verification_status: outcome.verificationStatus,
          evidence: outcome.evidence,
        },
      },
    ]

    const nextTurnStatus =
      actionCode === 'end_turn' && outcome.status === 'confirmed'
        ? 'settled'
        : outcome.status === 'waiting'
        ? 'waiting_settlement'
        : outcome.status === 'blocked' || outcome.status === 'overridden_by_player'
        ? 'blocked'
        : outcome.status === 'unresolved'
        ? 'unresolved'
        : outcome.status === 'unverified'
        ? 'unverified'
        : existing?.status || 'pending_review'

    const freshSnap = await captureTrustedWorldState({ maxAttempts: 1, retryDelayMs: 0 })
    const afterPayload = freshSnap.ok ? buildTurnPayloadFromLive(freshSnap.rawState, freshSnap.rawInspect) : null
    const afterRawMap = freshSnap.ok ? await fetchLiveMapSnapshot() : null
    const afterMapPayload = freshSnap.ok ? buildMapPayloadFromLive(afterRawMap, freshSnap.rawInspect) : {}

    const updatedTurn = afterPayload
      ? await queryOne(
          `UPDATE match_turns
           SET units_json = $3::jsonb,
               cities_json = $4::jsonb,
               resources_json = $5::jsonb,
               thinking_chain_json = $6::jsonb,
               unit_final_actions_json = $7::jsonb,
               status = $8,
               map_json = CASE WHEN $9::jsonb <> '{}'::jsonb THEN $9::jsonb ELSE map_json END
           WHERE match_id = $1 AND turn_number = $2
           RETURNING *`,
          [
            matchId,
            turnNumber,
            JSON.stringify(afterPayload.units),
            JSON.stringify(afterPayload.cities),
            JSON.stringify(afterPayload.resources),
            JSON.stringify(updatedChain),
            JSON.stringify(updatedActions),
            nextTurnStatus,
            JSON.stringify(afterMapPayload),
          ]
        )
      : await queryOne(
          `UPDATE match_turns
           SET thinking_chain_json = $3::jsonb,
               unit_final_actions_json = $4::jsonb,
               status = $5
           WHERE match_id = $1 AND turn_number = $2
           RETURNING *`,
          [matchId, turnNumber, JSON.stringify(updatedChain), JSON.stringify(updatedActions), nextTurnStatus]
        )

    broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
    sendJson(res, 200, { result: outcome, turn: updatedTurn })
    return true
  }

  // GET /api/matches/:id/turns/:turn/audit (V1 verifiable plans & action executions)
  const turnAuditMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/turns\/(\d+)\/audit$/)
  if (turnAuditMatch && req.method === 'GET') {
    const matchId = decodeURIComponent(turnAuditMatch[1])
    const turnNumber = Number(turnAuditMatch[2])
    const plans = await queryAll(
      `SELECT * FROM decision_plans WHERE match_id = $1 AND turn_number = $2 ORDER BY revision DESC`,
      [matchId, turnNumber]
    )
    const executions = await queryAll(
      `SELECT * FROM action_executions WHERE match_id = $1 AND turn_number = $2 ORDER BY created_at ASC`,
      [matchId, turnNumber]
    )
    sendJson(res, 200, { match_id: matchId, turn_number: turnNumber, plans, executions })
    return true
  }

  const configMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/config$/)
  if (configMatch) {
    const matchId = decodeURIComponent(configMatch[1])
    if (req.method === 'GET') {
      const cfg = await queryOne(`SELECT * FROM match_configs WHERE match_id = $1`, [matchId])
      if (!cfg) {
        sendError(res, 404, '未找到对局配置')
        return true
      }
      sendJson(res, 200, { config: cfg })
      return true
    }

    if (req.method === 'PUT' || req.method === 'PATCH') {
      const body = await readJsonBody<Record<string, unknown>>(req)
      if (await queryOne('SELECT match_id FROM experiment_protocols WHERE match_id=$1',[matchId])) {
        sendError(res,409,'受控实机实验的规划配置已经冻结')
        return true
      }
      const exists = await queryOne<{ id: string; thinking_intensity: string | null }>(
        `SELECT m.id, c.thinking_intensity FROM matches m
         LEFT JOIN match_configs c ON c.match_id = m.id WHERE m.id = $1`,
        [matchId]
      )
      if (!exists) {
        sendError(res, 404, '未找到对局')
        return true
      }

      const loadAllStrategies =
        typeof body.load_all_strategies === 'boolean' ? body.load_all_strategies : true
      const disabledStrategyIds = Array.isArray(body.disabled_strategy_ids)
        ? body.disabled_strategy_ids.map(String)
        : []
      const victoryGoal = String(body.victory_goal || '科技胜利').trim()
      const intentStyle = String(body.intent_style || '防守反击').trim()
      const styleTags = parseCsvOrArray(body.style_tags)
      const hardConstraints = parseCsvOrArray(body.hard_constraints)
      const thinkingIntensity = VALID_INTENSITIES.has(String(body.thinking_intensity))
        ? String(body.thinking_intensity)
        : (exists.thinking_intensity || DEFAULT_THINKING_INTENSITY)
      const thinkingScope = Array.isArray(body.thinking_scope)
        ? body.thinking_scope.map(String).filter(Boolean)
        : ['tactical', 'economy', 'diplomacy', 'grand_strategy']
      const actionMode = VALID_ACTION_MODES.has(String(body.action_mode))
        ? String(body.action_mode)
        : 'manual'
      const enableLongTermPlan =
        typeof body.enable_long_term_plan === 'boolean' ? body.enable_long_term_plan : true

      const updated = await queryOne(
        `INSERT INTO match_configs (
           match_id, load_all_strategies, disabled_strategy_ids, victory_goal, intent_style,
           style_tags, hard_constraints, thinking_intensity, thinking_scope, action_mode,
           enable_long_term_plan, updated_at
         ) VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10,$11,NOW())
         ON CONFLICT (match_id) DO UPDATE SET
           load_all_strategies = EXCLUDED.load_all_strategies,
           disabled_strategy_ids = EXCLUDED.disabled_strategy_ids,
           victory_goal = EXCLUDED.victory_goal,
           intent_style = EXCLUDED.intent_style,
           style_tags = EXCLUDED.style_tags,
           hard_constraints = EXCLUDED.hard_constraints,
           thinking_intensity = EXCLUDED.thinking_intensity,
           thinking_scope = EXCLUDED.thinking_scope,
           action_mode = EXCLUDED.action_mode,
           enable_long_term_plan = EXCLUDED.enable_long_term_plan,
           updated_at = NOW()
         RETURNING *`,
        [
          matchId,
          loadAllStrategies,
          JSON.stringify(disabledStrategyIds),
          victoryGoal,
          intentStyle,
          JSON.stringify(styleTags),
          JSON.stringify(hardConstraints),
          thinkingIntensity,
          JSON.stringify(thinkingScope),
          actionMode,
          enableLongTermPlan,
        ]
      )
      await pool.query(`UPDATE matches SET updated_at = NOW() WHERE id = $1`, [matchId])

      let agentStatus = await getAgentStatus(matchId)
      const matchRow = await queryOne<{ status: string }>(`SELECT status FROM matches WHERE id = $1`, [matchId])
      if (matchRow?.status === 'ongoing') {
        if (actionMode === 'auto' && !agentStatus.running) {
          agentStatus = await approveAgentNextStep(matchId)
        } else if (actionMode !== 'auto' && agentStatus.running) {
          agentStatus = await pauseAgentLoop(matchId)
        } else {
          agentStatus = await getAgentStatus(matchId)
        }
      }

      sendJson(res, 200, { config: updated, agent_status: agentStatus })
      return true
    }
  }

  const TURN_PLAN_AGG_JOIN_SQL = `
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS plan_revision_count,
        MAX(dp.created_at) AS max_plan_created_at,
        COALESCE(
          SUM(
            CASE
              WHEN (dp.learning_json->>'duration') ~ '^[0-9]+(\\.[0-9]+)?$'
              THEN (dp.learning_json->>'duration')::numeric
              ELSE 0
            END
          ),
          0
        ) AS sum_thinking_duration_ms,
        COALESCE(BOOL_OR(dp.learning_json ? 'strategicRefreshDurationMs'), false) AS has_explicit_strategic_dur,
        BOOL_OR(
          jsonb_typeof(dp.learning_json->'context_usage') = 'object'
          AND (dp.learning_json->'context_usage'->>'total_tokens') ~ '^[0-9]+$'
          AND (dp.learning_json->'context_usage'->>'total_tokens')::bigint > 0
        ) AS has_plan_usage,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'prompt_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'prompt_tokens')::bigint
            ELSE 0
          END
        ) AS sum_prompt_tokens,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'completion_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'completion_tokens')::bigint
            ELSE 0
          END
        ) AS sum_completion_tokens,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'total_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'total_tokens')::bigint
            ELSE 0
          END
        ) AS sum_total_tokens,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'cached_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'cached_tokens')::bigint
            ELSE 0
          END
        ) AS sum_cached_tokens,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'reasoning_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'reasoning_tokens')::bigint
            ELSE 0
          END
        ) AS sum_reasoning_tokens,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'total_tokens') ~ '^[0-9]+$'
              AND (dp.learning_json->'context_usage'->>'total_tokens')::bigint > 0
            THEN GREATEST(
              1,
              CASE
                WHEN (dp.learning_json->'context_usage'->>'calls') ~ '^[0-9]+$'
                THEN (dp.learning_json->'context_usage'->>'calls')::int
                ELSE 1
              END
            )
            ELSE 0
          END
        )::int AS sum_calls,
        SUM(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'truncated_calls') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'truncated_calls')::int
            ELSE 0
          END
        )::int AS sum_truncated_calls,
        MAX(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'last_prompt_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'last_prompt_tokens')::bigint
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'prompt_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'prompt_tokens')::bigint
            ELSE 0
          END
        ) AS max_last_prompt_tokens,
        MAX(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'last_total_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'last_total_tokens')::bigint
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'total_tokens') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'total_tokens')::bigint
            ELSE 0
          END
        ) AS max_last_total_tokens,
        MAX(
          CASE
            WHEN jsonb_typeof(dp.learning_json->'context_usage') = 'object'
              AND (dp.learning_json->'context_usage'->>'context_window') ~ '^[0-9]+$'
            THEN (dp.learning_json->'context_usage'->>'context_window')::bigint
            ELSE 0
          END
        ) AS max_context_window,
        (ARRAY_AGG(dp.learning_json->'context_usage'->>'model' ORDER BY dp.revision DESC)
          FILTER (WHERE NULLIF(dp.learning_json->'context_usage'->>'model', '') IS NOT NULL))[1] AS latest_model,
        (ARRAY_AGG(dp.learning_json->'context_usage'->>'last_finish_reason' ORDER BY dp.revision DESC)
          FILTER (WHERE NULLIF(dp.learning_json->'context_usage'->>'last_finish_reason', '') IS NOT NULL))[1] AS latest_finish_reason
      FROM decision_plans dp
      WHERE dp.match_id = match_turns.match_id AND dp.turn_number = match_turns.turn_number
    ) dp_agg ON true
  `

  const TURN_TRUNCATION_AGG_JOIN_SQL = `
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) FILTER (WHERE event_kind <> 'reasoning_budget')::int AS truncation_count,
        COUNT(*) FILTER (WHERE event_kind = 'reasoning_budget')::int AS budget_hit_count
      FROM llm_truncation_events lte
      WHERE lte.match_id = match_turns.match_id AND lte.turn_number = match_turns.turn_number
    ) trunc_agg ON true
  `

  const LEGACY_STRATEGIC_REFRESH_MS_SQL = `
    CASE
      WHEN NOT COALESCE(dp_agg.has_explicit_strategic_dur, false)
        AND jsonb_typeof(match_turns.thinking_chain_json) = 'array'
      THEN COALESCE(
        (SELECT SUM(
           CASE
             WHEN (el->'payload'->>'elapsedMs') ~ '^[0-9]+(\\.[0-9]+)?$'
             THEN (el->'payload'->>'elapsedMs')::numeric
             ELSE 0
           END
         )
         FROM jsonb_array_elements(match_turns.thinking_chain_json) el
         WHERE el->>'tool_name' = 'refresh_strategic_plan'),
        0
      )
      ELSE 0
    END
  `

  const TURN_AGGREGATED_USAGE_SQL = `
    CASE
      WHEN COALESCE(dp_agg.sum_thinking_duration_ms, 0) > 0
      THEN ROUND(dp_agg.sum_thinking_duration_ms + (${LEGACY_STRATEGIC_REFRESH_MS_SQL}))::int
      ELSE match_turns.thinking_duration_ms
    END AS thinking_duration_ms,
    CASE
      WHEN COALESCE(dp_agg.has_plan_usage, false) THEN
        jsonb_strip_nulls(jsonb_build_object(
          'prompt_tokens', dp_agg.sum_prompt_tokens,
          'completion_tokens', dp_agg.sum_completion_tokens,
          'total_tokens', dp_agg.sum_total_tokens,
          'cached_tokens', dp_agg.sum_cached_tokens,
          'reasoning_tokens', dp_agg.sum_reasoning_tokens,
          'last_prompt_tokens', dp_agg.max_last_prompt_tokens,
          'last_total_tokens', dp_agg.max_last_total_tokens,
          'context_window', dp_agg.max_context_window,
          'calls', dp_agg.sum_calls,
          'truncated_calls', NULLIF(dp_agg.sum_truncated_calls, 0),
          'last_finish_reason', dp_agg.latest_finish_reason,
          'model', dp_agg.latest_model
        ))
      ELSE match_turns.context_usage_json
    END AS context_usage_json
  `

  // The review trace records adopted strategy IDs separately from all prompt candidates.
  const TURN_AGENT_METRICS_SQL = `
    CASE WHEN jsonb_typeof(thinking_chain_json) = 'array' THEN
      COALESCE(
        (SELECT jsonb_array_length(el->'payload'->'strategies')
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'review_turn_memory'
           AND jsonb_typeof(el->'payload'->'strategies') = 'array'
         ORDER BY ord DESC LIMIT 1),
        (SELECT jsonb_array_length(el->'payload'->'ids')
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'select_turn_strategies'
           AND jsonb_typeof(el->'payload'->'ids') = 'array'
         ORDER BY ord DESC LIMIT 1),
        (SELECT COUNT(*)::int
         FROM jsonb_array_elements(thinking_chain_json) el
         WHERE el->>'role' = 'strategy_match'),
        0
      )
    ELSE 0 END AS strategy_loaded_count,
    CASE WHEN jsonb_typeof(thinking_chain_json) = 'array' THEN
      COALESCE(
        (SELECT jsonb_array_length(el->'payload'->'providedStrategies')
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'review_turn_memory'
           AND jsonb_typeof(el->'payload'->'providedStrategies') = 'array'
         ORDER BY ord DESC LIMIT 1),
        (SELECT (el->'payload'->>'candidateCount')::int
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'select_turn_strategies'
           AND (el->'payload'->>'candidateCount') ~ '^[0-9]+$'
         ORDER BY ord DESC LIMIT 1),
        0
      )
    ELSE 0 END AS strategy_candidate_count,
    CASE WHEN jsonb_typeof(thinking_chain_json) = 'array' THEN
      COALESCE(
        (SELECT COALESCE(
           CASE WHEN jsonb_typeof(el->'payload'->'providedLessons') = 'array' THEN jsonb_array_length(el->'payload'->'providedLessons') END,
           CASE WHEN jsonb_typeof(el->'payload'->'lessons') = 'array' THEN jsonb_array_length(el->'payload'->'lessons') END
         )
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'review_turn_memory'
         ORDER BY ord DESC LIMIT 1),
        0
      )
    ELSE 0 END AS lesson_loaded_count,
    CASE WHEN jsonb_typeof(thinking_chain_json) = 'array' THEN
      COALESCE(
        (SELECT jsonb_array_length(el->'payload'->'appliedLessons')
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'review_turn_memory'
           AND jsonb_typeof(el->'payload'->'appliedLessons') = 'array'
         ORDER BY ord DESC LIMIT 1),
        0
      )
    ELSE 0 END AS lesson_applied_count,
    CASE WHEN jsonb_typeof(thinking_chain_json) = 'array' THEN
      COALESCE(
        (SELECT (el->'payload'->>'total_matched')::int
         FROM jsonb_array_elements(thinking_chain_json) WITH ORDINALITY AS t(el, ord)
         WHERE el->>'tool_name' = 'retrieve_civ6_knowledge'
           AND (el->'payload'->>'total_matched') ~ '^[0-9]+$'
         ORDER BY ord DESC LIMIT 1),
        0
      )
    ELSE 0 END AS knowledge_loaded_count,
    (SELECT sp.version
     FROM match_strategic_plans sp
     WHERE sp.match_id = match_turns.match_id AND sp.turn_number <= match_turns.turn_number
     ORDER BY sp.turn_number DESC, sp.version DESC
     LIMIT 1) AS strategic_plan_version,
    (SELECT sp.plan_json->>'phase_name'
     FROM match_strategic_plans sp
     WHERE sp.match_id = match_turns.match_id AND sp.turn_number <= match_turns.turn_number
     ORDER BY sp.turn_number DESC, sp.version DESC
     LIMIT 1) AS strategic_phase_name,
    (SELECT sp.plan_json->>'grand_thesis'
     FROM match_strategic_plans sp
     WHERE sp.match_id = match_turns.match_id AND sp.turn_number <= match_turns.turn_number
     ORDER BY sp.turn_number DESC, sp.version DESC
     LIMIT 1) AS strategic_grand_thesis,
    COALESCE(dp_agg.plan_revision_count, 0) AS plan_revision_count,
    COALESCE(trunc_agg.truncation_count, 0)::int AS truncation_count,
    COALESCE(trunc_agg.budget_hit_count, 0)::int AS budget_hit_count,
    CASE
      WHEN COALESCE(dp_agg.sum_thinking_duration_ms, 0) > 0
        OR COALESCE(match_turns.thinking_duration_ms, 0) > 0
        OR COALESCE(dp_agg.plan_revision_count, 0) > 0
        OR EXISTS (
          SELECT 1 FROM action_executions ae
          WHERE ae.match_id = match_turns.match_id AND ae.turn_number = match_turns.turn_number
        )
      THEN ROUND(
        GREATEST(
          COALESCE(dp_agg.sum_thinking_duration_ms, 0) + (${LEGACY_STRATEGIC_REFRESH_MS_SQL}),
          COALESCE(match_turns.thinking_duration_ms, 0)::numeric,
          COALESCE(
            EXTRACT(EPOCH FROM (
              GREATEST(
                COALESCE(
                  (SELECT MAX(ae.updated_at) FROM action_executions ae
                   WHERE ae.match_id = match_turns.match_id AND ae.turn_number = match_turns.turn_number),
                  match_turns.created_at
                ),
                COALESCE(dp_agg.max_plan_created_at, match_turns.created_at),
                COALESCE(
                  (SELECT MAX(o.observed_at) FROM observations o
                   WHERE o.match_id = match_turns.match_id AND o.turn_number = match_turns.turn_number),
                  match_turns.created_at
                )
              ) - LEAST(
                COALESCE(
                  (SELECT MIN(o.observed_at) FROM observations o
                   WHERE o.match_id = match_turns.match_id AND o.turn_number = match_turns.turn_number),
                  match_turns.created_at
                ),
                match_turns.created_at
              )
            )) * 1000.0,
            0
          )
        )
      )::int
      ELSE 0
    END AS turn_total_duration_ms
  `

  const turnDetailMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/turns\/(\d+)$/)
  if (turnDetailMatch && req.method === 'GET') {
    const matchId = decodeURIComponent(turnDetailMatch[1])
    const turnNumber = Number(turnDetailMatch[2])
    const turn = await queryOne(
      `SELECT
         match_turns.id, match_turns.match_id, match_turns.turn_number, match_turns.status,
         match_turns.summary, match_turns.action_mode_used, match_turns.unit_action_count,
         match_turns.hostile_alert_level, match_turns.resources_json, match_turns.units_json,
         match_turns.cities_json, match_turns.factions_json, match_turns.plans_json,
         match_turns.thinking_chain_json, match_turns.unit_final_actions_json,
         match_turns.map_json, match_turns.created_at,
         ${TURN_AGGREGATED_USAGE_SQL},
         ${TURN_AGENT_METRICS_SQL}
       FROM match_turns
       ${TURN_PLAN_AGG_JOIN_SQL}
       ${TURN_TRUNCATION_AGG_JOIN_SQL}
       WHERE match_turns.match_id = $1 AND match_turns.turn_number = $2`,
      [matchId, turnNumber]
    )
    if (!turn) {
      sendError(res, 404, '未找到该回合详情')
      return true
    }
    const navTurns = await queryAll<{ turn_number: number }>(
      `SELECT turn_number FROM match_turns WHERE match_id = $1 ORDER BY turn_number ASC`,
      [matchId]
    )
    sendJson(res, 200, {
      turn,
      turn_numbers: navTurns.map((r) => r.turn_number),
    })
    return true
  }

  const turnsListMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/turns$/)
  if (turnsListMatch && req.method === 'GET') {
    const matchId = decodeURIComponent(turnsListMatch[1])
    const turns = await queryAll(
      `SELECT
         match_turns.id, match_turns.match_id, match_turns.turn_number, match_turns.status,
         match_turns.summary, match_turns.action_mode_used, match_turns.unit_action_count,
         match_turns.hostile_alert_level, match_turns.resources_json, match_turns.units_json,
         match_turns.cities_json, match_turns.factions_json, match_turns.plans_json,
         match_turns.unit_final_actions_json,
         ${TURN_AGGREGATED_USAGE_SQL},
         ${TURN_AGENT_METRICS_SQL},
         match_turns.created_at
       FROM match_turns
       ${TURN_PLAN_AGG_JOIN_SQL}
       ${TURN_TRUNCATION_AGG_JOIN_SQL}
       WHERE match_turns.match_id = $1
       ORDER BY match_turns.turn_number DESC`,
      [matchId]
    )
    sendJson(res, 200, { items: turns })
    return true
  }

  // GET / PATCH /api/matches/:id/strategic-plan and POST /api/matches/:id/strategic-plan/refresh
  const strategicRefreshMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/strategic-plan\/refresh$/)
  if (strategicRefreshMatch && req.method === 'POST') {
    const matchId = decodeURIComponent(strategicRefreshMatch[1])
    const body = await readJsonBody<{ user_note?: string }>(req)
    const match = await queryOne<{
      id: string
      status: string
      external_match_id: string
      ruleset: string
      current_turn: number
    }>(`SELECT id, status, external_match_id, ruleset, current_turn FROM matches WHERE id = $1`, [matchId])
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const cfg = await queryOne<{
      victory_goal: string
      intent_style: string
      hard_constraints: string[]
      enable_long_term_plan: boolean
    }>(`SELECT victory_goal, intent_style, hard_constraints, enable_long_term_plan FROM match_configs WHERE match_id = $1`, [matchId])

    // Prefer live observation when ongoing; otherwise use the latest trusted observation from DB
    let world: WorldState | null = null
    let inspect = null as ReturnType<typeof restoreInspect> | null
    if (match.status === 'ongoing') {
      const liveObs = await captureTrustedWorldState({ maxAttempts: 2, retryDelayMs: 250, snapshotRecoveryWaitMs: 0 })
      if (liveObs.ok && (!match.external_match_id || liveObs.world.session === match.external_match_id)) {
        world = liveObs.world
        inspect = liveObs.rawInspect
        await persistObservation(world, matchId)
      }
    }
    if (!world) {
      const obsRow = await queryOne<{ world_json: WorldState }>(
        `SELECT world_json FROM observations
         WHERE match_id = $1 AND quality = 'trusted'
         ORDER BY turn_number DESC, observed_at DESC
         LIMIT 1`,
        [matchId],
      )
      if (!obsRow?.world_json) {
        sendError(res, 400, '尚无可信局势观测，请先同步实机回合')
        return true
      }
      world = obsRow.world_json
      inspect = restoreInspect(world)
    }

    const branchRows = await frames(matchId, world)
    const commitments = reconcileCommitments(world, branchRows)
    const latestPlan = await getLatestStrategicPlan(matchId, {
      session: world.session,
      player: world.player,
      ruleset: world.ruleset,
      maxTurn: world.turn,
    })
    const guardCount = Object.values(world.units || {}).filter(defender).length
    const isCrisis = world.visibleHostiles.some((h) => (h.distance_to_own_city ?? 99) <= 3) && guardCount <= 1
    const prevProgress = latestPlan
      ? evaluateStrategicProgress(world, latestPlan.plan_json, {
          victoryGoal: cfg?.victory_goal || '科技胜利',
          crisis: isCrisis,
        }).progress
      : null

    const userNote = typeof body.user_note === 'string' && body.user_note.trim() ? body.user_note.trim() : undefined
    const generated = await generateStrategicPlan({
      matchId,
      world,
      inspect: inspect!,
      triggerReason: 'user_edit',
      triggerDetail: userNote ? `玩家要求重算战略：${userNote}` : '玩家手动触发战略重算',
      config: {
        victory_goal: cfg?.victory_goal || '科技胜利',
        intent_style: cfg?.intent_style || '稳健开局 · 防守反击',
        hard_constraints: cfg?.hard_constraints || [],
      },
      previousPlan: latestPlan,
      previousProgress: prevProgress,
      commitments,
      sites: world.matchMeta?.leader_type === 'LEADER_QIN' ? confirmedSites(branchRows) : undefined,
      userNote,
    })
    if (!generated.doc) {
      sendError(res, 502, generated.parseError || '模型未能生成合法的长期战略 JSON，已保留原有战略')
      return true
    }

    const freshEval = evaluateStrategicProgress(world, generated.doc, {
      victoryGoal: cfg?.victory_goal || '科技胜利',
      crisis: isCrisis,
    })
    const saved = await saveStrategicPlanVersion({
      matchId,
      session: world.session,
      player: world.player,
      ruleset: world.ruleset,
      turnNumber: world.turn,
      triggerReason: 'user_edit',
      victoryGoal: cfg?.victory_goal || '科技胜利',
      lockedByUser: latestPlan?.locked_by_user ?? false,
      plan: freshEval.updatedDoc,
      progress: freshEval.progress,
    })
    broadcastMatchEvent(matchId, 'strategic_plan_updated', {
      version: saved.version,
      turnNumber: world.turn,
    })
    const history = await listStrategicPlanHistory(matchId, {
      session: world.session,
      player: world.player,
      ruleset: world.ruleset,
    })
    sendJson(res, 200, {
      enabled: cfg?.enable_long_term_plan ?? true,
      current: saved,
      history,
      commitments,
      elapsed_ms: generated.elapsedMs,
    })
    return true
  }

  const strategicPlanMatch = url.pathname.match(/^\/api\/matches\/([^/]+)\/strategic-plan$/)
  if (strategicPlanMatch) {
    const matchId = decodeURIComponent(strategicPlanMatch[1])
    const match = await queryOne<{ id: string; external_match_id: string; ruleset: string }>(
      `SELECT id, external_match_id, ruleset FROM matches WHERE id = $1`,
      [matchId],
    )
    if (!match) {
      sendError(res, 404, '未找到对局')
      return true
    }
    const cfg = await queryOne<{ victory_goal: string; enable_long_term_plan: boolean }>(
      `SELECT victory_goal, enable_long_term_plan FROM match_configs WHERE match_id = $1`,
      [matchId],
    )

    if (req.method === 'GET') {
      const turnParamRaw = url.searchParams.get('turn')
      const turnParam =
        turnParamRaw !== null && turnParamRaw.trim() !== '' && Number.isInteger(Number(turnParamRaw))
          ? Number(turnParamRaw)
          : null

      const obsRow = turnParam !== null
        ? await queryOne<{ world_json: WorldState }>(
            `SELECT world_json FROM observations
             WHERE match_id = $1 AND quality = 'trusted' AND turn_number <= $2
             ORDER BY turn_number DESC, observed_at DESC
             LIMIT 1`,
            [matchId, turnParam],
          )
        : await queryOne<{ world_json: WorldState }>(
            `SELECT world_json FROM observations
             WHERE match_id = $1 AND quality = 'trusted'
             ORDER BY turn_number DESC, observed_at DESC
             LIMIT 1`,
            [matchId],
          )
      const scopedWorld = obsRow?.world_json ?? null
      const branch = scopedWorld
        ? { session: scopedWorld.session, player: scopedWorld.player, ruleset: scopedWorld.ruleset }
        : match.external_match_id
          ? { session: match.external_match_id, ruleset: match.ruleset }
          : undefined
      const history = await listStrategicPlanHistory(matchId, branch)
      const latestVersion = history[0]?.version ?? null
      let current =
        turnParam !== null && scopedWorld
          ? await getLatestStrategicPlan(matchId, {
              session: scopedWorld.session,
              player: scopedWorld.player,
              ruleset: scopedWorld.ruleset,
              maxTurn: turnParam,
            })
          : turnParam !== null
            ? history.find((h) => h.turn_number <= turnParam) ?? null
            : history[0] ?? (await getLatestStrategicPlanForMatch(matchId))

      // If viewing an early turn before the first plan was generated, keep current null unless queried without turn
      if (current && scopedWorld && turnParam !== null) {
        const guardCount = Object.values(scopedWorld.units || {}).filter(defender).length
        const isCrisis =
          scopedWorld.visibleHostiles.some((h) => (h.distance_to_own_city ?? 99) <= 3) && guardCount <= 1
        const evaluated = evaluateStrategicProgress(scopedWorld, current.plan_json, {
          victoryGoal: cfg?.victory_goal || current.victory_goal,
          crisis: isCrisis,
        })
        current = {
          ...current,
          plan_json: evaluated.updatedDoc,
          progress_json: evaluated.progress,
        }
      }

      const commitments = scopedWorld ? reconcileCommitments(scopedWorld, await frames(matchId, scopedWorld)) : null
      sendJson(res, 200, {
        enabled: cfg?.enable_long_term_plan ?? true,
        turn_scoped: turnParam,
        latest_version: latestVersion,
        current: current ?? null,
        history,
        commitments,
      })
      return true
    }

    if (req.method === 'PATCH') {
      const body = await readJsonBody<{
        plan_id?: string
        locked_by_user?: boolean
        phase_name?: string
        grand_thesis?: string
        plan_updates?: unknown[]
      }>(req)
      const current = body.plan_id
        ? await queryOne<StrategicPlanRecord>(
            `SELECT * FROM match_strategic_plans WHERE id = $1 AND match_id = $2`,
            [body.plan_id, matchId],
          )
        : await getLatestStrategicPlanForMatch(matchId)
      if (!current) {
        sendError(res, 404, '尚无已生成的长期战略版本，请先点击「重新推演本局战略」')
        return true
      }
      let nextDoc: StrategicPlanDoc = { ...current.plan_json }
      let docChanged = false
      if (typeof body.phase_name === 'string' && body.phase_name.trim()) {
        nextDoc.phase_name = body.phase_name.trim().slice(0, 48)
        docChanged = true
      }
      if (typeof body.grand_thesis === 'string' && body.grand_thesis.trim()) {
        nextDoc.grand_thesis = body.grand_thesis.trim().slice(0, 220)
        docChanged = true
      }
      const parsedUpdates = parsePlanUpdates(body.plan_updates, current.turn_number)
      if (parsedUpdates.length > 0) {
        const applied = applyPlanUpdatesToDoc(nextDoc, parsedUpdates, current.turn_number, false)
        if (applied.changed) {
          nextDoc = applied.doc
          docChanged = true
        }
      }

      let nextProgress = undefined
      if (docChanged) {
        const obsRow = await queryOne<{ world_json: WorldState }>(
          `SELECT world_json FROM observations
           WHERE match_id = $1 AND quality = 'trusted'
           ORDER BY turn_number DESC, observed_at DESC
           LIMIT 1`,
          [matchId],
        )
        if (obsRow?.world_json) {
          const w = obsRow.world_json
          const guardCount = Object.values(w.units || {}).filter(defender).length
          const isCrisis = w.visibleHostiles.some((h) => (h.distance_to_own_city ?? 99) <= 3) && guardCount <= 1
          const reEval = evaluateStrategicProgress(w, nextDoc, {
            victoryGoal: cfg?.victory_goal || current.victory_goal,
            crisis: isCrisis,
          })
          nextDoc = reEval.updatedDoc
          nextProgress = reEval.progress
        }
      }

      const updated = await updateStrategicPlanInPlace(current.id, {
        ...(docChanged ? { plan: nextDoc } : {}),
        ...(nextProgress ? { progress: nextProgress } : {}),
        ...(typeof body.locked_by_user === 'boolean' ? { lockedByUser: body.locked_by_user } : {}),
      })
      broadcastMatchEvent(matchId, 'strategic_plan_updated', {
        version: updated?.version ?? current.version,
        turnNumber: current.turn_number,
      })
      const history = await listStrategicPlanHistory(matchId, {
        session: current.session,
        player: current.player,
        ruleset: current.ruleset,
      })
      sendJson(res, 200, {
        enabled: cfg?.enable_long_term_plan ?? true,
        current: updated ?? current,
        history,
      })
      return true
    }
  }

  const matchDetailMatch = url.pathname.match(/^\/api\/matches\/([^/]+)$/)
  if (matchDetailMatch) {
    const matchId = decodeURIComponent(matchDetailMatch[1])
    if (req.method === 'DELETE') {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const del = await client.query<{ experiment_group: string }>(
          `DELETE FROM matches WHERE id = $1 RETURNING experiment_group`,
          [matchId],
        )
        if (!del.rowCount) {
          await client.query('ROLLBACK')
          sendError(res, 404, '未找到对局')
          return true
        }
        const deletedGroup = del.rows[0]?.experiment_group || ''
        if (deletedGroup) {
          await resequenceExperimentGroup(client, deletedGroup)
        }
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      } finally {
        client.release()
      }
      sendJson(res, 200, { deleted: true, id: matchId })
      return true
    }
    if (req.method === 'GET') {
      const match = await queryOne(`SELECT * FROM matches WHERE id = $1`, [matchId])
      if (!match) {
        sendError(res, 404, '未找到对局')
        return true
      }
      const [config, turns, truncations] = await Promise.all([
        queryOne(`SELECT * FROM match_configs WHERE match_id = $1`, [matchId]),
        queryAll(
          `SELECT
             match_turns.id, match_turns.match_id, match_turns.turn_number, match_turns.status,
             match_turns.summary, match_turns.action_mode_used, match_turns.unit_action_count,
             match_turns.hostile_alert_level, match_turns.resources_json,
             jsonb_array_length(match_turns.units_json) AS unit_count,
             jsonb_array_length(match_turns.cities_json) AS city_count,
             match_turns.unit_final_actions_json,
             ${TURN_AGGREGATED_USAGE_SQL},
             ${TURN_AGENT_METRICS_SQL},
             match_turns.created_at
           FROM match_turns
           ${TURN_PLAN_AGG_JOIN_SQL}
           ${TURN_TRUNCATION_AGG_JOIN_SQL}
           WHERE match_turns.match_id = $1
           ORDER BY match_turns.turn_number DESC`,
          [matchId]
        ),
        getMatchLlmTruncationSummary(matchId, 100),
      ])
      sendJson(res, 200, { match, config, turns, truncations })
      return true
    }
  }

  return false
}
