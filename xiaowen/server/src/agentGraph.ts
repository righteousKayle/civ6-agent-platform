import { gameOutcome } from "./domain/cityHealth.js"
import { EVALUATOR_VERSION } from "./learning/evaluator.js"
import { frozenProtocol, modelIdentity, knowledgeFingerprint, type FrozenProtocol } from "./learning/experimentProtocol.js"
import { describeUnitProgression } from './domain/unitProgression.js'
import { learn, selectStrategies, type Strategy } from './learning/review.js'
import { risks, VERSION } from './learning/policy.js'
import { recordLessonApplications } from './learning/lifecycle.js'
import {
  registerLiveBusyChecker,
  registerLiveRunChecker,
  registerTurnUpdatedNotifier,
  runPendingStageMacroAuditIfDue,
  scheduleAutonomousLearning,
} from './learning/autoGate.js'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { pool, queryAll, queryOne } from './db.js'
import { CONFIG } from './config.js'
import { buildMapPayloadFromLive, buildTurnPayloadFromLive } from './bridge/snapshotMapper.js'
import { fetchLiveMapSnapshot, type LiveGameStateResult, type LiveInspectResult, type LiveMapSnapshot } from './bridge/mcpClient.js'
import { captureTrustedWorldState, persistObservation, type WorldState } from './domain/world.js'
import { reviewedPlan } from './learning/planning.js'
import { MAX_SAME_TURN_PHASES } from './agent/turnAdvisor.js'
import type { PreparedTurnPlan } from './agent/preparedPlan.js'
import {
  applyPlanUpdatesToDoc,
  buildTurnStrategicContext,
  evaluateStrategicProgress,
  extendStrategicPlanForNewCities,
  extractPreviouslyCrisis,
  generateStrategicPlan,
  getLatestStrategicPlan,
  saveStrategicPlanVersion,
  sanitizeStrategicPlanForWorld,
  shouldRefreshStrategicPlan,
  updateStrategicPlanInPlace,
  type StrategicPlanRecord,
  type StrategicProgressSnapshot,
} from './agent/strategicPlanner.js'
import { describeModelRequest, extractJsonObject, mergeTurnContextUsage, notifyModelAdmissionChanged, registerBackgroundModelAdmission, runBackgroundModelWindow, streamLocalChatCompletion, type ModelRequestProfile, type TurnContextUsage } from './agent/llmClient.js'
import { ADAPTIVE_POLICY_VERSION, DEFAULT_THINKING_INTENSITY, verifiedDeferredBatch } from './agent/planningEffort.js'
import { frames } from './learning/review.js'
import { defender } from './learning/policy.js'
import {
  executeVerifiedAction,
  extractPlannedBaseline,
  resolveEffectivePlannedBaseline,
} from './execution/executor.js'

export type AgentPhase =
  'idle' | 'observing' | 'thinking' | 'waiting_human' | 'executing' | 'paused' | 'finished' | 'error'

export interface AgentRuntimeStatus {
  matchId: string
  running: boolean
  phase: AgentPhase
  phaseDetail: string
  turnNumber: number
  actionMode: 'auto' | 'manual' | 'advise_only'
  waitingForHuman: boolean
  paused: boolean
  lastError: string
  updatedAt: string
}

const AgentState = Annotation.Root({
  matchId: Annotation<string>(),
  turnNumber: Annotation<number>({ reducer: (_, b) => b, default: () => 1 }),
  session: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  actionMode: Annotation<'auto' | 'manual' | 'advise_only'>({
    reducer: (_, b) => b,
    default: () => 'manual',
  }),
  userInstruction: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  lastError: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  nextRoute: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  shouldStop: Annotation<boolean>({ reducer: (_, b) => b, default: () => false }),
  pendingStepsCount: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  approvedTurn: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  sameTurnLoops: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  sameTurnPhases: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  turnContinuationNote: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  turnUserInstruction: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  deferredEndTurn: Annotation<boolean>({ reducer: (_, b) => b, default: () => false }),
  planId: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  observationId: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
  lastFailureSignature: Annotation<string>({ reducer: (_, b) => b, default: () => '' }),
})

type AgentStateType = typeof AgentState.State

function formatNowTime(): string {
  return new Date().toTimeString().slice(0, 8)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Preserve all already-executed/resolved steps in the current turn while replacing only
 * unexecuted draft steps (`awaiting_confirm` / `advised_only`) with the newly planned phase.
 */
export function mergeTurnActionsForPhase<T extends Record<string, unknown>>(
  priorActions: unknown,
  nextPlannedSteps: T[]
): Array<Record<string, unknown>> {
  const preserved: Array<Record<string, unknown>> = []
  const seenStepIds = new Set<string>()
  if (Array.isArray(priorActions)) {
    for (const item of priorActions) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const status = String(row.execution_status || '')
      if (status === 'awaiting_confirm' || status === 'advised_only') continue
      const sid = typeof row.step_id === 'string' ? row.step_id : ''
      if (sid && seenStepIds.has(sid)) continue
      if (sid) seenStepIds.add(sid)
      preserved.push(row)
    }
  }
  for (const step of nextPlannedSteps) {
    const sid = typeof step.step_id === 'string' ? step.step_id : ''
    if (sid && seenStepIds.has(sid)) continue
    if (sid) seenStepIds.add(sid)
    preserved.push(step)
  }
  return preserved
}

export interface LiveStreamSnapshot {
  active: boolean
  kind: 'plan' | 'qa'
  turnNumber: number
  reasoning: string
  content: string
  elapsedMs: number
  totalElapsedMs?: number
  modelRequest?: ModelRequestProfile
}

const runtimeMap = new Map<string, AgentRuntimeStatus>()
registerLiveBusyChecker(() =>
  Array.from(runtimeMap.values()).some((s) => s.running && s.phase === 'thinking'),
)
registerLiveRunChecker(() => Array.from(runtimeMap.values()).some((s) => s.running))
registerBackgroundModelAdmission(() => !Array.from(runtimeMap.values()).some(s => s.running))
registerTurnUpdatedNotifier((matchId, turnNumber) => {
  broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
})
const pauseFlags = new Set<string>()
// Interrupted LangGraph nodes restart from the top. Consume the resume
// command before considering automatic execution of the previous plan.
const resumingGate = new Set<string>()
const activePromises = new Map<string, Promise<void>>()
const streamBuffers = new Map<string, LiveStreamSnapshot>()
const sseSubscribers = new Map<string, Set<http.ServerResponse>>()
const RECENT_OBSERVE_TTL_MS = 5000
const recentObserveCache = new Map<
  string,
  {
    observationId: string
    world: WorldState
    rawState: LiveGameStateResult
    rawInspect: LiveInspectResult
    rawMap: LiveMapSnapshot | null
    capturedAtMs: number
    observationMs: number
    history: Promise<Awaited<ReturnType<typeof frames>> | undefined>
  }
>()

function writeSse(res: http.ServerResponse, event: string, data: unknown): void {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch {
    // client disconnected
  }
}

export function broadcastMatchEvent(matchId: string, event: string, data: unknown): void {
  const subs = sseSubscribers.get(matchId)
  if (!subs || subs.size === 0) return
  for (const res of subs) {
    writeSse(res, event, data)
  }
}

export function updateLiveStream(matchId: string, snap: LiveStreamSnapshot): void {
  streamBuffers.set(matchId, snap)
  broadcastMatchEvent(matchId, 'stream', snap)
}

export function createLiveCompletionReporter(
  matchId: string,
  turnNumber: number,
  kind: LiveStreamSnapshot['kind'],
  thinkingIntensity?: string,
) {
  const requests: ModelRequestProfile[] = []
  let completedElapsedMs = 0
  const completionFn: typeof streamLocalChatCompletion = async (args) => {
    const modelRequest = describeModelRequest({ ...args, thinkingIntensity })
    requests.push(modelRequest)
    const elapsedBeforeRequest = completedElapsedMs
    const startedAt = Date.now()
    const publish = (reasoning: string, content: string, elapsedMs: number) => {
      updateLiveStream(matchId, {
        active: true, kind, turnNumber, reasoning, content, elapsedMs,
        totalElapsedMs: elapsedBeforeRequest + elapsedMs, modelRequest,
      })
    }
    publish('', '', 0)
    let lastEmitAt = 0
    try {
      const result = await streamLocalChatCompletion({
        ...args,
        matchId: args.matchId ?? matchId,
        onRequestStart: (queueWaitMs) => {
          modelRequest.queueWaitMs = queueWaitMs
          args.onRequestStart?.(queueWaitMs)
          publish('', '', 0)
        },
        onDelta: (ev) => {
          args.onDelta?.(ev)
          const now = Date.now()
          if (now - lastEmitAt >= 80) {
            lastEmitAt = now
            publish(ev.reasoningTotal, ev.contentTotal, ev.elapsedMs)
          }
        },
      })
      Object.assign(modelRequest, {
        queueWaitMs: result.queue_wait_ms,
        elapsedMs: result.elapsed_ms,
        firstTokenMs: result.first_token_ms,
        promptTokens: result.usage?.prompt_tokens,
        completionTokens: result.usage?.completion_tokens,
        reasoningTokens: result.usage?.reasoning_tokens,
        finishReason: result.finish_reason,
        budgetReached: result.budget_reached,
        outputTruncated: result.truncated,
        runawayOutput: result.runaway_output,
        incompleteStream: result.incomplete_stream,
        ...(/^(turn_advisor|strategic_plan)/.test(args.callSite || '') ? {
          parseFailed: !extractJsonObject(result.content),
        } : {}),
      })
      publish(result.reasoning, result.content, result.elapsed_ms)
      completedElapsedMs += result.elapsed_ms
      return result
    } catch (err) {
      completedElapsedMs += Date.now() - startedAt
      throw err
    }
  }
  return { requests, completionFn, get elapsedMs() { return completedElapsedMs } }
}

export function clearLiveStream(matchId: string, turnNumber: number): void {
  const empty: LiveStreamSnapshot = {
    active: false,
    kind: 'plan',
    turnNumber,
    reasoning: '',
    content: '',
    elapsedMs: 0,
  }
  streamBuffers.set(matchId, empty)
  broadcastMatchEvent(matchId, 'stream', empty)
}

export async function subscribeMatchStream(
  matchId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })

  let subs = sseSubscribers.get(matchId)
  if (!subs) {
    subs = new Set()
    sseSubscribers.set(matchId, subs)
  }
  subs.add(res)

  // Immediately push current status + any in-progress thinking buffer
  const status = await getAgentStatus(matchId)
  writeSse(res, 'status', status)
  const buf = streamBuffers.get(matchId)
  if (buf && buf.active) {
    writeSse(res, 'stream', buf)
  }

  const heartbeat = setInterval(() => {
    try {
      res.write(': keep-alive\n\n')
    } catch {
      clearInterval(heartbeat)
    }
  }, 15000)

  req.on('close', () => {
    clearInterval(heartbeat)
    subs?.delete(res)
  })
}

function updateRuntime(matchId: string, patch: Partial<AgentRuntimeStatus>): AgentRuntimeStatus {
  const prev: AgentRuntimeStatus = runtimeMap.get(matchId) || {
    matchId,
    running: false,
    phase: 'idle',
    phaseDetail: '等待启动',
    turnNumber: 1,
    actionMode: 'manual',
    waitingForHuman: false,
    paused: false,
    lastError: '',
    updatedAt: new Date().toISOString(),
  }
  const next: AgentRuntimeStatus = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  }
  runtimeMap.set(matchId, next)
  if (prev.running !== next.running) notifyModelAdmissionChanged()
  broadcastMatchEvent(matchId, 'status', next)
  return next
}

async function loadMatchConfig(matchId: string) {
  const stored = await queryOne<{
    load_all_strategies: boolean
    disabled_strategy_ids: string[]
    victory_goal: string
    intent_style: string
    auto_stop_turn: number | null
    style_tags: string[]
    hard_constraints: string[]
    thinking_intensity: string
    thinking_scope: string[]
    action_mode: 'auto' | 'manual' | 'advise_only'
    enable_long_term_plan: boolean
  }>(`SELECT * FROM match_configs WHERE match_id = $1`, [matchId])

  const protocol = await frozenProtocol(matchId)
  const cfg = protocol && stored ? { ...stored, ...protocol.config_json, auto_stop_turn: protocol.checkpoint } as typeof stored : stored
  return {
    load_all_strategies: cfg?.load_all_strategies ?? true,
    disabled_strategy_ids: cfg?.disabled_strategy_ids ?? [],
    victory_goal: cfg?.victory_goal || '科技胜利',
    intent_style: cfg?.intent_style || '稳健开局 · 防守反击',
    auto_stop_turn: cfg?.auto_stop_turn ?? null,
    style_tags: cfg?.style_tags ?? [],
    hard_constraints: cfg?.hard_constraints ?? [],
    thinking_intensity: cfg?.thinking_intensity || DEFAULT_THINKING_INTENSITY,
    thinking_scope: cfg?.thinking_scope ?? ['tactical', 'economy', 'diplomacy', 'grand_strategy'],
    action_mode: (cfg?.action_mode || 'manual') as 'auto' | 'manual' | 'advise_only',
    enable_long_term_plan: cfg?.enable_long_term_plan ?? true,
  }
}

async function loadTurnStrategyCandidates(
  cfg: Awaited<ReturnType<typeof loadMatchConfig>>,
  world: WorldState,
  protocol: FrozenProtocol | null,
): Promise<Strategy[]> {
  const strategies = protocol?.strategies_json ?? (cfg.load_all_strategies
    ? await queryAll<Strategy>(
        `SELECT id,title,category,trigger_condition,steps,abandon_condition,confidence,priority
         FROM strategies WHERE enabled AND ruleset=$1 AND NOT (id=ANY($2::text[])) ORDER BY priority DESC,id`,
        [world.ruleset, cfg.disabled_strategy_ids],
      )
    : [])
  return selectStrategies(strategies, world)
}

function strategicPlanSnapshot(record: StrategicPlanRecord | null | undefined) {
  return record ? { id: record.id, version: record.version, locked_by_user: record.locked_by_user, plan: record.plan_json } : null
}

const lastLearningWindow = new Map<string, string>()
async function grantCheckpointLearning(matchId: string, session: string, turn: number, actionMode: string): Promise<void> {
  if (actionMode !== 'auto' || turn % 10 !== 0 || pauseFlags.has(matchId) || await frozenProtocol(matchId)) return
  const marker = `${session}:${turn}`
  if (lastLearningWindow.get(matchId) === marker) return
  updateRuntime(matchId, { phaseDetail: `T${turn} 已结算，检查后台学习推理队列` })
  if (await runBackgroundModelWindow()) lastLearningWindow.set(matchId, marker)
}

async function trackedLoadSession(matchId: string): Promise<string | undefined> {
  const match = await queryOne<{ external_match_id: string }>(
    "SELECT external_match_id FROM matches WHERE id = $1 AND save_identity <> ''",
    [matchId],
  )
  return match?.external_match_id
}

function pauseAfterLoadChange(
  matchId: string,
  actionMode: AgentRuntimeStatus['actionMode'],
): Partial<AgentStateType> {
  const message = '实机已切换对局或读档。请接入实机创建新记录。'
  updateRuntime(matchId, {
    running: false,
    phase: 'paused',
    phaseDetail: message,
    lastError: message,
    paused: true,
    waitingForHuman: false,
  })
  return { actionMode, lastError: message, shouldStop: true, pendingStepsCount: 0 }
}

async function observeNode(state: AgentStateType): Promise<Partial<AgentStateType>> {
  const { matchId } = state
  const observedStartedAt = Date.now()
  const cfg = await loadMatchConfig(matchId)
  updateRuntime(matchId, {
    running: true,
    phase: 'observing',
    phaseDetail: '正在同步实机最新局势...',
    actionMode: cfg.action_mode,
    waitingForHuman: false,
    lastError: '',
  })

  let obs = await captureTrustedWorldState({ maxAttempts: 3, retryDelayMs: 350 })
  if (!obs.ok) {
    const msg = `观测未就绪（${obs.code}）：${obs.detail}。保留上次可信画面，已暂停等待同步。`
    updateRuntime(matchId, {
      running: false,
      phase: 'paused',
      phaseDetail: msg,
      lastError: msg,
      paused: true,
      waitingForHuman: false,
    })
    return {
      actionMode: cfg.action_mode,
      lastError: msg,
      shouldStop: true,
    }
  }

  const session = await trackedLoadSession(matchId)
  let { world, rawState: gameState, rawInspect: inspect } = obs
  if (session && world.session !== session) return pauseAfterLoadChange(matchId, cfg.action_mode)
  await persistObservation(world, matchId)

  // Auto-dismiss EXIT-only diplomacy acknowledgment popups (e.g., DIPLOMATIC_KUDO,
  // AI_ACCEPT_DEAL) in auto mode without burning a full LLM thinking cycle.
  if (cfg.action_mode === 'auto' && !world.finished) {
    const matchHostRow = await queryOne<{ host_name: string }>(
      `SELECT host_name FROM matches WHERE id = $1`,
      [matchId]
    )
    const hostName = matchHostRow?.host_name || CONFIG.defaultGameHost
    for (let dismissAttempt = 0; dismissAttempt < 3; dismissAttempt++) {
      if (pauseFlags.has(matchId)) break
      const dlg = world.dialogue
      const isExitOnly = Boolean(
        dlg &&
          Array.isArray(dlg.choices) &&
          dlg.choices.length === 1 &&
          dlg.choices[0] === 'EXIT'
      )
      if (!isExitOnly || !dlg) break
      updateRuntime(matchId, {
        running: true,
        phase: 'executing',
        phaseDetail: `正在自动关闭外交确认弹窗（${dlg.type || 'dialogue'}）...`,
        turnNumber: world.turn,
      })
      const dismissOutcome = await executeVerifiedAction({
        matchId,
        stepId: `auto-exit-${world.turn}-${dlg.id}-${dlg.serial}`,
        actionCode: 'respond_to_dialogue',
        actionLabel: `关闭外交弹窗（${dlg.type}）`,
        parameters: {
          dialogue_id: dlg.id,
          statement_serial: dlg.serial,
          choice: 'EXIT',
        },
        expectedSession: world.session,
        expectedTurn: world.turn,
        actionMode: 'auto',
        host: hostName,
      })
      if (dismissOutcome.status !== 'confirmed') break
      const refreshed = await captureTrustedWorldState({ maxAttempts: 2, retryDelayMs: 300, snapshotRecoveryWaitMs: 0 })
      if (!refreshed.ok) break
      if (session && refreshed.world.session !== session) return pauseAfterLoadChange(matchId, cfg.action_mode)
      obs = refreshed
      world = refreshed.world
      gameState = refreshed.rawState
      inspect = refreshed.rawInspect
      await persistObservation(world, matchId)
    }
  }

  // If it's not the local player's turn yet (e.g. AI turn processing or game popup),
  // allow immediate entry into plan_and_think if an actionable diplomacy dialogue is open;
  // otherwise wait briefly instead of immediately looping.
  const hasActionableDiplomacy = () => Boolean(world.dialogue?.choices?.length ||
    world.diplomacyDetails?.some(d => d.incoming_deal))
  const hasActionableDialogue = hasActionableDiplomacy()
  if (!world.finished && !world.active && !hasActionableDialogue) {
    updateRuntime(matchId, {
      running: true,
      phase: 'observing',
      phaseDetail: `T${world.turn} 非本地玩家回合（等待 AI 回合或弹窗处理）...`,
      turnNumber: world.turn,
    })
    for (let attempt = 0; attempt < 20; attempt++) {
      if (pauseFlags.has(matchId)) break
      await sleep(1500)
      const next = await captureTrustedWorldState({ maxAttempts: 1, snapshotRecoveryWaitMs: 0 })
      if (!next.ok) continue
      if (session && next.world.session !== session) return pauseAfterLoadChange(matchId, cfg.action_mode)
      obs = next
      world = next.world
      gameState = next.rawState
      inspect = next.rawInspect
      await persistObservation(world, matchId)
      const nextDlg = world.dialogue
      if (
        cfg.action_mode === 'auto' &&
        nextDlg &&
        Array.isArray(nextDlg.choices) &&
        nextDlg.choices.length === 1 &&
        nextDlg.choices[0] === 'EXIT'
      ) {
        const matchHostRow = await queryOne<{ host_name: string }>(
          `SELECT host_name FROM matches WHERE id = $1`,
          [matchId]
        )
        await executeVerifiedAction({
          matchId,
          stepId: `auto-exit-${world.turn}-${nextDlg.id}-${nextDlg.serial}`,
          actionCode: 'respond_to_dialogue',
          actionLabel: `关闭外交弹窗（${nextDlg.type}）`,
          parameters: {
            dialogue_id: nextDlg.id,
            statement_serial: nextDlg.serial,
            choice: 'EXIT',
          },
          expectedSession: world.session,
          expectedTurn: world.turn,
          actionMode: 'auto',
          host: matchHostRow?.host_name || CONFIG.defaultGameHost,
        })
        continue
      }
      const nextHasDlg = hasActionableDiplomacy()
      if (world.finished || world.active || nextHasDlg) break
    }
    const finalHasDlg = hasActionableDiplomacy()
    if (!world.finished && !world.active && !finalHasDlg) {
      const msg = `T${world.turn} 仍非本地玩家回合（active=false），可能卡在 AI 回合或游戏内弹窗，已自动暂停避免死循环。`
      updateRuntime(matchId, {
        running: false,
        phase: 'paused',
        phaseDetail: msg,
        lastError: msg,
        paused: true,
        waitingForHuman: false,
      })
      return {
        turnNumber: world.turn,
        session: world.session,
        observationId: world.observationId,
        actionMode: cfg.action_mode,
        lastError: msg,
        shouldStop: true,
      }
    }
  }

  // Guard against unbounded same-turn loops when turn fails to advance.
  if (!world.finished && state.turnNumber === world.turn && state.sameTurnLoops >= 3) {
    const msg = `T${world.turn} 连续 ${state.sameTurnLoops} 次未推进回合，已自动暂停避免死循环。`
    updateRuntime(matchId, {
      running: false,
      phase: 'paused',
      phaseDetail: msg,
      lastError: msg,
      paused: true,
      waitingForHuman: false,
    })
    return {
      turnNumber: world.turn,
      session: world.session,
      observationId: world.observationId,
      actionMode: cfg.action_mode,
      lastError: msg,
      shouldStop: true,
    }
  }

  const history = frames(matchId, world).catch(() => undefined)
  const rawMap = await fetchLiveMapSnapshot()
  recentObserveCache.set(matchId, {
    observationId: world.observationId,
    world,
    rawState: gameState,
    rawInspect: inspect,
    rawMap, history,
    capturedAtMs: Date.now(),
    observationMs: Date.now() - observedStartedAt,
  })
  const payload = buildTurnPayloadFromLive(gameState, inspect)
  const mapPayload = buildMapPayloadFromLive(rawMap, inspect)

  const existing = await queryOne<{
    thinking_chain_json: unknown[]
    unit_final_actions_json: unknown[]
    thinking_duration_ms: number
    summary: string
    status: string
  }>(
    `SELECT thinking_chain_json, unit_final_actions_json, thinking_duration_ms, summary, status
     FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
    [matchId, payload.turnNumber]
  )

  const initChain =
    Array.isArray(existing?.thinking_chain_json) && existing.thinking_chain_json.length > 0
      ? existing.thinking_chain_json
      : [
          {
            id: `sys-obs-${Date.now()}`,
            role: 'system',
            title: `自动接入回合 T${payload.turnNumber}`,
            timestamp: formatNowTime(),
            content: `实机快照同步：${payload.units.length} 个单位、${payload.cities.length} 座城市，阻塞项 ${inspect.blocker || '无'}。小文即将自动开始思考。`,
          },
        ]

  await pool.query(
    `INSERT INTO match_turns (
       match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
       unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
       factions_json, plans_json, thinking_chain_json, unit_final_actions_json, map_json
     ) VALUES ($1,$2,'thinking',$3,$4,0,0,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,'[]'::jsonb,$12::jsonb)
     ON CONFLICT (match_id, turn_number) DO UPDATE SET
       hostile_alert_level = EXCLUDED.hostile_alert_level,
       resources_json = EXCLUDED.resources_json,
       units_json = EXCLUDED.units_json,
       cities_json = EXCLUDED.cities_json,
       factions_json = EXCLUDED.factions_json,
       plans_json = EXCLUDED.plans_json,
       map_json = CASE WHEN EXCLUDED.map_json <> '{}'::jsonb THEN EXCLUDED.map_json ELSE match_turns.map_json END`,
    [
      matchId,
      payload.turnNumber,
      existing?.summary || `T${payload.turnNumber} 实机局势已同步，小文正在推演...`,
      cfg.action_mode,
      payload.hostileAlert,
      JSON.stringify(payload.resources),
      JSON.stringify(payload.units),
      JSON.stringify(payload.cities),
      JSON.stringify(payload.factions),
      JSON.stringify(payload.plans),
      JSON.stringify(initChain),
      JSON.stringify(mapPayload),
    ]
  )

  const meta = payload.matchMeta
  await pool.query(
    `UPDATE matches
     SET current_turn = GREATEST(current_turn, $2),
         external_match_id = $3,
         ruleset = $4,
         leader = CASE WHEN $5 <> '' AND (leader = '' OR leader = '玩家 0') THEN $5 ELSE leader END,
         civilization = CASE WHEN $6 <> '' AND (civilization = '' OR civilization = '实机文明') THEN $6 ELSE civilization END,
         difficulty = CASE WHEN $7 <> '' AND (difficulty = '' OR difficulty = '标准') THEN $7 ELSE difficulty END,
         game_speed = CASE WHEN $8 <> '' AND (game_speed = '' OR game_speed = '标准') THEN $8 ELSE game_speed END,
         map_type = CASE WHEN $9 <> '' AND (map_type = '' OR map_type = '实机地图') THEN $9 ELSE map_type END,
         game_modes = CASE WHEN jsonb_array_length($10::jsonb) > 0 THEN $10::jsonb ELSE game_modes END,
         updated_at = NOW()
     WHERE id = $1`,
    [
      matchId,
      payload.turnNumber,
      payload.session,
      payload.ruleset,
      meta.leader,
      meta.civilization,
      meta.difficulty,
      meta.gameSpeed,
      meta.mapType,
      JSON.stringify(meta.gameModes),
    ]
  )

  updateRuntime(matchId, { turnNumber: payload.turnNumber })
  broadcastMatchEvent(matchId, 'turn_updated', { turnNumber: payload.turnNumber })

  if (world.finished) {
    await runPendingStageMacroAuditIfDue(matchId, {
      currentWorld: world,
      victoryGoal: cfg.victory_goal,
      finished: true,
      onStageStart: (due) => {
        updateRuntime(matchId, {
          running: true,
          phase: 'thinking',
          phaseDetail: `终局阶段中断 · 正在执行 ${due.marker} 宏观节奏审计（等待小模型完成）...`,
          turnNumber: payload.turnNumber,
          actionMode: cfg.action_mode,
          waitingForHuman: false,
        })
      },
    })
    await pool.query(
      `UPDATE matches SET status = 'completed', result = $2, terminal_json=$3::jsonb, ended_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [matchId, `T${payload.turnNumber} 实机结束 · ${gameOutcome(world.terminal)==='won'?'胜利':gameOutcome(world.terminal)==='lost'?'失败':'结果待核验'}`, JSON.stringify(world.terminal ?? null)]
    )
    updateRuntime(matchId, {
      running: false,
      phase: 'finished',
      phaseDetail: `对局已于第 ${payload.turnNumber} 回合结束`,
    })
    return {
      turnNumber: payload.turnNumber,
      session: payload.session,
      observationId: world.observationId,
      actionMode: cfg.action_mode,
      shouldStop: true,
    }
  }

  const turnAdvancedSameSession =
    state.turnNumber > 0 &&
    payload.turnNumber > state.turnNumber &&
    (!state.session || state.session === payload.session)
  if (turnAdvancedSameSession) {
    await pool.query(
      `UPDATE match_turns
       SET status = 'settled'
       WHERE match_id = $1 AND turn_number = $2 AND status IN ('in_progress', 'waiting_settlement', 'thinking')`,
      [matchId, state.turnNumber]
    )
    await pool.query(
      `UPDATE decision_plans
       SET status = 'settled'
       WHERE id = (
         SELECT id FROM decision_plans
         WHERE match_id = $1 AND turn_number = $2
         ORDER BY revision DESC
         LIMIT 1
       )
       AND status IN ('in_progress', 'waiting_settlement')`,
      [matchId, state.turnNumber]
    )
    broadcastMatchEvent(matchId, 'turn_updated', { turnNumber: state.turnNumber })
    scheduleAutonomousLearning(matchId)
    await grantCheckpointLearning(matchId, payload.session, state.turnNumber, cfg.action_mode)
  }

  const turnChanged =
    (state.turnNumber > 0 && payload.turnNumber !== state.turnNumber) ||
    Boolean(state.session && payload.session !== state.session)

  return {
    turnNumber: payload.turnNumber,
    session: payload.session,
    observationId: world.observationId,
    actionMode: cfg.action_mode,
    shouldStop: false,
    lastError: '',
    ...(turnChanged
      ? {
          sameTurnLoops: 0,
          sameTurnPhases: 0,
          turnContinuationNote: '',
          turnUserInstruction: '',
          deferredEndTurn: false,
        }
      : {}),
  }
}

async function planAndThinkNode(state: AgentStateType): Promise<Partial<AgentStateType>> {
  const { matchId, userInstruction } = state
  const planningStartedAt = Date.now()
  const cfg = await loadMatchConfig(matchId)
  const protocol = await frozenProtocol(matchId)
  if (protocol && (protocol.model !== modelIdentity() || protocol.knowledge_fingerprint!==await knowledgeFingerprint() || protocol.evaluator_version !== EVALUATOR_VERSION || userInstruction?.trim())) {
    const msg = '冻结实验配置发生变化或收到额外指令，已暂停对照'
    updateRuntime(matchId, { running:false, phase:'paused', phaseDetail:msg, lastError:msg, paused:true, waitingForHuman:true })
    return { actionMode:cfg.action_mode, lastError:msg, pendingStepsCount:0 }
  }

  // Consume the fresh observation just captured by observeNode when entering directly (not on manual rethink).
  const cachedObs = recentObserveCache.get(matchId)
  recentObserveCache.delete(matchId)
  const canReuseObserve = Boolean(
    cachedObs &&
      !userInstruction &&
      state.observationId &&
      cachedObs.observationId === state.observationId &&
      Date.now() - cachedObs.capturedAtMs <= RECENT_OBSERVE_TTL_MS,
  )

  let world: WorldState
  let gameState: LiveGameStateResult
  let inspect: LiveInspectResult
  let rawMap: LiveMapSnapshot | null
  if (canReuseObserve && cachedObs) {
    world = cachedObs.world
    gameState = cachedObs.rawState
    inspect = cachedObs.rawInspect
    rawMap = cachedObs.rawMap
  } else {
    const obs = await captureTrustedWorldState({ maxAttempts: 3, retryDelayMs: 350 })
    if (!obs.ok) {
      const msg = `规划前观测不可信（${obs.code}）：${obs.detail}`
      updateRuntime(matchId, {
        running: false,
        phase: 'paused',
        phaseDetail: msg,
        lastError: msg,
        paused: true,
        waitingForHuman: true,
      })
      return {
        actionMode: cfg.action_mode,
        lastError: msg,
        pendingStepsCount: 0,
      }
    }

    const session = await trackedLoadSession(matchId)
    world = obs.world
    gameState = obs.rawState
    inspect = obs.rawInspect
    if (session && world.session !== session) return pauseAfterLoadChange(matchId, cfg.action_mode)
    await persistObservation(world, matchId)
    rawMap = await fetchLiveMapSnapshot()
  }
  const payload = buildTurnPayloadFromLive(gameState, inspect)
  const mapPayload = buildMapPayloadFromLive(rawMap, inspect)

  // Adaptive runs defer candidate-generating stage audits to the idle worker;
  // the other modes preserve their existing synchronous checkpoint behavior.
  if (cfg.thinking_intensity !== 'adaptive' && !userInstruction && !pauseFlags.has(matchId)) {
    await runPendingStageMacroAuditIfDue(matchId, {
      currentWorld: world,
      victoryGoal: cfg.victory_goal,
      onStageStart: (due) => {
        updateRuntime(matchId, {
          running: true,
          phase: 'thinking',
          phaseDetail: `阶段中断 · 正在执行 ${due.marker}（T${payload.turnNumber}）宏观节奏审计（等待小模型单并发完成）...`,
          turnNumber: payload.turnNumber,
          actionMode: cfg.action_mode,
          waitingForHuman: false,
        })
      },
    })
  }

  updateRuntime(matchId, {
    running: true,
    phase: 'thinking',
    phaseDetail: userInstruction
      ? `正按你的指令重算 T${payload.turnNumber} 决策（${CONFIG.modelPreset}）...`
      : `小文（${CONFIG.modelPreset}）正在思考 T${payload.turnNumber} 局势与行动步骤...`,
    turnNumber: payload.turnNumber,
    actionMode: cfg.action_mode,
    waitingForHuman: false,
  })

  const beginContext = Date.now()
  const branchHistory = (canReuseObserve ? await cachedObs?.history : undefined) ?? await frames(matchId, world)
  const learning = await learn(matchId, world, cfg.victory_goal, cfg.load_all_strategies, branchHistory)
  const strategyCandidates = await loadTurnStrategyCandidates(cfg, world, protocol)
  const contextPreparationMs = Date.now() - beginContext
  const modelReporter = createLiveCompletionReporter(matchId, payload.turnNumber, 'plan', cfg.thinking_intensity)

  // L1 Persistent Strategic Plan: deterministic progress sync + event/periodic refresh
  let strategicPlanRecord: StrategicPlanRecord | null = null
  let strategicProgress: StrategicProgressSnapshot | null = null
  let strategicRefreshNote: {
    version: number
    trigger: string
    detail: string
    elapsedMs: number
    phaseName: string
    grandThesis: string
    failed?: boolean
    error?: string
  } | null = null
  let strategicRefreshUsage = undefined as ReturnType<typeof mergeTurnContextUsage>

  if (cfg.enable_long_term_plan) {
    const branch = {
      session: world.session,
      player: world.player,
      ruleset: world.ruleset,
      maxTurn: world.turn,
    }
    strategicPlanRecord = await getLatestStrategicPlan(matchId, branch)
    const guardCount = Object.values(world.units || {}).filter(defender).length
    const isCrisis =
      learning.memory.atRisk.length > 0 || (learning.memory.recentlyThreatened && guardCount <= 1)
    const previouslyCrisis = extractPreviouslyCrisis(branchHistory, world)
    const lastPlanReqRow = await queryOne<{ req: boolean }>(
      `SELECT COALESCE((learning_json->>'requestStrategyRefresh')::boolean, false) AS req
       FROM decision_plans
       WHERE match_id = $1 AND session = $2 AND turn_number < $3
       ORDER BY turn_number DESC, revision DESC
       LIMIT 1`,
      [matchId, world.session, world.turn],
    )
    const requestedByModel = Boolean(lastPlanReqRow?.req)

    const previousStrategicPlan = strategicPlanRecord
    if (strategicPlanRecord) {
      const document = cfg.thinking_intensity === 'adaptive' && !strategicPlanRecord.locked_by_user
        ? sanitizeStrategicPlanForWorld(strategicPlanRecord.plan_json, world)
        : strategicPlanRecord.plan_json
      const evaluated = evaluateStrategicProgress(world, document, {
        victoryGoal: cfg.victory_goal,
        crisis: isCrisis,
        pantheonChosen: learning.memory.pantheonChosen,
        previouslyCrisis,
      })
      strategicProgress = evaluated.progress
      strategicPlanRecord = {
        ...strategicPlanRecord,
        plan_json: evaluated.updatedDoc,
        progress_json: evaluated.progress,
      }
    }

    const triggerCheck = shouldRefreshStrategicPlan({
      world,
      latestPlan: previousStrategicPlan,
      progress: strategicProgress,
      victoryGoal: cfg.victory_goal,
      requestedByModel,
      adaptive: cfg.thinking_intensity === 'adaptive',
    })

    const structuralRefresh = triggerCheck.reason === 'war_peace' || triggerCheck.reason === 'city_change' ||
      triggerCheck.reason === 'era_change' || triggerCheck.reason === 'user_edit'
    const localCityExtension = cfg.thinking_intensity === 'adaptive' && strategicPlanRecord && previousStrategicPlan &&
      triggerCheck.reason === 'city_change' && !isCrisis && !learning.memory.recentlyThreatened &&
      typeof previousStrategicPlan.progress_json.city_count === 'number' &&
      Object.keys(world.cities).length > previousStrategicPlan.progress_json.city_count && !pauseFlags.has(matchId)
    if (localCityExtension && strategicPlanRecord) {
      const evaluated = evaluateStrategicProgress(world, extendStrategicPlanForNewCities(strategicPlanRecord.plan_json, world), {
        victoryGoal: cfg.victory_goal, crisis: false, pantheonChosen: learning.memory.pantheonChosen,
      })
      strategicPlanRecord = await saveStrategicPlanVersion({
        matchId, session: world.session, player: world.player, ruleset: world.ruleset,
        turnNumber: world.turn, triggerReason: 'city_change', victoryGoal: cfg.victory_goal,
        plan: evaluated.updatedDoc, progress: evaluated.progress,
      })
      strategicProgress = evaluated.progress
      strategicRefreshNote = { version: strategicPlanRecord.version, trigger: 'city_change',
        detail: '新增城市局部更新，沿用原阶段目标', elapsedMs: 0,
        phaseName: strategicPlanRecord.plan_json.phase_name, grandThesis: strategicPlanRecord.plan_json.grand_thesis }
      broadcastMatchEvent(matchId, 'strategic_plan_updated', { version: strategicPlanRecord.version, turnNumber: world.turn })
    } else if (triggerCheck.shouldRefresh && triggerCheck.reason && !pauseFlags.has(matchId) &&
      (state.sameTurnPhases === 0 || (cfg.thinking_intensity === 'adaptive' && structuralRefresh))) {
      updateRuntime(matchId, {
        running: true,
        phase: 'thinking',
        phaseDetail: `正在制定/刷新本局长期战略（${triggerCheck.detail}）...`,
        turnNumber: payload.turnNumber,
        actionMode: cfg.action_mode,
        waitingForHuman: false,
      })
      try {
        const generated = await generateStrategicPlan({
          matchId,
          world,
          inspect,
          triggerReason: triggerCheck.reason,
          triggerDetail: triggerCheck.detail,
          adaptive: cfg.thinking_intensity === 'adaptive' && !isCrisis &&
            !learning.memory.recentlyThreatened && state.nextRoute !== 'rethink',
          config: {
            victory_goal: cfg.victory_goal,
            intent_style: cfg.intent_style,
            hard_constraints: cfg.hard_constraints,
          },
          previousPlan: strategicPlanRecord,
          previousProgress: strategicProgress,
          commitments: learning.commitments,
          sites: learning.sites,
          userNote: userInstruction || undefined,
          completionFn: modelReporter.completionFn,
        })
        strategicRefreshUsage = generated.usage
        if (generated.doc) {
          const freshEval = evaluateStrategicProgress(world, generated.doc, {
            victoryGoal: cfg.victory_goal,
            crisis: isCrisis,
            pantheonChosen: learning.memory.pantheonChosen,
            previouslyCrisis,
          })
          strategicPlanRecord = await saveStrategicPlanVersion({
            matchId,
            session: world.session,
            player: world.player,
            ruleset: world.ruleset,
            turnNumber: world.turn,
            triggerReason: triggerCheck.reason,
            victoryGoal: cfg.victory_goal,
            plan: freshEval.updatedDoc,
            progress: freshEval.progress,
          })
          strategicProgress = freshEval.progress
          strategicRefreshNote = {
            version: strategicPlanRecord.version,
            trigger: triggerCheck.reason,
            detail: triggerCheck.detail,
            elapsedMs: generated.elapsedMs,
            phaseName: freshEval.updatedDoc.phase_name,
            grandThesis: freshEval.updatedDoc.grand_thesis,
          }
          broadcastMatchEvent(matchId, 'strategic_plan_updated', {
            version: strategicPlanRecord.version,
            turnNumber: world.turn,
          })
        } else {
          strategicRefreshNote = {
            version: strategicPlanRecord?.version ?? 0,
            trigger: triggerCheck.reason,
            detail: triggerCheck.detail,
            elapsedMs: generated.elapsedMs,
            phaseName: '生成失败',
            grandThesis: '',
            failed: true,
            error: generated.parseError || '模型未输出合法长期战略 JSON',
          }
        }
      } catch (err) {
        console.error('[strategic-plan] refresh failed, falling back to prior plan:', err)
        strategicRefreshNote = {
          version: strategicPlanRecord?.version ?? 0,
          trigger: triggerCheck.reason,
          detail: triggerCheck.detail,
          elapsedMs: 0,
          phaseName: '生成异常',
          grandThesis: '',
          failed: true,
          error: err instanceof Error ? err.message : String(err),
        }
      } finally {
        clearLiveStream(matchId, payload.turnNumber)
      }
    } else if (strategicPlanRecord && strategicProgress && !triggerCheck.shouldRefresh) {
      await updateStrategicPlanInPlace(strategicPlanRecord.id, {
        plan: strategicPlanRecord.plan_json,
        progress: strategicProgress,
      })
    }
  }
  const strategicContextForTurn =
    strategicPlanRecord && strategicProgress
      ? buildTurnStrategicContext(strategicPlanRecord, strategicProgress)
      : null

  updateLiveStream(matchId, {
    active: true,
    kind: 'plan',
    turnNumber: payload.turnNumber,
    reasoning: '',
    content: '',
    elapsedMs: 0,
    totalElapsedMs: modelReporter.elapsedMs,
  })

  let advice
  let feedback: string[] = []
  try {
    const attemptedDiplomacy = await queryAll<{ target_player: number; interaction: string }>(
      `SELECT DISTINCT (parameters_json->>'target_player')::int AS target_player,
              parameters_json->>'interaction' AS interaction
       FROM action_executions
       WHERE match_id = $1 AND expected_session = $2 AND expected_turn = $3
         AND action_code = 'open_diplomacy' AND submit_status = 'submitted'
         AND parameters_json->>'target_player' ~ '^[0-9]+$'`,
      [matchId, world.session, world.turn]
    )
    const recentExchanges = await queryAll<{ turn: number; parameters: Record<string, unknown>; outcome: string | null; summary: string }>(
      `SELECT expected_turn AS turn, parameters_json AS parameters,
              COALESCE(verification_evidence_json->>'deal_outcome', status) AS outcome, verification_summary AS summary
       FROM action_executions
       WHERE match_id = $1 AND expected_session = $2 AND expected_turn BETWEEN $3::int - 10 AND $3
         AND action_code = 'propose_exchange' AND submit_status IN ('submitted', 'blocked', 'rejected')
       ORDER BY created_at DESC LIMIT 15`,
      [matchId, world.session, world.turn]
    )
    // Rejections of other actions can become stale after a confirmed action. A rejected move
    // stays blocked while that unit's position and MP stay unchanged.
    const blockedRows = await queryAll<{
      action_code: string
      parameters_json: Record<string, unknown>
      submit_detail: string
      unit_before: { x: number; y: number; moves: number } | null
    }>(
      `SELECT DISTINCT a.action_code, a.parameters_json, a.submit_detail,
              o.world_json->'units'->(a.parameters_json->>'unit_id') AS unit_before
       FROM action_executions a LEFT JOIN observations o ON o.id = a.before_observation_id
       WHERE a.match_id = $1 AND a.expected_session = $2 AND a.expected_turn = $3
         AND a.status = 'blocked'
         AND (a.action_code = 'move_unit' OR a.updated_at > COALESCE((
           SELECT MAX(updated_at)
           FROM action_executions
           WHERE match_id = $1 AND expected_session = $2 AND expected_turn = $3
             AND status = 'confirmed'
             AND action_code <> 'end_turn'
         ), '-infinity'::timestamptz))`,
      [matchId, world.session, world.turn]
    )
    const blockedActions = blockedRows.filter((b) => {
      if (b.action_code !== 'move_unit') return true
      const unit = world.units[String(b.parameters_json.unit_id)]
      const currentlyAvailable = world.unitMoveOptions?.[String(b.parameters_json.unit_id)]?.some(p =>
        p.x === b.parameters_json.x && p.y === b.parameters_json.y)
      if (currentlyAvailable) return false
      return !b.unit_before || Boolean(unit && unit.x === b.unit_before.x && unit.y === b.unit_before.y && unit.moves === b.unit_before.moves)
    }).map((b) => ({
      action_code: b.action_code,
      unit_id:
        b.parameters_json?.unit_id !== undefined && Number.isFinite(Number(b.parameters_json.unit_id))
          ? Number(b.parameters_json.unit_id)
          : undefined,
      city_id:
        b.parameters_json?.city_id !== undefined && Number.isFinite(Number(b.parameters_json.city_id))
          ? Number(b.parameters_json.city_id)
          : undefined,
      x:
        b.parameters_json?.x !== undefined && Number.isFinite(Number(b.parameters_json.x))
          ? Number(b.parameters_json.x)
          : undefined,
      y:
        b.parameters_json?.y !== undefined && Number.isFinite(Number(b.parameters_json.y))
          ? Number(b.parameters_json.y)
          : undefined,
      item: typeof b.parameters_json?.item === 'string' ? b.parameters_json.item : undefined,
      currency: typeof b.parameters_json?.currency === 'string' ? b.parameters_json.currency : undefined,
      detail: b.submit_detail || undefined,
    }))
    const adaptive = cfg.thinking_intensity === 'adaptive'
    const executionRows = await queryAll<{
      plan_id: string | null
      action_code: string
      parameters_json: Record<string, unknown>
      verification_summary: string
      verification_evidence_json: Record<string, unknown>
      status: string
      player_override_detected: boolean
    }>(
      `SELECT plan_id, action_code, parameters_json, verification_summary, verification_evidence_json, status, player_override_detected
       FROM action_executions
       WHERE match_id = $1 AND expected_session = $2 AND expected_turn = $3
         AND ($4::boolean OR status = 'confirmed')
       ORDER BY created_at ASC`,
      [matchId, world.session, world.turn, adaptive]
    )
    const confirmedRows = executionRows.filter((row) => row.status === 'confirmed')
    const previousBatch = adaptive && state.planId
      ? executionRows.filter((row) => row.plan_id === state.planId)
      : []
    // A cheaper continuation requires an intentionally deferred batch whose
    // every step was verified. Interrupted batches need a full review.
    const previousBatchVerified = verifiedDeferredBatch(state, previousBatch)
    const effectiveTurnUserInstruction = userInstruction || state.turnUserInstruction || ''
    const phaseIndex = state.sameTurnPhases + 1
    const sameTurnContext =
      state.sameTurnPhases > 0 || executionRows.length > 0 || Boolean(state.turnContinuationNote)
        ? {
            phaseIndex,
            maxPhases: MAX_SAME_TURN_PHASES,
            executedSteps: confirmedRows.map((row) => ({
              action_code: row.action_code,
              parameters: row.parameters_json || {},
              summary: row.verification_summary || undefined,
              ...(row.action_code === 'move_unit' ? { evidence: {
                from: row.verification_evidence_json?.from,
                to: row.verification_evidence_json?.to,
              } } : {}),
            })),
            previousContinuationNote: state.turnContinuationNote || undefined,
            turnUserInstruction: effectiveTurnUserInstruction || undefined,
            ...(adaptive ? {
              previousBatchVerified,
              unconfirmedSteps: executionRows.filter((row) => row.status !== 'confirmed').map((row) => ({
                action_code: row.action_code,
                parameters: row.parameters_json || {},
                summary: row.verification_summary || undefined,
                status: row.status,
              })),
            } : {}),
          }
        : undefined
    const enablePreparedPlanning = adaptive && cfg.action_mode === 'auto' && !protocol
    const previousPrepared = enablePreparedPlanning && !effectiveTurnUserInstruction && state.nextRoute !== 'rethink'
      ? await queryOne<{ prepared: PreparedTurnPlan; turn_number: number; id: string; status: string }>(
          `SELECT p.learning_json->'preparedPlan' AS prepared,p.turn_number,p.id,p.status
           FROM decision_plans p
           WHERE p.id = (
             SELECT id FROM decision_plans WHERE match_id=$1 AND session=$2
               AND turn_number BETWEEN $3::int-1 AND $3::int ORDER BY turn_number DESC,revision DESC LIMIT 1
           ) AND jsonb_typeof(p.learning_json->'preparedPlan')='object'
           AND jsonb_array_length(p.steps_json) = (SELECT count(*) FROM action_executions a WHERE a.plan_id=p.id
             AND a.status='confirmed' AND NOT a.player_override_detected)
           AND NOT EXISTS (SELECT 1 FROM action_executions a WHERE a.plan_id=p.id AND a.status<>'confirmed')`,
          [matchId, world.session, world.turn],
        ) : null
    const preparedPlan = previousPrepared && (
      previousPrepared.turn_number === world.turn ? previousBatchVerified && previousPrepared.id === state.planId : previousPrepared.status === 'settled'
    ) ? previousPrepared.prepared : undefined
    const recentModelRequests = adaptive && !protocol ? (await queryAll<{ request: ModelRequestProfile }>(
      `WITH reqs AS (
         SELECT
           p.turn_number,
           p.revision,
           req.ord,
           req.val,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(req.val->>'adaptiveTier', '')
             ORDER BY p.turn_number DESC, p.revision DESC, req.ord DESC
           ) AS rn
         FROM decision_plans p
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(p.learning_json->'modelRequests', '[]'::jsonb))
           WITH ORDINALITY AS req(val, ord)
         WHERE p.match_id = $1
           AND p.session = $2
           AND COALESCE(req.val->>'adaptiveTier', '') <> ''
           AND COALESCE(req.val->>'callSite', 'turn_advisor') = 'turn_advisor'
       )
       SELECT val AS request
       FROM reqs
       WHERE rn <= 6
       ORDER BY turn_number DESC, revision DESC, ord DESC`,
      [matchId, world.session],
    )).map((row) => row.request) : undefined
    const result = await reviewedPlan(
      world,
      {
        matchId,
        learning,
        inspect,
        rawMap,
        history: branchHistory,
        unitProgression: describeUnitProgression(gameState, inspect),
        attemptedDiplomacy,
        recentExchanges,
        blockedActions,
        units: payload.units,
        cities: payload.cities,
        config: cfg,
        strategies: strategyCandidates,
        strategicPlan: strategicContextForTurn,
        forceFullReview: state.nextRoute === 'rethink',
        userInstruction: userInstruction || undefined,
        sameTurnContext,
        enablePreparedPlanning, preparedPlan, recentModelRequests,
        completionFn: modelReporter.completionFn,
      },
      () => pauseFlags.has(matchId)
    )
    advice = result.advice
    feedback = result.feedback
  } finally {
    clearLiveStream(matchId, payload.turnNumber)
  }

  const revRow = await queryOne<{ next_rev: number }>(
    `SELECT COALESCE(MAX(revision), 0)::int + 1 AS next_rev
     FROM decision_plans WHERE match_id = $1 AND turn_number = $2`,
    [matchId, payload.turnNumber]
  )
  const revision = revRow?.next_rev ?? 1
  const planId = `plan-${randomUUID().slice(0, 12)}`

  const phaseIndexForDisplay = state.sameTurnPhases + 1
  const stepStatus = cfg.action_mode === 'advise_only' ? 'advised_only' : 'awaiting_confirm'
  const plannedSteps = advice.unit_final_actions.map((a, idx) => {
    const stepId = `${planId}-s${idx + 1}`
    const plannedBaseline = extractPlannedBaseline(a.action_code, a.parameters || {}, world)
    return {
      ...a,
      step_id: stepId,
      plan_id: planId,
      phase_index: phaseIndexForDisplay,
      request_id: `xw-${stepId}`,
      expected_session: world.session,
      expected_turn: world.turn,
      ...(plannedBaseline !== undefined ? { planned_baseline: plannedBaseline } : {}),
      execution_status: stepStatus,
      verification_status: 'pending',
      verification_summary: '',
    }
  })

  const warnings = risks(world, advice.unit_final_actions, learning.memory)
  const reviewReason = !world.combatObserved
    ? '战斗视野缺失，无法评估单位安全。'
    : warnings
        .filter((r) => r.high)
        .map((r) => r.text)
        .join(' ')
  const reportedLessonIds = [...new Set(plannedSteps.flatMap((step) => step.lesson_ids ?? []))]
  const appliedLessons = learning.selectedLessons.filter((lesson) => reportedLessonIds.includes(lesson.id))
  const strategyIds = advice.strategy_selection?.ids ?? []

  // Apply turn-level lightweight plan_updates (pause/resume/complete/abandon/reservation) onto active strategic plan
  if (strategicPlanRecord && advice.plan_updates?.length) {
    const applied = applyPlanUpdatesToDoc(
      strategicPlanRecord.plan_json,
      advice.plan_updates.filter(update => update.target_kind !== 'milestone' || update.op !== 'complete'),
      world.turn,
      strategicPlanRecord.locked_by_user,
    )
    if (applied.changed) {
      const guardCount = Object.values(world.units || {}).filter(defender).length
      const isCrisis =
        learning.memory.atRisk.length > 0 || (learning.memory.recentlyThreatened && guardCount <= 1)
      const document = cfg.thinking_intensity === 'adaptive' && !strategicPlanRecord.locked_by_user
        ? sanitizeStrategicPlanForWorld(applied.doc, world)
        : applied.doc
      const reEvaluated = evaluateStrategicProgress(world, document, {
        victoryGoal: cfg.victory_goal,
        crisis: isCrisis,
        pantheonChosen: learning.memory.pantheonChosen,
      })
      strategicPlanRecord =
        (await updateStrategicPlanInPlace(strategicPlanRecord.id, {
          plan: reEvaluated.updatedDoc,
          progress: reEvaluated.progress,
        })) ?? {
          ...strategicPlanRecord,
          plan_json: reEvaluated.updatedDoc,
          progress_json: reEvaluated.progress,
        }
      strategicProgress = reEvaluated.progress
      broadcastMatchEvent(matchId, 'strategic_plan_updated', {
        version: strategicPlanRecord.version,
        turnNumber: world.turn,
      })
    }
  }

  const combinedContextUsage = mergeTurnContextUsage(strategicRefreshUsage, advice.context_usage)
  const revisionDurationMs = advice.elapsed_ms + (strategicRefreshNote?.elapsedMs ?? 0)
  const trace = {
    version: VERSION,
    protocolKey: protocol?.pairing_key,
    protocolModel: protocol?.model,
    frozenConfig: cfg,
    strategySnapshot: strategyCandidates,
    lessonSnapshot: learning.selectedLessons,
    monitoredDomains: advice.monitored_domains ?? [],
    commitments: advice.commitments ?? [],
    planUpdates: advice.plan_updates ?? [],
    requestStrategyRefresh: Boolean(advice.request_strategy_refresh),
    strategicPlanId: strategicPlanRecord?.id ?? null,
    strategicPlanVersion: strategicPlanRecord?.version ?? null,
    strategicPlanSnapshot: strategicPlanSnapshot(strategicPlanRecord),
    memory: learning.memory,
    lessons: learning.lessons,
    providedLessons: learning.selectedLessons.map((l) => l.id),
    applied: reportedLessonIds,
    appliedLessons: reportedLessonIds,
    strategies: strategyIds,
    providedStrategies: advice.strategy_selection ? strategyCandidates.map(s => s.id) : [],
    strategy_selection: advice.strategy_selection ?? null,
    strategySelectionDurationMs: 0,
    adaptiveTier: advice.adaptive_tier ?? null,
    preparedPlan: advice.prepared_plan ?? null,
    usedPreparedPlan: Boolean(advice.used_prepared_plan),
    adaptivePolicyVersion: cfg.thinking_intensity === 'adaptive' ? ADAPTIVE_POLICY_VERSION : null,
    modelRequests: modelReporter.requests,
    timing: { observationMs: canReuseObserve ? cachedObs?.observationMs : undefined,
      preparationMs: contextPreparationMs, plannerWallMs: Date.now() - planningStartedAt,
      modelQueueWaitMs: modelReporter.requests.reduce((sum, request) => sum + (request.queueWaitMs || 0), 0) },
    duration: revisionDurationMs,
    strategicRefreshDurationMs: strategicRefreshNote?.elapsedMs ?? 0,
    context_usage: combinedContextUsage || null,
    feedback,
    warnings,
  }
  const turnStatus = advice.parse_failed
    ? 'blocked'
    : cfg.action_mode === 'advise_only'
    ? 'advised'
    : 'pending_review'

  await pool.query(
    `INSERT INTO decision_plans (
       id, match_id, turn_number, revision, observation_id, session, model_preset,
       action_mode, status, parse_failed, parse_error, user_instruction, summary, steps_json, learning_json
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb)`,
    [
      planId,
      matchId,
      payload.turnNumber,
      revision,
      world.observationId,
      world.session,
      CONFIG.modelPreset,
      cfg.action_mode,
      turnStatus,
      advice.parse_failed,
      advice.parse_error || '',
      userInstruction || '',
      advice.turn_summary,
      JSON.stringify(plannedSteps),
      JSON.stringify(trace),
    ]
  )
  await recordLessonApplications({
    lessons: appliedLessons,
    planId,
    matchId,
    turn: payload.turnNumber,
  })
  if (userInstruction && userInstruction.trim().length > 0) {
    scheduleAutonomousLearning(matchId)
  }

  const existing = await queryOne<{
    thinking_chain_json: Array<Record<string, unknown>>
    unit_final_actions_json: Array<Record<string, unknown>>
    thinking_duration_ms: number | null
    context_usage_json: Partial<TurnContextUsage> | null
  }>(
    `SELECT thinking_chain_json, unit_final_actions_json, thinking_duration_ms, context_usage_json
     FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
    [matchId, payload.turnNumber]
  )
  const cumulativeThinkingDurationMs =
    Math.max(0, Number(existing?.thinking_duration_ms || 0)) + revisionDurationMs
  const mergedTurnUsage = mergeTurnContextUsage(existing?.context_usage_json, combinedContextUsage)
  const cumulativeContextUsage = mergedTurnUsage
    ? {
        ...mergedTurnUsage,
        last_prompt_tokens: Math.max(
          Number(existing?.context_usage_json?.last_prompt_tokens || 0),
          Number(mergedTurnUsage.last_prompt_tokens || 0),
        ),
        last_total_tokens: Math.max(
          Number(existing?.context_usage_json?.last_total_tokens || 0),
          Number(mergedTurnUsage.last_total_tokens || 0),
        ),
      }
    : undefined
  const combinedTurnActions = mergeTurnActionsForPhase(existing?.unit_final_actions_json, plannedSteps)

  const priorChain = Array.isArray(existing?.thinking_chain_json) ? existing.thinking_chain_json : []
  const chain: Array<Record<string, unknown>> =
    priorChain.length > 0
      ? [...priorChain]
      : [
          {
            id: `sys-${Date.now()}`,
            role: 'system',
            title: `回合 T${payload.turnNumber} 推演（第 ${revision} 版）`,
            timestamp: formatNowTime(),
            content: `目标：${cfg.victory_goal} · 风格：${cfg.intent_style} · 思考强度：${cfg.thinking_intensity} · 提供 ${advice.strategy_selection?.candidateCount ?? 0} 条策略 · 模型：${CONFIG.modelPreset}`,
          },
          {
            id: `tool-inspect-${Date.now()}`,
            role: 'tool_call',
            tool_name: 'inspect_game',
            status: world.quality === 'trusted' ? 'ok' : 'warning',
            summary: `实机观测（${world.observationId.slice(0, 12)}）：${payload.units.length} 个单位、${payload.cities.length} 座城市、敌对 ${payload.factions.hostile.length}、阻塞 ${inspect.blocker}${world.warnings.length ? ` · 警告：${world.warnings.join('；')}` : ''}`,
            payload: {
              observation_id: world.observationId,
              session: payload.session,
              turn: payload.turnNumber,
              quality: world.quality,
              blocker: inspect.blocker,
              ready_unit: inspect.ready_unit,
              available_research: inspect.available_research,
              units: inspect.units,
              builder_tasks: inspect.builder_tasks || [],
            },
          },
        ]

  if (strategicRefreshNote) {
    chain.push({
      id: `strategic-${planId}`,
      role: 'tool_call',
      tool_name: 'refresh_strategic_plan',
      status: strategicRefreshNote.failed ? 'warning' : 'ok',
      summary: strategicRefreshNote.failed
        ? `本局长期战略刷新未成功（${(strategicRefreshNote.elapsedMs / 1000).toFixed(1)}s）：${strategicRefreshNote.error || strategicRefreshNote.detail}`
        : `已更新本局长期战略 v${strategicRefreshNote.version}（${strategicRefreshNote.phaseName} · ${(strategicRefreshNote.elapsedMs / 1000).toFixed(1)}s）— ${strategicRefreshNote.detail}`,
      model_requests: modelReporter.requests.filter((r) => r.callSite?.startsWith('strategic_plan')),
      payload: {
        ...strategicRefreshNote,
        plan: strategicPlanRecord?.plan_json ?? null,
      },
    })
  }

  chain.push({
    id: 'learning-' + planId,
    role: 'tool_call',
    tool_name: 'review_turn_memory',
    status: warnings.length ? 'warning' : 'ok',
    summary:
      learning.memory.goal +
      ' · 近期 ' +
      learning.memory.recent.length +
      ' 回合 · 已审核经验 ' +
      learning.lessons.length +
      ' 条供参考 · 模型引用 ' + reportedLessonIds.length + ' 条' +
      (feedback.length ? ' · 初次风险 ' + feedback.length + ' 项' : '') +
      (reviewReason ? ' · ' + reviewReason : ''),
    payload: trace,
  })
  if (advice.knowledge_retrieved && advice.knowledge_retrieved.total_matched > 0) {
    const preview = advice.knowledge_retrieved.matched_titles.slice(0, 8).join('、')
    chain.push({
      id: `wiki-${Date.now()}`,
      role: 'tool_call',
      tool_name: 'retrieve_civ6_knowledge',
      status: 'ok',
      summary: `自动检索官方《风云变幻》百科命中 ${advice.knowledge_retrieved.total_matched} 条：${preview}${advice.knowledge_retrieved.total_matched > 8 ? ' 等' : ''}`,
      payload: {
        total_matched: advice.knowledge_retrieved.total_matched,
        matched_titles: advice.knowledge_retrieved.matched_titles,
      },
    })
  }

  const strategyTitleById = new Map(strategyCandidates.map((strategy) => [strategy.id, strategy.title]))
  const matchedStrategies = strategyIds.map((id) => ({
    id,
    title: strategyTitleById.get(id) ?? id,
  }))
  const matchedLessons = learning.lessons.map((lesson) => ({
    id: lesson.rule,
    title: lesson.title,
    category: lesson.category,
    status: lesson.status,
    applied: reportedLessonIds.includes(lesson.rule),
  }))

  if (advice.strategy_selection) {
    const { candidateCount, reported } = advice.strategy_selection
    const titles = matchedStrategies.map((s) => s.title)
    chain.push({
      id: 'strat-' + planId,
      role: 'tool_call',
      tool_name: 'select_turn_strategies',
      status: reported ? 'ok' : 'warning',
      summary: `已提供 ${candidateCount} 条策略 · ${reported ? `模型采用 ${titles.length} 条${titles.length ? ' · ' + titles.join('、') : ''}` : '模型未报告采用策略'}`,
      payload: { ...advice.strategy_selection, titles, elapsedMs: 0 },
    })
  }

  const thinkingLabel = advice.adaptive_tier
    ? {
        quiet: '自适应 · 常规收尾',
        routine: '自适应 · 常规推演',
        continuation: '自适应 · 同回合续步',
        review: '自适应 · 局部复核',
        important: '自适应 · 重要决策',
        deep: '自适应 · 深度推演',
      }[advice.adaptive_tier]
    : '深度推演'
  chain.push({
    id: `thought-${Date.now()}`,
    role: 'thought',
    title: advice.used_prepared_plan ? '滚动预规划 · 实机条件核验后复用（无需模型调用）' : userInstruction
      ? `Thought for ${(advice.elapsed_ms / 1000).toFixed(1)}s · 结合指令重新推演 (Rev #${revision})`
      : `Thought for ${(advice.elapsed_ms / 1000).toFixed(1)}s · 小文（${CONFIG.modelPreset}）${thinkingLabel} (Rev #${revision})`,
    duration_ms: advice.elapsed_ms,
    content: advice.thought_process,
    model_requests: modelReporter.requests.filter((r) => r.callSite?.startsWith('turn_advisor')),
  })

  if (combinedContextUsage?.truncated_calls && combinedContextUsage.truncated_calls > 0) {
    chain.push({
      id: `trunc-${planId}`,
      role: 'tool_call',
      tool_name: 'llm_truncation_guard',
      status: 'warning',
      summary: `本回合检测到 ${combinedContextUsage.truncated_calls} 次模型输出触达 max_tokens 截断（finish=${combinedContextUsage.last_finish_reason || 'length'}），已记录至截断审计表`,
      payload: {
        truncated_calls: combinedContextUsage.truncated_calls,
        last_finish_reason: combinedContextUsage.last_finish_reason || 'length',
        context_usage: combinedContextUsage,
      },
    })
  }

  if (advice.parse_failed) {
    chain.push({
      id: `parse-warn-${Date.now()}`,
      role: 'tool_call',
      tool_name: 'plan_validator',
      status: 'warning',
      summary: advice.parse_error || '模型输出 JSON 解析失败，已暂停自动提交',
      payload: { plan_id: planId, revision, parse_failed: true },
    })
  }

  const effectiveTurnUserInstructionForState = userInstruction || state.turnUserInstruction || ''
  chain.push({
    id: `decision-${Date.now()}`,
    role: 'decision',
    title: advice.parse_failed
      ? `计划 Rev #${revision} 解析失败，等待人工核对`
      : advice.defer_end_turn
        ? `收敛本回合第 ${phaseIndexForDisplay} 段 ${plannedSteps.length} 个步骤（分步执行 · Rev #${revision}）`
        : `收敛本回合 ${plannedSteps.length} 个待执行步骤（计划 Rev #${revision}）`,
    content: advice.defer_end_turn && advice.continuation_note
      ? `${advice.turn_summary}\n【待续计划】${advice.continuation_note}`
      : advice.turn_summary,
    payload: {
      matched_strategies: matchedStrategies,
      matched_lessons: matchedLessons,
      strategy_candidate_count: advice.strategy_selection?.candidateCount ?? strategyCandidates.length,
      strategy_reported: advice.strategy_selection?.reported,
      strategy_mode: advice.strategy_selection?.mode ?? null,
      adaptive_tier: advice.adaptive_tier ?? null,
      used_prepared_plan: Boolean(advice.used_prepared_plan),
      prepared_plan: advice.prepared_plan ?? null,
      defer_end_turn: Boolean(advice.defer_end_turn),
      continuation_note: advice.continuation_note || null,
      phase_index: phaseIndexForDisplay,
    },
  })

  const displayPlans: Array<{
    id: string
    title: string
    status: string
    progress: string
    reservation: string
    next_step: string
  }> = []
  // Keep urgent live blockers first (dialogue / pantheon)
  for (const p of payload.plans) {
    if (p.id === 'plan-dialogue' || p.id === 'plan-pantheon') displayPlans.push(p)
  }
  if (strategicPlanRecord && strategicProgress) {
    const doc = strategicPlanRecord.plan_json
    displayPlans.push({
      id: `splan-v${strategicPlanRecord.version}`,
      title: `长期战略 v${strategicPlanRecord.version} · ${doc.phase_name}`,
      status: strategicProgress.crisis ? 'paused' : 'in_progress',
      progress: `T${doc.horizon_turns[0]}–T${doc.horizon_turns[1]} · 里程碑 ${strategicProgress.counts.completed}/${doc.milestones.length}`,
      reservation:
        strategicProgress.reservations.filter((r) => !r.expired).map((r) => `${r.resource}:${r.amount}`).join(' / ') ||
        '无资源预留',
      next_step: doc.grand_thesis,
    })
    for (const ms of strategicProgress.milestones.filter((m) => m.status === 'active' || m.status === 'paused').slice(0, 3)) {
      displayPlans.push({
        id: `ms-${ms.id}`,
        title: ms.title,
        status: ms.status === 'paused' || ms.temporarily_deferred_by_crisis ? 'paused' : 'in_progress',
        progress:
          ms.current_value != null && ms.target_value != null
            ? `${ms.current_value}/${ms.target_value} · 距T${ms.due_turn}${ms.turns_remaining >= 0 ? `剩${ms.turns_remaining}T` : `逾期${-ms.turns_remaining}T`}`
            : `目标 T${ms.due_turn}`,
        reservation: ms.temporarily_deferred_by_crisis
          ? '危机暂缓'
          : ms.pause_reason || '持续推进',
        next_step: ms.resume_condition || `围绕「${doc.phase_name}」按期完成`,
      })
    }
  }
  for (const c of (learning.commitments?.active || []).slice(0, 2)) {
    displayPlans.push({
      id: c.id,
      title: `承诺 · ${c.action_code}`,
      status: c.status === 'paused' ? 'paused' : 'in_progress',
      progress: `T${c.created_turn}→T${c.due_turn}（剩${c.turns_remaining}T）`,
      reservation: c.stale_reason || JSON.stringify(c.parameters),
      next_step: c.resume_condition || '到期前确认执行或显式取消',
    })
  }
  for (const p of payload.plans) {
    if (p.id !== 'plan-dialogue' && p.id !== 'plan-pantheon' && displayPlans.length < 8) {
      displayPlans.push(p)
    }
  }

  await pool.query(
    `INSERT INTO match_turns (
       match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
       unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
       factions_json, plans_json, thinking_chain_json, unit_final_actions_json, map_json,
       context_usage_json
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb)
     ON CONFLICT (match_id, turn_number) DO UPDATE SET
       status = EXCLUDED.status,
       summary = EXCLUDED.summary,
       action_mode_used = EXCLUDED.action_mode_used,
       thinking_duration_ms = EXCLUDED.thinking_duration_ms,
       unit_action_count = EXCLUDED.unit_action_count,
       hostile_alert_level = EXCLUDED.hostile_alert_level,
       resources_json = EXCLUDED.resources_json,
       units_json = EXCLUDED.units_json,
       cities_json = EXCLUDED.cities_json,
       factions_json = EXCLUDED.factions_json,
       plans_json = EXCLUDED.plans_json,
       thinking_chain_json = EXCLUDED.thinking_chain_json,
       unit_final_actions_json = EXCLUDED.unit_final_actions_json,
       map_json = CASE WHEN EXCLUDED.map_json <> '{}'::jsonb THEN EXCLUDED.map_json ELSE match_turns.map_json END,
       context_usage_json = CASE WHEN EXCLUDED.context_usage_json <> '{}'::jsonb THEN EXCLUDED.context_usage_json ELSE match_turns.context_usage_json END`,
    [
      matchId,
      payload.turnNumber,
      turnStatus,
      advice.turn_summary,
      cfg.action_mode,
      cumulativeThinkingDurationMs,
      combinedTurnActions.length,
      payload.hostileAlert,
      JSON.stringify(payload.resources),
      JSON.stringify(payload.units),
      JSON.stringify(payload.cities),
      JSON.stringify(payload.factions),
      JSON.stringify(displayPlans),
      JSON.stringify(chain),
      JSON.stringify(combinedTurnActions),
      JSON.stringify(mapPayload),
      JSON.stringify(cumulativeContextUsage || {}),
    ]
  )

  broadcastMatchEvent(matchId, 'turn_updated', { turnNumber: payload.turnNumber })

  return {
    turnNumber: payload.turnNumber,
    session: payload.session,
    planId,
    observationId: world.observationId,
    actionMode: cfg.action_mode,
    userInstruction: '',
    turnContinuationNote: advice.defer_end_turn ? (advice.continuation_note || '') : '',
    turnUserInstruction: effectiveTurnUserInstructionForState,
    deferredEndTurn: Boolean(advice.defer_end_turn),
    pendingStepsCount: plannedSteps.length,
    lastError: advice.parse_failed
      ? advice.parse_error || '模型输出解析失败，已暂停自动提交'
      : reviewReason
        ? '计划风险待复核。' + reviewReason
        : '',
  }
}

export function shouldRetryWaitingEndTurn(input: {
  actionCode: string
  actionMode: 'auto' | 'manual' | 'advise_only'
  status: string
  sameTurnLoops: number
  evidence?: Record<string, unknown>
}): { retry: boolean; reason: 'blocker' | 'transition_or_dialogue' | 'dismissed_info_popup' | null } {
  if (input.actionCode !== 'end_turn' || input.status !== 'waiting' || input.sameTurnLoops >= 3) {
    return { retry: false, reason: null }
  }
  const ev = input.evidence || {}
  const blocker = String(ev.blocker || '')
  const dialogue = ev.dialogue as { choices?: unknown[] } | undefined
  const hasActionableDialogue = Boolean(
    dialogue && Array.isArray(dialogue.choices) && dialogue.choices.length > 0
  )
  const noBlocker = blocker === '' || blocker === 'NO_ENDTURN_BLOCKING' || blocker === 'NONE'
  if (ev.active === true && !noBlocker) {
    return { retry: true, reason: 'blocker' }
  }
  if (hasActionableDialogue || ev.active === false) {
    return { retry: true, reason: 'transition_or_dialogue' }
  }
  const dismissedPopups = ev.dismissed_info_popups
  const hasDismissedInfoPopup = Array.isArray(dismissedPopups) && dismissedPopups.length > 0
  if (
    input.actionMode === 'auto' &&
    ev.active === true &&
    ev.can_end === true &&
    noBlocker &&
    hasDismissedInfoPopup
  ) {
    return { retry: true, reason: 'dismissed_info_popup' }
  }
  return { retry: false, reason: null }
}

/** Compare the actual world, ignoring only the identity and timestamp of the read itself. */
export function sameResumeWorld(previous: WorldState, current: WorldState): boolean {
  if (previous.quality !== 'trusted' || current.quality !== 'trusted' || !current.active || current.finished) return false
  const snapshot = ({ observationId: _id, observedAt: _at, ...world }: WorldState) =>
    JSON.parse(JSON.stringify(world))
  return isDeepStrictEqual(snapshot(previous), snapshot(current))
}

async function validatePendingResume(state: AgentStateType, cfg: Awaited<ReturnType<typeof loadMatchConfig>>): Promise<boolean> {
  if (!state.planId || state.lastError || cfg.action_mode !== 'auto') return false
  const plan = await queryOne<{
    world: WorldState
    config: Record<string, unknown> | null
    strategies: Strategy[] | null
    strategic_plan: ReturnType<typeof strategicPlanSnapshot>
    actions: Array<Record<string, unknown>>
    steps: Array<Record<string, unknown>>
  }>(
    `SELECT o.world_json AS world,p.learning_json->'frozenConfig' AS config,
            p.learning_json->'strategySnapshot' AS strategies,
            p.learning_json->'strategicPlanSnapshot' AS strategic_plan,
            t.unit_final_actions_json AS actions,p.steps_json AS steps
     FROM decision_plans p JOIN observations o ON o.id=p.observation_id AND o.match_id=p.match_id
     JOIN match_turns t ON t.match_id=p.match_id AND t.turn_number=p.turn_number
     WHERE p.id=$1 AND p.match_id=$2 AND p.session=$3 AND p.turn_number=$4
       AND p.status IN ('pending_review','in_progress') AND NOT p.parse_failed
       AND p.id=(SELECT id FROM decision_plans WHERE match_id=$2 AND turn_number=$4 ORDER BY revision DESC LIMIT 1)`,
    [state.planId, state.matchId, state.session, state.turnNumber],
  )
  if (!plan || !plan.config || !Array.isArray(plan.actions) || !Array.isArray(plan.steps)) return false
  const { auto_stop_turn: _oldStop, ...previousConfig } = plan.config
  const { auto_stop_turn: _newStop, ...currentConfig } = cfg
  if (!isDeepStrictEqual(previousConfig, currentConfig)) return false

  const steps = plan.actions.filter(a => a.plan_id === state.planId)
  if (steps.length !== plan.steps.length || !steps.some(a => a.execution_status === 'awaiting_confirm') ||
      plan.actions.some(a => a.execution_status === 'awaiting_confirm' && a.plan_id !== state.planId) ||
      steps.some(a => !['awaiting_confirm', 'confirmed'].includes(String(a.execution_status)))) return false
  const planSteps = new Map(plan.steps.map(p => [p.step_id, p]))
  if (steps.some(a => {
    const p = planSteps.get(a.step_id)
    return !p || p.action_code !== a.action_code || p.expected_session !== a.expected_session ||
      p.expected_turn !== a.expected_turn || !isDeepStrictEqual(p.parameters, a.parameters)
  })) return false

  const executed = await queryAll<{
    step_id: string
    status: string
    player_override_detected: boolean
    world: WorldState | null
  }>(
    `SELECT a.step_id,a.status,a.player_override_detected,o.world_json AS world
     FROM action_executions a LEFT JOIN observations o ON o.id=a.after_observation_id
     WHERE a.match_id=$1 AND a.plan_id=$2 ORDER BY a.step_index,a.created_at`,
    [state.matchId, state.planId],
  )
  if (executed.length !== steps.filter(a => a.execution_status === 'confirmed').length ||
      executed.some(e => e.status !== 'confirmed' || e.player_override_detected ||
        !steps.some(a => a.step_id === e.step_id && a.execution_status === 'confirmed'))) return false
  const previous = executed.length ? executed.at(-1)?.world : plan.world
  if (!previous) return false
  const protocol = await frozenProtocol(state.matchId)
  if (protocol && (protocol.model !== modelIdentity() || protocol.evaluator_version !== EVALUATOR_VERSION ||
      protocol.knowledge_fingerprint !== await knowledgeFingerprint())) return false
  if (!isDeepStrictEqual(plan.strategies, await loadTurnStrategyCandidates(cfg, previous, protocol))) return false
  const currentStrategicPlan = cfg.enable_long_term_plan ? await getLatestStrategicPlan(state.matchId, {
    session: previous.session, player: previous.player, ruleset: previous.ruleset, maxTurn: previous.turn,
  }) : null
  if (!isDeepStrictEqual(plan.strategic_plan, strategicPlanSnapshot(currentStrategicPlan))) return false
  const observed = await captureTrustedWorldState({ maxAttempts: 3, retryDelayMs: 350 })
  if (!observed.ok || !sameResumeWorld(previous, observed.world)) return false
  await persistObservation(observed.world, state.matchId)
  await pool.query(
    `UPDATE match_turns SET thinking_chain_json=thinking_chain_json || $3::jsonb WHERE match_id=$1 AND turn_number=$2`,
    [state.matchId, state.turnNumber, JSON.stringify([{ id: `resume-${randomUUID()}`, role: 'system',
      title: '恢复运行 · 已核验原计划', timestamp: formatNowTime(), content: '现场局势、规划配置与已确认步骤仍一致，继续执行现有计划。' }])],
  )
  broadcastMatchEvent(state.matchId, 'turn_updated', { turnNumber: state.turnNumber })
  return true
}

async function humanGateNode(state: AgentStateType): Promise<Partial<AgentStateType>> {
  const { matchId, turnNumber, lastError, sameTurnPhases, deferredEndTurn } = state
  const cfg = await loadMatchConfig(matchId)

  const resuming = resumingGate.delete(matchId)
  if (!resuming && cfg.action_mode === 'advise_only') {
    updateRuntime(matchId, {
      running: false,
      phase: 'idle',
      phaseDetail: `T${turnNumber} 建议已生成（仅提示模式）`,
      turnNumber,
      actionMode: cfg.action_mode,
      waitingForHuman: false,
    })
    return { actionMode: cfg.action_mode, nextRoute: 'stop', shouldStop: true }
  }

  const atLimit = cfg.action_mode === 'auto' && cfg.auto_stop_turn != null && turnNumber >= cfg.auto_stop_turn
  const atPhaseLimit = cfg.action_mode === 'auto' && sameTurnPhases >= MAX_SAME_TURN_PHASES
  if (atLimit || atPhaseLimit) pauseFlags.add(matchId)
  const isPaused = pauseFlags.has(matchId)
  const effectiveGateError =
    lastError ||
    (atPhaseLimit ? `本回合已连续执行 ${sameTurnPhases} 段仍未结束回合，已暂停等待人工核对` : '')
  if (!resuming && cfg.action_mode === 'auto' && !isPaused && !effectiveGateError) {
    updateRuntime(matchId, {
      running: true,
      phase: 'executing',
      phaseDetail:
        sameTurnPhases > 0 || deferredEndTurn
          ? `自动模式：正在执行 T${turnNumber} 第 ${sameTurnPhases + 1} 段步骤...`
          : `自动模式：正在执行 T${turnNumber} 全部步骤...`,
      turnNumber,
      actionMode: cfg.action_mode,
      waitingForHuman: false,
      paused: false,
    })
    return { actionMode: cfg.action_mode, nextRoute: 'execute' }
  }

  // In manual mode, always pause at human_gate before every planned phase so the user confirms each phase.
  updateRuntime(matchId, {
    running: false,
    phase: isPaused ? 'paused' : 'waiting_human',
    phaseDetail: effectiveGateError
      ? `T${turnNumber} 执行出现异常（${effectiveGateError}），已挂起等待人工核对或发指令重思`
      : atLimit
        ? `已到 T${turnNumber} 评测暂停点，请在复盘与学习中调整暂停点`
        : isPaused
          ? `已暂停在 T${turnNumber}，可点击「下一步」或继续自动运行`
          : deferredEndTurn
            ? `T${turnNumber} 第 ${sameTurnPhases + 1} 段规划就绪（分步执行），点击「下一步」确认本段并继续规划下一段`
            : sameTurnPhases > 0
              ? `T${turnNumber} 第 ${sameTurnPhases + 1} 段收尾规划就绪，点击「下一步」执行并推进至下回合`
              : `T${turnNumber} 规划就绪，点击「下一步」自动执行并衔接下回合思考`,
    turnNumber,
    actionMode: cfg.action_mode,
    waitingForHuman: true,
    paused: isPaused,
    lastError: effectiveGateError,
  })

  // LangGraph native Human-in-the-Loop interrupt (checkpointed to PostgreSQL)
  const decision = interrupt({
    matchId,
    turnNumber,
    reason: effectiveGateError || 'awaiting_next_step',
  }) as { decision?: 'approve' | 'resume' | 'rethink' | 'stop'; instruction?: string }

  pauseFlags.delete(matchId)

  if (decision?.decision === 'rethink') {
    const nextInstruction = String(decision.instruction || '')
    return {
      actionMode: cfg.action_mode,
      userInstruction: nextInstruction,
      ...(nextInstruction ? { turnUserInstruction: nextInstruction } : {}),
      lastError: '',
      approvedTurn: 0,
      sameTurnLoops: 0,
      nextRoute: 'rethink',
    }
  }

  if (
    cfg.action_mode === 'auto' &&
    lastError.startsWith('计划风险待复核。') &&
    decision?.decision === 'approve'
  ) {
    return {
      actionMode: cfg.action_mode,
      lastError: '',
      approvedTurn: 0,
      sameTurnLoops: 0,
      nextRoute: 'rethink',
    }
  }

  if (decision?.decision === 'stop' || atLimit || cfg.action_mode === 'advise_only') {
    updateRuntime(matchId, {
      running: false,
      phase: 'paused',
      phaseDetail: '已手动暂停',
      waitingForHuman: false,
      paused: true,
    })
    return { actionMode: cfg.action_mode, nextRoute: 'stop', shouldStop: true }
  }

  if (decision?.decision === 'resume') {
    updateRuntime(matchId, {
      running: true, phase: 'observing', phaseDetail: '正在核验暂停前的计划与实机现状...',
      waitingForHuman: false, paused: false,
    })
    const resume = !effectiveGateError && await validatePendingResume(state, cfg)
    return {
      actionMode: cfg.action_mode,
      lastError: '',
      approvedTurn: resume ? turnNumber : 0,
      sameTurnLoops: 0,
      nextRoute: resume ? 'execute' : 'observe',
    }
  }

  return {
    actionMode: cfg.action_mode,
    lastError: '',
    approvedTurn: turnNumber,
    sameTurnLoops: 0,
    nextRoute: 'execute',
  }
}

async function executeStepsNode(state: AgentStateType): Promise<Partial<AgentStateType>> {
  const { matchId, turnNumber } = state
  const cfg = await loadMatchConfig(matchId)
  if (cfg.action_mode === 'auto' && cfg.auto_stop_turn != null && turnNumber >= cfg.auto_stop_turn) {
    return { lastError: '已到评测暂停点，请先调整暂停点', nextRoute: 'human_gate' }
  }

  updateRuntime(matchId, {
    running: true,
    phase: 'executing',
    phaseDetail: `正在按序预检并执行 T${turnNumber} 步骤...`,
    turnNumber,
    actionMode: cfg.action_mode,
    waitingForHuman: false,
    lastError: '',
  })

  const matchMeta = await queryOne<{ host_name: string; external_match_id: string }>(
    `SELECT host_name, external_match_id FROM matches WHERE id = $1`,
    [matchId]
  )
  const existing = await queryOne<{
    thinking_chain_json: Array<Record<string, unknown>>
    unit_final_actions_json: Array<Record<string, unknown>>
  }>(
    `SELECT thinking_chain_json, unit_final_actions_json FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNumber]
  )

  const actions = Array.isArray(existing?.unit_final_actions_json)
    ? existing.unit_final_actions_json.map((a) => ({ ...a }))
    : []
  const chain = Array.isArray(existing?.thinking_chain_json)
    ? [...existing.thinking_chain_json]
    : []

  const pendingIndices = actions
    .map((a, i) => (a.execution_status === 'awaiting_confirm' ? i : -1))
    .filter((i) => i >= 0)

  let turnAdvancedTo: number | undefined
  let matchFinished = false
  let anyUnverified = false
  let madeProgress = false
  let carryBeforeWorld: WorldState | undefined

  for (let stepOrder = 0; stepOrder < pendingIndices.length; stepOrder++) {
    if (pauseFlags.has(matchId)) {
      const pauseMsg = `已响应暂停请求，停止执行 T${turnNumber} 剩余步骤`
      await pool.query(
        `UPDATE match_turns SET status = 'pending_review', thinking_chain_json = $3::jsonb, unit_final_actions_json = $4::jsonb WHERE match_id = $1 AND turn_number = $2`,
        [matchId, turnNumber, JSON.stringify(chain), JSON.stringify(actions)]
      )
      broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
      return { lastError: '', nextRoute: 'human_gate', phaseDetail: pauseMsg } as Partial<AgentStateType>
    }

    const idx = pendingIndices[stepOrder]
    const step = actions[idx]
    const actionCode = String(step.action_code || '')
    const rawParams =
      step.parameters && typeof step.parameters === 'object'
        ? (step.parameters as Record<string, unknown>)
        : {}
    const expectedSession = String(step.expected_session || state.session || matchMeta?.external_match_id || '')
    const expectedTurn = Number(step.expected_turn || turnNumber)
    const stepId = String(step.step_id || `${state.planId || `t${turnNumber}`}-s${idx + 1}`)
    const requestId = step.request_id ? String(step.request_id) : undefined

    updateRuntime(matchId, {
      phaseDetail: `正在预检并执行 T${turnNumber} 第 ${stepOrder + 1}/${pendingIndices.length} 步（${String(step.action_label || actionCode)}）...`,
    })

    const effectivePlannedBaseline = resolveEffectivePlannedBaseline(
      actionCode,
      rawParams,
      step.planned_baseline != null ? String(step.planned_baseline) : undefined,
      actions.slice(0, idx)
    )
    const executionStartedAt = Date.now()
    const outcome = await executeVerifiedAction({
      matchId,
      planId: String(step.plan_id || state.planId || '') || null,
      stepId,
      stepIndex: idx,
      requestId,
      actionCode,
      actionLabel: String(step.action_label || actionCode),
      parameters: rawParams,
      expectedSession,
      expectedTurn,
      actionMode: cfg.action_mode,
      host: matchMeta?.host_name || CONFIG.defaultGameHost,
      plannedBaseline: effectivePlannedBaseline,
      initialBeforeWorld: carryBeforeWorld,
    })

    carryBeforeWorld =
      outcome.status === 'confirmed' &&
      outcome.afterWorld &&
      outcome.afterWorld.quality === 'trusted' &&
      outcome.afterWorld.session === expectedSession &&
      outcome.afterWorld.turn === expectedTurn
        ? outcome.afterWorld
        : undefined

    step.step_id = outcome.stepId
    step.request_id = outcome.requestId
    step.execution_status = outcome.status
    step.submit_status = outcome.submitStatus
    step.verification_status = outcome.verificationStatus
    step.verification_summary = outcome.verificationSummary
    step.verification_evidence = outcome.evidence
    step.player_override_detected = outcome.playerOverrideDetected

    if (outcome.status === 'unverified') {
      anyUnverified = true
    }
    if (outcome.status === 'confirmed' && actionCode !== 'end_turn') madeProgress = true
    if (outcome.turnAdvancedTo && outcome.turnAdvancedTo > turnNumber) {
      turnAdvancedTo = outcome.turnAdvancedTo
    }
    if (outcome.matchFinished) {
      matchFinished = true
    }

    chain.push({
      id: `tool-lg-${Date.now()}-${idx}`,
      role: 'tool_call',
      tool_name: `execute_game_action (${actionCode})`,
      duration_ms: Date.now() - executionStartedAt,
      status: outcome.status === 'confirmed' ? 'ok' : 'warning',
      summary: `${String(step.unit_name || '')} · ${String(step.action_label || actionCode)} → ${outcome.verificationSummary}`,
      payload: {
        step_id: outcome.stepId,
        request_id: outcome.requestId,
        status: outcome.status,
        submit_status: outcome.submitStatus,
        submit_detail: outcome.submitDetail,
        verification_status: outcome.verificationStatus,
        player_override_detected: outcome.playerOverrideDetected,
        evidence: outcome.evidence,
      },
    })

    if (outcome.shouldHaltRemaining) {
      const waitRetry = shouldRetryWaitingEndTurn({
        actionCode,
        actionMode: cfg.action_mode,
        status: outcome.status,
        sameTurnLoops: state.sameTurnLoops,
        evidence: outcome.evidence,
      })

      if (waitRetry.retry) {
        if (waitRetry.reason === 'dismissed_info_popup') {
          const popups = Array.isArray(outcome.evidence?.dismissed_info_popups)
            ? (outcome.evidence.dismissed_info_popups as string[]).join('、')
            : ''
          chain.push({
            id: `auto-retry-popup-${Date.now()}`,
            role: 'system',
            title: `信息弹窗关闭后自动重试结束回合（T${turnNumber}）`,
            timestamp: formatNowTime(),
            content: `已关闭 ${popups}，但游戏仍停留在 T${turnNumber} 且无阻塞项（NO_ENDTURN_BLOCKING）；自动刷新观测并重试结束回合。`,
          })
        }
        await pool.query(
          `UPDATE match_turns SET status = 'in_progress', thinking_chain_json = $3::jsonb, unit_final_actions_json = $4::jsonb WHERE match_id = $1 AND turn_number = $2`,
          [matchId, turnNumber, JSON.stringify(chain), JSON.stringify(actions)]
        )
        if (state.planId) {
          await pool.query(`UPDATE decision_plans SET status = 'in_progress' WHERE id = $1`, [state.planId])
        }
        broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
        return {
          turnNumber,
          sameTurnLoops: madeProgress ? 0 : state.sameTurnLoops + 1,
          lastError: '',
          lastFailureSignature: '',
          nextRoute: 'observe',
        }
      }

      const nextTurnStatus =
        outcome.status === 'waiting'
          ? 'waiting_settlement'
          : outcome.status === 'blocked' || outcome.status === 'overridden_by_player'
          ? 'blocked'
          : 'unresolved'

      await pool.query(
        `UPDATE match_turns SET status = $3, thinking_chain_json = $4::jsonb, unit_final_actions_json = $5::jsonb WHERE match_id = $1 AND turn_number = $2`,
        [matchId, turnNumber, nextTurnStatus, JSON.stringify(chain), JSON.stringify(actions)]
      )
      if (state.planId) {
        await pool.query(`UPDATE decision_plans SET status = $2 WHERE id = $1`, [state.planId, nextTurnStatus])
      }
      broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
      scheduleAutonomousLearning(matchId)

      const actionDetail = actionCode === 'move_unit' ? `:${rawParams.unit_id}:${rawParams.x}:${rawParams.y}` :
        actionCode === 'propose_exchange' ? JSON.stringify([rawParams.target_player, rawParams.offer, rawParams.offer_amount,
          rawParams.offer_duration, rawParams.request, rawParams.request_amount, rawParams.request_duration]) : ''
      const failSig = `${expectedSession}:${expectedTurn}:${actionCode}${actionDetail}:${outcome.submitDetail || outcome.status}`
      const repeated = Boolean(state.lastFailureSignature && state.lastFailureSignature === failSig)

      // In auto mode, a pure preflight rejection (submitStatus === 'blocked', zero game writes)
      // that has not repeated should automatically replan with blockedActions fed back instead of waking the human.
      const canAutoReplanBlocked =
        cfg.action_mode === 'auto' &&
        outcome.status === 'blocked' &&
        outcome.submitStatus === 'blocked' &&
        !repeated &&
        state.sameTurnLoops < 3

      if (canAutoReplanBlocked) {
        chain.push({
          id: `auto-recover-${Date.now()}`,
          role: 'system',
          title: `预检拒绝自动换方案（T${turnNumber} · ${actionCode}）`,
          timestamp: formatNowTime(),
          content: `${outcome.verificationSummary}。未对游戏产生写入，自动刷新观测并避开该不可执行动作重新规划。`,
        })
        await pool.query(
          `UPDATE match_turns SET status = 'in_progress', thinking_chain_json = $3::jsonb, unit_final_actions_json = $4::jsonb WHERE match_id = $1 AND turn_number = $2`,
          [matchId, turnNumber, JSON.stringify(chain), JSON.stringify(actions)]
        )
        if (state.planId) {
          await pool.query(`UPDATE decision_plans SET status = 'in_progress' WHERE id = $1`, [state.planId])
        }
        broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
        return {
          turnNumber,
          sameTurnLoops: state.sameTurnLoops + 1,
          lastError: '',
          lastFailureSignature: failSig,
          nextRoute: 'observe',
        }
      }

      const haltMsg = repeated
        ? `同局面同动作重复受阻（${outcome.verificationSummary}），已停止自动循环，请人工核对。`
        : outcome.verificationSummary

      return {
        lastError: haltMsg,
        lastFailureSignature: failSig,
        nextRoute: 'human_gate',
      }
    }

    // Persist incremental verified progress to PostgreSQL
    await pool.query(
      `UPDATE match_turns SET thinking_chain_json = $3::jsonb, unit_final_actions_json = $4::jsonb WHERE match_id = $1 AND turn_number = $2`,
      [matchId, turnNumber, JSON.stringify(chain), JSON.stringify(actions)]
    )
    broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
  }

  const advanced = Boolean((turnAdvancedTo && turnAdvancedTo > turnNumber) || matchFinished)
  const finalTurnStatus = advanced
    ? 'settled'
    : anyUnverified
    ? 'unverified'
    : pendingIndices.length > 0
    ? 'in_progress'
    : 'pending_review'

  await pool.query(
    `UPDATE match_turns SET status = $3, thinking_chain_json = $4::jsonb, unit_final_actions_json = $5::jsonb WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNumber, finalTurnStatus, JSON.stringify(chain), JSON.stringify(actions)]
  )
  if (state.planId) {
    await pool.query(`UPDATE decision_plans SET status = $2 WHERE id = $1`, [state.planId, finalTurnStatus])
  }
  broadcastMatchEvent(matchId, 'turn_updated', { turnNumber })
  if (advanced) {
    scheduleAutonomousLearning(matchId)
    // A continuous game reserves the model for live turns. Give exactly one queued
    // learning request a slot every ten settled turns so the worker can progress.
    await grantCheckpointLearning(matchId, state.session, turnNumber, cfg.action_mode)
  }

  return {
    turnNumber: turnAdvancedTo ?? turnNumber,
    sameTurnLoops: advanced || madeProgress ? 0 : state.sameTurnLoops + 1,
    sameTurnPhases: advanced ? 0 : state.sameTurnPhases + 1,
    ...(advanced
      ? {
          turnContinuationNote: '',
          turnUserInstruction: '',
          deferredEndTurn: false,
        }
      : {}),
    lastError: '',
    lastFailureSignature: '',
    nextRoute: advanced && cfg.action_mode === 'auto' && turnNumber % 50 === 0 ? 'yield_loop' : 'observe',
  }
}

type CompiledGraph = ReturnType<typeof buildCompiledGraph>

function buildCompiledGraph(checkpointer: PostgresSaver) {
  return new StateGraph(AgentState)
    .addNode('observe', observeNode)
    .addNode('plan_and_think', planAndThinkNode)
    .addNode('human_gate', humanGateNode)
    .addNode('execute_steps', executeStepsNode)
    .addEdge(START, 'observe')
    .addConditionalEdges('observe', (state) => (state.shouldStop ? END : 'plan_and_think'), [
      'plan_and_think',
      END,
    ])
    .addConditionalEdges('plan_and_think', (state) => (state.shouldStop ? END : 'human_gate'), [END, 'human_gate'])
    .addConditionalEdges(
      'human_gate',
      (state) => {
        if (state.nextRoute === 'execute') return 'execute_steps'
        if (state.nextRoute === 'rethink') return 'plan_and_think'
        if (state.nextRoute === 'observe') return 'observe'
        return END
      },
      ['execute_steps', 'plan_and_think', 'observe', END]
    )
    .addConditionalEdges(
      'execute_steps',
      (state) => state.nextRoute === 'human_gate' ? 'human_gate' : state.nextRoute === 'yield_loop' ? END : 'observe',
      ['observe', 'human_gate', END]
    )
    .compile({ checkpointer })
}

let compiledGraphPromise: Promise<CompiledGraph> | null = null

export async function getAgentGraph(): Promise<CompiledGraph> {
  if (!compiledGraphPromise) {
    compiledGraphPromise = (async () => {
      const checkpointer = new PostgresSaver(pool)
      await checkpointer.setup()
      return buildCompiledGraph(checkpointer)
    })()
  }
  return compiledGraphPromise
}

function threadConfig(matchId: string) {
  return {
    configurable: { thread_id: `xiaowen-match:${matchId}` },
    recursionLimit: 5000,
  }
}

async function isInterruptedAtHumanGate(graph: CompiledGraph, matchId: string): Promise<boolean> {
  try {
    const snap = await graph.getState(threadConfig(matchId))
    return Array.isArray(snap?.next) && snap.next.includes('human_gate')
  } catch {
    return false
  }
}

function launchBackground(matchId: string, runner: () => Promise<void>): void {
  const existing = activePromises.get(matchId)
  if (existing) return

  const task = (async () => {
    try {
      await runner()
      const graph = await getAgentGraph()
      while (runtimeMap.get(matchId)?.running && !pauseFlags.has(matchId)) {
        const checkpoint = await graph.getState(threadConfig(matchId))
        if (checkpoint.values?.nextRoute !== 'yield_loop' || checkpoint.next.length) break
        await graph.invoke({ matchId, nextRoute: '', shouldStop: false }, threadConfig(matchId))
      }
      if (runtimeMap.get(matchId)?.running) updateRuntime(matchId, {
        running: false, paused: pauseFlags.has(matchId), phase: pauseFlags.has(matchId) ? 'paused' : 'idle',
        phaseDetail: pauseFlags.has(matchId) ? '已暂停' : '执行循环已结束',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[agentGraph] match=${matchId} error:`, msg)
      updateRuntime(matchId, {
        running: false,
        phase: 'error',
        phaseDetail: `运行异常：${msg}`,
        lastError: msg,
        waitingForHuman: false,
      })
    } finally {
      resumingGate.delete(matchId)
      activePromises.delete(matchId)
    }
  })()

  activePromises.set(matchId, task)
}

export async function getAgentStatus(matchId: string): Promise<AgentRuntimeStatus> {
  const match = await queryOne<{ current_turn: number }>(`SELECT current_turn FROM matches WHERE id = $1`, [matchId])
  const cfg = await loadMatchConfig(matchId)
  const current = runtimeMap.get(matchId)
  if (current) {
    return {
      ...current,
      actionMode: cfg.action_mode,
      turnNumber: Math.max(current.turnNumber, match?.current_turn || 1),
    }
  }

  // Hydrate suspended interrupt state from PostgreSQL checkpoint after server restart
  const graph = await getAgentGraph()
  let interrupted = false
  let checkpointError = ''
  try {
    const snap = await graph.getState(threadConfig(matchId))
    interrupted = Array.isArray(snap?.next) && snap.next.includes('human_gate')
    const snapVals = snap?.values as Partial<AgentStateType> | undefined
    if (snapVals?.lastError) {
      checkpointError = String(snapVals.lastError)
    }
    if (!checkpointError && Array.isArray(snap?.tasks)) {
      for (const task of snap.tasks) {
        const intrs = (task as { interrupts?: Array<{ value?: { reason?: string } }> }).interrupts
        if (Array.isArray(intrs)) {
          for (const intr of intrs) {
            const reason = String(intr?.value?.reason || '')
            if (reason && reason !== 'awaiting_next_step') {
              checkpointError = reason
              break
            }
          }
        }
        if (checkpointError) break
      }
    }
  } catch {
    interrupted = false
  }

  const turnNum = match?.current_turn || 1
  const latestTurn = await queryOne<{
    status: string
    summary: string
    unit_final_actions_json: Array<Record<string, unknown>>
  }>(
    `SELECT status, summary, unit_final_actions_json
     FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
    [matchId, turnNum]
  )

  const pendingSteps = Array.isArray(latestTurn?.unit_final_actions_json)
    ? latestTurn.unit_final_actions_json.filter((a) => a.execution_status === 'awaiting_confirm').length
    : 0
  const effectiveError =
    checkpointError ||
    (latestTurn?.status === 'blocked'
      ? latestTurn.summary || '当前回合受阻，请核对或点击「重新思考」'
      : '')

  return updateRuntime(matchId, {
    running: false,
    phase: interrupted ? (cfg.action_mode === 'auto' ? 'paused' : 'waiting_human') : 'idle',
    phaseDetail: interrupted
      ? effectiveError
        ? `T${turnNum} 执行出现异常（${effectiveError}），已暂停等待核对或点击「启动运行 / 重新思考」`
        : pendingSteps > 0
        ? `T${turnNum} 规划就绪，点击「下一步」执行并自动衔接下回合思考`
        : `T${turnNum} 当前无待执行步骤，点击「重新思考」或「启动运行」继续`
      : '等待启动',
    turnNumber: turnNum,
    actionMode: cfg.action_mode,
    waitingForHuman: interrupted,
    paused: pauseFlags.has(matchId) || (interrupted && cfg.action_mode === 'auto'),
    lastError: effectiveError,
  })
}

export async function startAgentLoop(matchId: string, userInstruction = '', rethink = false): Promise<AgentRuntimeStatus> {
  pauseFlags.delete(matchId)
  const graph = await getAgentGraph()
  const interrupted = await isInterruptedAtHumanGate(graph, matchId)

  if (activePromises.has(matchId)) {
    return getAgentStatus(matchId)
  }

  const cfg = await loadMatchConfig(matchId)
  const status = updateRuntime(matchId, {
    running: true,
    phase: interrupted && userInstruction ? 'thinking' : 'observing',
    phaseDetail: userInstruction
      ? '小文正在结合你的指令重新推演...'
      : '正在同步实机局势...',
    actionMode: cfg.action_mode,
    waitingForHuman: false,
    paused: false,
    lastError: '',
  })

  launchBackground(matchId, async () => {
    if (interrupted) {
      resumingGate.add(matchId)
      await graph.invoke(
        new Command({
          resume: userInstruction || rethink || cfg.action_mode !== 'auto'
            ? { decision: 'rethink', instruction: userInstruction }
            : { decision: 'resume' },
        }),
        threadConfig(matchId)
      )
    } else {
      await graph.invoke(
        {
          matchId,
          userInstruction,
          turnUserInstruction: userInstruction,
          nextRoute: rethink || userInstruction ? 'rethink' : 'observe',
          sameTurnLoops: 0,
          sameTurnPhases: 0,
          turnContinuationNote: '',
          deferredEndTurn: false,
          lastError: '',
          lastFailureSignature: '',
        },
        threadConfig(matchId)
      )
    }
  })

  return status
}

export async function approveAgentNextStep(matchId: string): Promise<AgentRuntimeStatus> {
  pauseFlags.delete(matchId)
  const graph = await getAgentGraph()
  const interrupted = await isInterruptedAtHumanGate(graph, matchId)

  if (activePromises.has(matchId)) {
    return getAgentStatus(matchId)
  }

  const cfg = await loadMatchConfig(matchId)
  const match = await queryOne<{ current_turn: number }>(`SELECT current_turn FROM matches WHERE id = $1`, [matchId])
  const turnNum = match?.current_turn || 1

  const status = updateRuntime(matchId, {
    running: true,
    phase: 'executing',
    phaseDetail: `正在执行 T${turnNum} 步骤，完成后将自动推进并思考下一回合...`,
    turnNumber: turnNum,
    actionMode: cfg.action_mode,
    waitingForHuman: false,
    paused: false,
    lastError: '',
  })

  launchBackground(matchId, async () => {
    if (interrupted) {
      resumingGate.add(matchId)
      await graph.invoke(new Command({ resume: { decision: 'approve' } }), threadConfig(matchId))
    } else {
      // If server restarted on a turn that already had pending steps before LangGraph existed:
      // execute pending steps cleanly then enter observe -> plan_and_think -> human_gate loop!
      const turnRow = await queryOne<{ unit_final_actions_json: Array<Record<string, unknown>> }>(
        `SELECT unit_final_actions_json FROM match_turns WHERE match_id = $1 AND turn_number = $2`,
        [matchId, turnNum]
      )
      const hasPending = (turnRow?.unit_final_actions_json || []).some(
        (a) => a.execution_status === 'awaiting_confirm'
      )
      if (hasPending) {
        const res = await executeStepsNode({
          matchId,
          turnNumber: turnNum,
          session: '',
          actionMode: cfg.action_mode,
          userInstruction: '',
          lastError: '',
          nextRoute: '',
          shouldStop: false,
          pendingStepsCount: 0,
          approvedTurn: turnNum,
          sameTurnLoops: 0,
          sameTurnPhases: 0,
          turnContinuationNote: '',
          turnUserInstruction: '',
          deferredEndTurn: false,
          planId: '',
          observationId: '',
          lastFailureSignature: '',
        })
        if (res.lastError) {
          updateRuntime(matchId, {
            running: false,
            phase: 'waiting_human',
            phaseDetail: `执行异常：${res.lastError}`,
            lastError: res.lastError,
            waitingForHuman: true,
          })
          return
        }
      }
      await graph.invoke({ matchId, userInstruction: '' }, threadConfig(matchId))
    }
  })

  return status
}

export async function pauseAgentLoop(matchId: string): Promise<AgentRuntimeStatus> {
  pauseFlags.add(matchId)
  return updateRuntime(matchId, {
    paused: true,
    phaseDetail: activePromises.has(matchId)
      ? '已请求暂停，当前步骤完成后将停在人工确认处'
      : '已暂停',
  })
}
