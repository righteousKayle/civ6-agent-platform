import { randomUUID } from 'node:crypto'
import { unitHasOngoingOrder } from '../domain/unitActivity.js'
import { pool, queryOne } from '../db.js'
import { CONFIG } from '../config.js'
import {
  callMcpTool,
  fetchLiveSnapshot,
  sanitizeActionParameters,
} from '../bridge/mcpClient.js'
import {
  captureTrustedWorldState,
  persistObservation,
  sameGame,
  type ObservationBuildResult,
  type WorldState,
} from '../domain/world.js'

export type StepExecutionStatus =
  | 'awaiting_confirm'
  | 'advised_only'
  | 'submitting'
  | 'submitted'
  | 'confirmed'
  | 'waiting'
  | 'blocked'
  | 'failed'
  | 'unverified'
  | 'unresolved'
  | 'overridden_by_player'

export type VerificationOutcomeStatus =
  | 'pending'
  | 'confirmed'
  | 'waiting'
  | 'blocked'
  | 'unverified'
  | 'unresolved'
  | 'overridden_by_player'
  | 'failed'

export interface ExecuteActionRequest {
  matchId: string
  planId?: string | null
  stepId?: string
  stepIndex?: number
  requestId?: string
  actionCode: string
  actionLabel?: string
  parameters: Record<string, unknown>
  expectedSession: string
  expectedTurn: number
  actionMode: 'auto' | 'manual' | 'advise_only'
  host?: string
  /** Value observed at planning time (research / civic / city productionType) to distinguish intentional switches from mid-wait player overrides. */
  plannedBaseline?: string | null
  /** Optional trusted WorldState freshly verified from the immediately preceding step on the same session/turn to avoid redundant pre-step snapshots. */
  initialBeforeWorld?: WorldState
  /** Optional controller veto after the fresh read, before the first command. */
  beforeGuard?: (actual: WorldState) => boolean
}

export interface ExecuteActionOutcome {
  stepId: string
  requestId: string
  actionCode: string
  status: StepExecutionStatus
  submitStatus: string
  submitDetail: string
  verificationStatus: VerificationOutcomeStatus
  verificationSummary: string
  evidence: Record<string, unknown>
  playerOverrideDetected: boolean
  beforeWorld?: WorldState
  afterWorld?: WorldState
  rawReceipt?: Record<string, unknown>
  shouldHaltRemaining: boolean
  turnAdvancedTo?: number
  matchFinished?: boolean
  /** Preserve the actual final read even if the game disconnects before the next turn. */
  terminalObservation?: Extract<ObservationBuildResult, { ok: true }>
  /** A stop may be requested while end_turn is already in flight. */
  advancedObservation?: Extract<ObservationBuildResult, { ok: true }>
}

export interface BridgeAdapter {
  fetchSnapshot: typeof fetchLiveSnapshot
  executeAction: (args: {
    session: string
    turn: number
    action: string
    parameters: Record<string, unknown>
    request_id: string
    check_only: boolean
    settle_only?: boolean
  }) => Promise<{ status?: string; detail?: string | null; request_id?: string; [key: string]: unknown }>
}

export interface ExecutionPersistence {
  saveObservation: (world: WorldState, matchId: string) => Promise<void>
  findExecutionByStepId: (stepId: string) => Promise<{
    step_id: string
    request_id: string
    status: string
    submit_status: string
    submit_detail: string
    verification_status: string
    verification_summary: string
    verification_evidence_json: Record<string, unknown>
    player_override_detected: boolean
  } | null>
  upsertExecution: (row: {
    stepId: string
    planId: string | null
    matchId: string
    turnNumber: number
    stepIndex: number
    requestId: string
    actionCode: string
    parameters: Record<string, unknown>
    expectedSession: string
    expectedTurn: number
    status: StepExecutionStatus
    submitStatus: string
    submitDetail: string
    verificationStatus: VerificationOutcomeStatus
    verificationSummary: string
    evidence: Record<string, unknown>
    playerOverrideDetected: boolean
    beforeObservationId: string | null
    afterObservationId: string | null
  }) => Promise<void>
}

export interface ExecutorOptions {
  bridge?: BridgeAdapter
  persistence?: ExecutionPersistence
  pollDelayMs?: number
  verifyAttempts?: number
  endTurnVerifyAttempts?: number
  snapshotRecoveryWaitMs?: number
}

const DEFAULT_BRIDGE: BridgeAdapter = {
  fetchSnapshot: fetchLiveSnapshot,
  executeAction: (args) => callMcpTool('execute_game_action', args),
}

const PG_PERSISTENCE: ExecutionPersistence = {
  saveObservation: (world, matchId) => persistObservation(world, matchId),
  findExecutionByStepId: async (stepId) => {
    return queryOne(
      `SELECT step_id, request_id, status, submit_status, submit_detail,
              verification_status, verification_summary, verification_evidence_json,
              player_override_detected
       FROM action_executions WHERE step_id = $1`,
      [stepId]
    )
  },
  upsertExecution: async (row) => {
    await pool.query(
      `INSERT INTO action_executions (
         step_id, plan_id, match_id, turn_number, step_index, request_id,
         action_code, parameters_json, expected_session, expected_turn,
         status, submit_status, submit_detail, verification_status,
         verification_summary, verification_evidence_json, player_override_detected,
         before_observation_id, after_observation_id, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,NOW())
       ON CONFLICT (step_id) DO UPDATE SET
         status = EXCLUDED.status,
         submit_status = EXCLUDED.submit_status,
         submit_detail = EXCLUDED.submit_detail,
         verification_status = EXCLUDED.verification_status,
         verification_summary = EXCLUDED.verification_summary,
         verification_evidence_json = EXCLUDED.verification_evidence_json,
         player_override_detected = EXCLUDED.player_override_detected,
         before_observation_id = COALESCE(EXCLUDED.before_observation_id, action_executions.before_observation_id),
         after_observation_id = COALESCE(EXCLUDED.after_observation_id, action_executions.after_observation_id),
         updated_at = NOW()`,
      [
        row.stepId,
        row.planId,
        row.matchId,
        row.turnNumber,
        row.stepIndex,
        row.requestId,
        row.actionCode,
        JSON.stringify(row.parameters),
        row.expectedSession,
        row.expectedTurn,
        row.status,
        row.submitStatus,
        row.submitDetail,
        row.verificationStatus,
        row.verificationSummary,
        JSON.stringify(row.evidence),
        row.playerOverrideDetected,
        row.beforeObservationId,
        row.afterObservationId,
      ]
    )
  },
}

// Host-level write serialization lock so two matches/requests never write to the same game simultaneously
const hostLocks = new Map<string, Promise<void>>()

async function withHostLock<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const key = host || CONFIG.defaultGameHost
  const prev = hostLocks.get(key) || Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = prev.then(() => gate)
  hostLocks.set(key, queued)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (hostLocks.get(key) === queued) {
      hostLocks.delete(key)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function extractPlannedBaseline(
  actionCode: string,
  params: Record<string, unknown>,
  world: WorldState
): string | undefined {
  if (actionCode === 'research') {
    return world.research || ''
  }
  if (actionCode === 'civic') {
    return world.civic || ''
  }
  if (actionCode === 'set_production') {
    const cid = String(params.city_id ?? '')
    return world.cities[cid]?.productionType || ''
  }
  return undefined
}

export function resolveEffectivePlannedBaseline(
  actionCode: string,
  params: Record<string, unknown>,
  plannedBaseline: string | null | undefined,
  priorSteps: Array<Record<string, unknown>>
): string | undefined {
  let effective = plannedBaseline != null ? String(plannedBaseline) : undefined
  if (actionCode !== 'set_production' && actionCode !== 'research' && actionCode !== 'civic') {
    return effective
  }

  for (const prev of priorSteps) {
    if (String(prev.action_code || '') !== actionCode) continue
    if (String(prev.execution_status || '') !== 'confirmed') continue
    const prevParams =
      prev.parameters && typeof prev.parameters === 'object'
        ? (prev.parameters as Record<string, unknown>)
        : {}
    const ev =
      prev.verification_evidence && typeof prev.verification_evidence === 'object'
        ? (prev.verification_evidence as Record<string, unknown>)
        : {}

    if (actionCode === 'set_production') {
      const cid = String(params.city_id ?? '')
      if (!cid || String(prevParams.city_id ?? '') !== cid) continue
      const afterProd = ev.after ?? (prevParams.append ? undefined : prevParams.item)
      if (typeof afterProd === 'string' && afterProd) {
        effective = afterProd
      }
      continue
    }

    const afterKey = actionCode === 'research' ? 'after_research' : 'after_civic'
    const afterItem = ev[afterKey] ?? prevParams.item
    if (typeof afterItem === 'string' && afterItem) {
      effective = afterItem
    }
  }

  return effective
}

function detectPreSubmitPlayerOverride(
  actionCode: string,
  params: Record<string, unknown>,
  before: WorldState,
  plannedBaseline?: string | null
): { overridden: boolean; summary: string; evidence: Record<string, unknown> } {
  const baseline = plannedBaseline ?? ''

  if (actionCode === 'research') {
    const target = String(params.item || '')
    const observed = before.research || ''
    if (observed && target && observed !== target && observed !== baseline) {
      return {
        overridden: true,
        summary: `等待期间玩家已自行将研究目标改为 ${observed}（原计划为 ${target}），承认玩家选择，停止覆盖且不计为小文执行成功`,
        evidence: {
          planned_item: target,
          planned_baseline: baseline,
          observed_research: observed,
          stage: 'pre_submit',
        },
      }
    }
  }

  if (actionCode === 'civic') {
    const target = String(params.item || '')
    const observed = before.civic || ''
    if (observed && target && observed !== target && observed !== baseline) {
      return {
        overridden: true,
        summary: `等待期间玩家已自行将市政目标改为 ${observed}（原计划为 ${target}），承认玩家选择，停止覆盖`,
        evidence: {
          planned_item: target,
          planned_baseline: baseline,
          observed_civic: observed,
          stage: 'pre_submit',
        },
      }
    }
  }

  if (actionCode === 'set_production') {
    const cid = String(params.city_id ?? '')
    const target = String(params.item || '')
    const city = before.cities[cid]
    const observed = city?.productionType || ''
    if (city && observed && target && observed !== target && observed !== baseline) {
      return {
        overridden: true,
        summary: `等待期间城市 ${city.name} 已被玩家设为生产 ${observed}（原计划为 ${target}），承认玩家选择，不擅自改回`,
        evidence: {
          city_id: cid,
          planned_item: target,
          planned_baseline: baseline,
          observed_production: observed,
          stage: 'pre_submit',
        },
      }
    }
  }

  return { overridden: false, summary: '', evidence: {} }
}

export interface EvidenceVerdict {
  status: VerificationOutcomeStatus
  summary: string
  evidence: Record<string, unknown>
  playerOverrideDetected?: boolean
  turnAdvancedTo?: number
  matchFinished?: boolean
}

export function evaluateActionEvidence(
  actionCode: string,
  params: Record<string, unknown>,
  before: WorldState,
  after: WorldState,
  isFinalAttempt: boolean
): EvidenceVerdict {
  if (after.session !== before.session) {
    return {
      status: 'unresolved',
      summary: `核验期间检测到游戏会话切换（${before.session} → ${after.session}），原动作结果无法在旧会话下确认`,
      evidence: { before_session: before.session, after_session: after.session },
    }
  }
  if (!sameGame(before, after) || after.turn < before.turn) {
    return {
      status: 'unresolved',
      summary: '核验期间主机或玩家发生变化，或回合倒退，无法确认原动作结果',
      evidence: { before_player: before.player, after_player: after.player, before_turn: before.turn, after_turn: after.turn },
    }
  }

  if (actionCode === 'research') {
    const target = String(params.item || '')
    if (after.research === target) {
      return {
        status: 'confirmed',
        summary: `游戏已确认当前正在研究 ${target}（已开始研究，非研究完成）`,
        evidence: { before_research: before.research, after_research: after.research, target },
      }
    }
    if (after.research && after.research !== target && after.research !== before.research) {
      return {
        status: 'overridden_by_player',
        playerOverrideDetected: true,
        summary: `读回发现研究目标已变为 ${after.research}（非计划中的 ${target}），承认玩家最新选择，不记为小文执行成功`,
        evidence: { before_research: before.research, after_research: after.research, target },
      }
    }
    if (!isFinalAttempt) {
      return { status: 'pending', summary: '等待游戏同步研究选择...', evidence: {} }
    }
    return {
      status: 'unverified',
      summary: `已提交选科技 ${target}，但读回当前研究仍为 ${after.research || '空'}，保留未核验`,
      evidence: { before_research: before.research, after_research: after.research, target },
    }
  }

  if (actionCode === 'civic') {
    const target = String(params.item || '')
    if (after.civic === target) {
      return {
        status: 'confirmed',
        summary: `游戏已确认当前正在推进市政 ${target}（已开始推进，非完成）`,
        evidence: { before_civic: before.civic, after_civic: after.civic, target },
      }
    }
    if (after.civic && after.civic !== target && after.civic !== before.civic) {
      return {
        status: 'overridden_by_player',
        playerOverrideDetected: true,
        summary: `读回发现市政目标已变为 ${after.civic}（非计划中的 ${target}），承认玩家最新选择，不记为小文执行成功`,
        evidence: { before_civic: before.civic, after_civic: after.civic, target },
      }
    }
    if (!isFinalAttempt) {
      return { status: 'pending', summary: '等待游戏同步市政选择...', evidence: {} }
    }
    return {
      status: 'unverified',
      summary: `已提交选市政 ${target}，但读回仍为 ${after.civic || '空'}，保留未核验`,
      evidence: { before_civic: before.civic, after_civic: after.civic, target },
    }
  }

  if (actionCode === 'explore') {
    const uid = String(params.unit_id ?? '')
    const bUnit = before.units[uid]
    const aUnit = after.units[uid]
    const moved = Boolean(bUnit && aUnit && (bUnit.x !== aUnit.x || bUnit.y !== aUnit.y))
    const movesChanged = Boolean(bUnit && aUnit && aUnit.moves !== bUnit.moves)
    const activityChanged = Boolean(bUnit && aUnit && aUnit.activity !== bUnit.activity && aUnit.activity >= 0)
    // Per architecture baseline: moving one tile alone does NOT prove auto-explore is active.
    const explicitAutoExplore = Boolean(aUnit?.autoExplore)
    if (explicitAutoExplore) {
      return {
        status: 'confirmed',
        summary: `已确认单位 ${uid} 开启自动探索状态`,
        evidence: { unit_id: uid, moved, moves_changed: movesChanged, auto_explore: true, auto_explore_proof: 'explicit_flag' },
      }
    }
    // Civ 6's InGame Lua API has no Unit:GetOperationType() and Unit:IsAutomated() returns
    // false for AUTOMATE_EXPLORE. After RequestOperation(AUTOMATE_EXPLORE) succeeds, confirm
    // when the unit transitions into an operation activity AND moves or spends movement.
    if ((moved || movesChanged) && activityChanged) {
      return {
        status: 'confirmed',
        summary: moved
          ? `已确认自动探索并观测到单位操作状态切换与位移 (${bUnit?.x},${bUnit?.y})→(${aUnit?.x},${aUnit?.y})`
          : `已确认自动探索并观测到单位操作状态切换与移动力变化`,
        evidence: {
          unit_id: uid,
          moved,
          moves_changed: movesChanged,
          activity_before: bUnit?.activity ?? null,
          activity_after: aUnit?.activity ?? null,
          auto_explore_proof: 'activity_and_move',
        },
      }
    }
    if (!isFinalAttempt && !moved && !movesChanged && !activityChanged) {
      return { status: 'pending', summary: '等待单位探索反馈...', evidence: {} }
    }
    return {
      status: 'unverified',
      summary: moved
        ? `已提交自动探索并观测到单位位移 (${bUnit?.x},${bUnit?.y})→(${aUnit?.x},${aUnit?.y})，但仅位移无法证明自动探索已启用，按证据标准保留未核验`
        : `已提交自动探索，但未观测到可验证的自动探索状态变化，保留未核验`,
      evidence: {
        unit_id: uid,
        moved,
        moves_changed: movesChanged,
        activity_before: bUnit?.activity ?? null,
        activity_after: aUnit?.activity ?? null,
        auto_explore_observed: false,
      },
    }
  }

  if (actionCode === 'end_turn') {
    if (after.finished) {
      return {
        status: 'confirmed',
        matchFinished: true,
        turnAdvancedTo: after.turn,
        summary: `游戏已确认于第 ${after.turn} 回合终局`,
        evidence: { before_turn: before.turn, after_turn: after.turn, finished: true },
      }
    }
    if (after.turn > before.turn) {
      return {
        status: 'confirmed',
        turnAdvancedTo: after.turn,
        summary: `已确认同会话由 T${before.turn} 推进至 T${after.turn}`,
        evidence: { before_turn: before.turn, after_turn: after.turn, active: after.active },
      }
    }
    if (after.dialogue && Array.isArray(after.dialogue.choices) && after.dialogue.choices.length > 0) {
      return {
        status: 'waiting',
        summary: `已提交结束回合，当前出现外交弹窗（会话 ${after.dialogue.id} / ${after.dialogue.type}），需等待外交交互处理，原回合暂不结算`,
        evidence: {
          before_turn: before.turn,
          after_turn: after.turn,
          active: after.active,
          can_end: after.canEnd,
          blocker: after.blocker,
          dialogue: after.dialogue,
        },
      }
    }
    if (!isFinalAttempt) {
      return { status: 'pending', summary: '等待 AI 回合演算并切换至下一回合...', evidence: {} }
    }
    if (after.dialogue) {
      return {
        status: 'waiting',
        summary: `已提交结束回合，当前出现外交弹窗（会话 ${after.dialogue.id} / ${after.dialogue.type}），需等待外交交互处理，原回合暂不结算`,
        evidence: {
          before_turn: before.turn,
          after_turn: after.turn,
          active: after.active,
          can_end: after.canEnd,
          blocker: after.blocker,
          dialogue: after.dialogue,
        },
      }
    }
    if (!after.active) {
      return {
        status: 'waiting',
        summary: `已提交结束回合，当前处于非己方活动期（AI 回合或过场中），保持等待而非宣称已进入 T${before.turn + 1}`,
        evidence: {
          before_turn: before.turn,
          after_turn: after.turn,
          active: after.active,
          can_end: after.canEnd,
          blocker: after.blocker,
        },
      }
    }
    if (!after.canEnd || (after.blocker && after.blocker !== 'NO_ENDTURN_BLOCKING' && after.blocker !== 'NONE')) {
      return {
        status: 'waiting',
        summary: `已提交结束回合，但仍停留在 T${after.turn} 且存在阻塞项 ${after.blocker}，需先处理阻塞`,
        evidence: {
          before_turn: before.turn,
          after_turn: after.turn,
          active: after.active,
          can_end: after.canEnd,
          blocker: after.blocker,
        },
      }
    }
    return {
      status: 'waiting',
      summary: `已提交结束回合，尚未观测到进入 T${before.turn + 1}，保持等待状态`,
      evidence: {
        before_turn: before.turn,
        after_turn: after.turn,
        active: after.active,
        can_end: after.canEnd,
        blocker: after.blocker,
      },
    }
  }

  if (actionCode === 'purchase_item') {
    const cityId = String(params.city_id ?? '')
    const item = String(params.item ?? '')
    const balanceKey = params.currency === 'faith' ? 'faith' : 'gold'
    const beforeBalance = before.economy?.[balanceKey]
    const afterBalance = after.economy?.[balanceKey]
    const beforeBuildings = before.cityBuildings?.[cityId]
    const newBuilding = beforeBuildings && !beforeBuildings.includes(item) &&
      after.cityBuildings?.[cityId]?.includes(item)
    const newUnit = item.startsWith('UNIT_') && Object.values(after.units).find((unit) =>
      unit.type === item && !before.units[String(unit.id)]
    )
    const confirmed = before.turn === after.turn && beforeBalance != null && afterBalance != null &&
      afterBalance < beforeBalance && Boolean(newBuilding || newUnit)
    return {
      status: confirmed ? 'confirmed' : isFinalAttempt ? 'unverified' : 'pending',
      summary: confirmed ? `已确认购买 ${item} 生效` : isFinalAttempt ? '购买已提交，游戏读回证据不足' : '等待购买结算',
      evidence: { city_id: cityId, item, before_balance: beforeBalance, after_balance: afterBalance,
        new_building: Boolean(newBuilding), new_unit_id: newUnit ? newUnit.id : null },
    }
  }

  if (actionCode === 'set_production') {
    const cid = String(params.city_id ?? '')
    const target = String(params.item || '')
    const append = params.append === true
    const bCity = before.cities[cid]
    const aCity = after.cities[cid]
    if (aCity && aCity.productionType === target) {
      return {
        status: 'confirmed',
        summary: `已确认城市 ${aCity.name} 开始生产 ${target}`,
        evidence: { city_id: cid, before: bCity?.productionType || '', after: aCity.productionType },
      }
    }
    if (append && aCity && aCity.productionType) {
      return {
        status: 'confirmed',
        summary: `已确认城市 ${aCity.name} 将 ${target} 追加至生产队列（当前仍在生产 ${aCity.productionType}）`,
        evidence: { city_id: cid, append: true, item: target, current: aCity.productionType },
      }
    }
    if (aCity && aCity.productionType && aCity.productionType !== target && aCity.productionType !== bCity?.productionType) {
      return {
        status: 'overridden_by_player',
        playerOverrideDetected: true,
        summary: `读回发现城市 ${aCity.name} 生产已变为 ${aCity.productionType}（非计划 ${target}），承认玩家选择`,
        evidence: { city_id: cid, planned: target, observed: aCity.productionType },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待城市生产队列更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交城市 ${cid} 生产 ${target}，但读回队列仍为 ${aCity?.productionType || '空'}，保留未核验`,
      evidence: { city_id: cid, before: bCity?.productionType || '', after: aCity?.productionType || '' },
    }
  }

  if (actionCode === 'set_policy_slot') {
    const slot = Number(params.slot)
    const target = String(params.item || '')
    if (Number.isInteger(slot) && after.policies[slot] === target) {
      return {
        status: 'confirmed',
        summary: `已确认政策槽 #${slot + 1} 装配 ${target}`,
        evidence: { slot, before: before.policies[slot] || '-', after: after.policies[slot] },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待政策槽位生效...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交装配政策 ${target}，读回槽位 #${slot + 1} 为 ${after.policies[slot] || '-'}，保留未核验`,
      evidence: { slot, target, observed: after.policies[slot] || '-' },
    }
  }

  if (actionCode === 'change_government') {
    const target = String(params.item || '')
    const govChanged =
      !after.availableGovernments.includes(target) ||
      (before.economy?.government && after.economy?.government && after.economy.government !== before.economy.government)
    if (govChanged) {
      return {
        status: 'confirmed',
        summary: `已确认政体切换为 ${after.economy?.government || target}`,
        evidence: { before: before.economy?.government || '', after: after.economy?.government || '', target },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待政体切换生效...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交切换政体 ${target}，未观测到政体变化，保留未核验`,
      evidence: { target, observed: after.economy?.government || '' },
    }
  }

  if (actionCode === 'send_envoy') {
    const targetPlayer = Number(params.target_player)
    const beforeAvail = before.economy?.envoys_available ?? 0
    const afterAvail = after.economy?.envoys_available ?? 0
    const bCs = before.cityStates.find((c) => c.player_id === targetPlayer)
    const aCs = after.cityStates.find((c) => c.player_id === targetPlayer)
    if (afterAvail < beforeAvail || (bCs && aCs && aCs.envoys_sent > bCs.envoys_sent)) {
      return {
        status: 'confirmed',
        summary: `已确认向城邦 #${targetPlayer} 派出使者（已派 ${aCs?.envoys_sent ?? '?'}，剩余 ${afterAvail}）`,
        evidence: { target_player: targetPlayer, before_avail: beforeAvail, after_avail: afterAvail },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待使者数量更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交派遣使者，但未观测到可用使者或城邦使者数变化，保留未核验`,
      evidence: { target_player: targetPlayer, before_avail: beforeAvail, after_avail: afterAvail },
    }
  }

  if (actionCode === 'found_city') {
    const uid = String(params.unit_id ?? '')
    const beforeCities = Object.keys(before.cities).length
    const afterCities = Object.keys(after.cities).length
    if (afterCities > beforeCities || !after.units[uid]) {
      return {
        status: 'confirmed',
        summary: `已确认建立新城市（城市数 ${beforeCities} → ${afterCities}）`,
        evidence: { unit_id: uid, before_cities: beforeCities, after_cities: afterCities },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待建城结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交建城请求，但城市数仍为 ${afterCities}，保留未核验`,
      evidence: { unit_id: uid, before_cities: beforeCities, after_cities: afterCities },
    }
  }

  if (actionCode === 'move_unit') {
    const uid = String(params.unit_id ?? '')
    const bUnit = before.units[uid]
    const aUnit = after.units[uid]
    if (bUnit && aUnit && (aUnit.x !== bUnit.x || aUnit.y !== bUnit.y || aUnit.moves < bUnit.moves)) {
      // The first animation frame may expose the destination before movement is deducted.
      if (!isFinalAttempt && unitHasOngoingOrder(aUnit.activity, aUnit.autoExplore) && aUnit.moves === bUnit.moves)
        return { status: 'pending', summary: '等待移动力结算...', evidence: {} }
      const reachedExact = aUnit.x === Number(params.x) && aUnit.y === Number(params.y)
      return {
        status: 'confirmed',
        summary: reachedExact
          ? `已确认单位到达目标 (${aUnit.x}, ${aUnit.y})，剩余移动力 ${aUnit.moves}`
          : `已确认单位沿路径移动 (${bUnit.x},${bUnit.y})→(${aUnit.x},${aUnit.y})，剩余移动力 ${aUnit.moves}`,
        evidence: {
          unit_id: uid,
          from: [bUnit.x, bUnit.y],
          to: [aUnit.x, aUnit.y],
          target: [params.x, params.y],
          reached_exact: reachedExact,
          moves_before: bUnit.moves,
          moves_after: aUnit.moves,
        },
      }
    }
    if (
      bUnit && aUnit &&
      !unitHasOngoingOrder(bUnit.activity, bUnit.autoExplore) &&
      unitHasOngoingOrder(aUnit.activity, aUnit.autoExplore)
    ) {
      return {
        status: 'unverified',
        summary: '移动指令已进入执行队列，尚未观测到抵达目标',
        evidence: { unit_id: uid, queued: true, reached_exact: false, target: [params.x, params.y] },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待单位移动结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交移动指令，但未观测到单位坐标或移动力变化，保留未核验`,
      evidence: { unit_id: uid, before: bUnit || null, after: aUnit || null },
    }
  }

  if (actionCode === 'purchase_plot') {
    const cid = String(params.city_id ?? '')
    const tx = Number(params.x)
    const ty = Number(params.y)
    const beforePurch = before.cityTiles?.[cid]?.purchasable_plots || []
    const afterPurch = after.cityTiles?.[cid]?.purchasable_plots || []
    const removedFromPurch =
      beforePurch.some((p) => p.x === tx && p.y === ty) &&
      !afterPurch.some((p) => p.x === tx && p.y === ty)
    const goldDropped =
      before.economy != null && after.economy != null && after.economy.gold < before.economy.gold
    const nowWorked = Boolean(after.cityTiles?.[cid]?.worked_tiles.some((p) => p.x === tx && p.y === ty))
    if (removedFromPurch || goldDropped || nowWorked) {
      return {
        status: 'confirmed',
        summary: `已确认城市 ${cid} 购买地块 (${tx}, ${ty})`,
        evidence: {
          city_id: cid,
          x: tx,
          y: ty,
          gold_before: before.economy?.gold ?? null,
          gold_after: after.economy?.gold ?? null,
          removed_from_purchasable: removedFromPurch,
        },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待购买地块结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交购买地块 (${tx}, ${ty})，但未观测到金币或可购地块变化，保留未核验`,
      evidence: { city_id: cid, x: tx, y: ty },
    }
  }

  if (actionCode === 'swap_tile') {
    const cid = String(params.city_id ?? '')
    const tx = Number(params.x)
    const ty = Number(params.y)
    const beforeSwap = before.cityTiles?.[cid]?.swappable_plots || []
    const afterSwap = after.cityTiles?.[cid]?.swappable_plots || []
    const removedFromSwap =
      beforeSwap.some((p) => p.x === tx && p.y === ty) &&
      !afterSwap.some((p) => p.x === tx && p.y === ty)
    const movedToTargetWorked = Boolean(
      !before.cityTiles?.[cid]?.worked_tiles.some((p) => p.x === tx && p.y === ty) &&
        after.cityTiles?.[cid]?.worked_tiles.some((p) => p.x === tx && p.y === ty),
    )
    const ownerEntryNowPointsToCid = Object.entries(after.cityTiles || {}).some(
      ([otherCid, info]) =>
        otherCid !== cid && info.swappable_plots.some((p) => p.x === tx && p.y === ty && String(p.owner_city_id) === cid),
    )
    if (removedFromSwap || movedToTargetWorked || ownerEntryNowPointsToCid) {
      return {
        status: 'confirmed',
        summary: `已确认将地块 (${tx}, ${ty}) 划归城市 ${cid}`,
        evidence: {
          city_id: cid,
          x: tx,
          y: ty,
          removed_from_swappable: removedFromSwap,
          owner_entry_updated: ownerEntryNowPointsToCid,
        },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待交换地块归属结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交交换地块 (${tx}, ${ty}) 至城市 ${cid}，但未观测到地块归属变化，保留未核验`,
      evidence: { city_id: cid, x: tx, y: ty },
    }
  }

  if (actionCode === 'manage_citizen') {
    const cid = String(params.city_id ?? '')
    const tx = Number(params.x)
    const ty = Number(params.y)
    const wantLocked = Boolean(params.locked)
    const afterTile = after.cityTiles?.[cid]?.worked_tiles.find((p) => p.x === tx && p.y === ty)
    if (afterTile && afterTile.locked === wantLocked) {
      return {
        status: 'confirmed',
        summary: `已确认城市 ${cid} 在 (${tx}, ${ty}) 的市民已${wantLocked ? '锁定' : '解锁'}`,
        evidence: { city_id: cid, x: tx, y: ty, locked: afterTile.locked },
      }
    }
    if (!wantLocked && after.cityTiles?.[cid] && !afterTile) {
      return {
        status: 'confirmed',
        summary: `已确认城市 ${cid} 在 (${tx}, ${ty}) 的市民锁定已解除`,
        evidence: { city_id: cid, x: tx, y: ty, locked: false },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待市民锁定状态更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交市民${wantLocked ? '锁定' : '解锁'} (${tx}, ${ty})，但读回状态未确认变化，保留未核验`,
      evidence: { city_id: cid, x: tx, y: ty, want_locked: wantLocked, observed: afterTile || null },
    }
  }

  if (
    actionCode === 'build_improvement' ||
    actionCode === 'repair_improvement' ||
    actionCode === 'remove_feature' ||
    actionCode === 'harvest_resource' ||
    actionCode === 'rush_wonder' ||
    actionCode === 'rush_district'
  ) {
    const uid = Number(params.unit_id ?? -1)
    const bUnit = before.units[String(uid)]
    const aUnit = after.units[String(uid)]
    const bTask = before.builderTasks.find((b) => b.unit_id === uid)
    const aTask = after.builderTasks.find((b) => b.unit_id === uid)
    const chargesDropped = Boolean(bTask && (!aTask || aTask.charges < bTask.charges))
    const canHereCleared = Boolean(
      bTask &&
        aTask &&
        (actionCode === 'repair_improvement'
          ? !aTask.can_build_here.includes('REPAIR')
          : actionCode === 'build_improvement'
            ? !aTask.can_build_here.includes(String(params.item || ''))
            : actionCode === 'remove_feature'
              ? Boolean(bTask.can_remove_feature && !aTask.can_remove_feature) || Boolean(bTask.feature && !aTask.feature)
              : actionCode === 'harvest_resource'
                ? Boolean(bTask.can_harvest_resource && !aTask.can_harvest_resource) || Boolean(bTask.resource && !aTask.resource)
                : false)
    )
    const movesDropped = Boolean(bUnit && (!aUnit || aUnit.moves < bUnit.moves))
    if (!aUnit || chargesDropped || canHereCleared || movesDropped) {
      return {
        status: 'confirmed',
        summary:
          actionCode === 'repair_improvement'
            ? `已确认完成地块改良设施修复`
            : actionCode === 'remove_feature'
              ? `已确认清除地块地貌/砍树（剩余劳力 ${aTask?.charges ?? 0}）`
              : actionCode === 'harvest_resource'
                ? `已确认收获地块加成资源（剩余劳力 ${aTask?.charges ?? 0}）`
                : actionCode === 'rush_wonder'
                  ? `已确认消耗建造者劳力加速奇观建造（剩余劳力 ${aTask?.charges ?? 0}）`
                  : actionCode === 'rush_district'
                    ? `已确认消耗建造者劳力加速区域建造（剩余劳力 ${aTask?.charges ?? 0}）`
                    : `已确认修建改良 ${String(params.item || '')}（剩余劳力 ${aTask?.charges ?? 0}）`,
        evidence: {
          unit_id: uid,
          charges_before: bTask?.charges ?? null,
          charges_after: aTask?.charges ?? 0,
          moves_before: bUnit?.moves ?? null,
          moves_after: aUnit?.moves ?? null,
        },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待建造者改良结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交建造者操作 ${actionCode}，但未观测到劳力、移动力或地块状态变化，保留未核验`,
      evidence: { unit_id: uid, before_charges: bTask?.charges ?? null, after_charges: aTask?.charges ?? null },
    }
  }

  if (['skip_unit', 'fortify_unit', 'heal_unit', 'alert_unit', 'sleep_unit'].includes(actionCode)) {
    const uid = String(params.unit_id ?? '')
    const bUnit = before.units[uid]
    const aUnit = after.units[uid]
    const readyChanged = before.readyUnit === Number(uid) && after.readyUnit !== Number(uid)
    const activityChanged = Boolean(bUnit && aUnit && aUnit.activity !== bUnit.activity)
    const movesChanged = Boolean(bUnit && aUnit && aUnit.moves < bUnit.moves)
    if (readyChanged || activityChanged || movesChanged) {
      return {
        status: 'confirmed',
        summary: `已确认单位 ${uid} 执行 ${actionCode} 生效`,
        evidence: {
          unit_id: uid,
          ready_changed: readyChanged,
          activity_before: bUnit?.activity ?? null,
          activity_after: aUnit?.activity ?? null,
          moves_before: bUnit?.moves ?? null,
          moves_after: aUnit?.moves ?? null,
        },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待单位状态更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交 ${actionCode}，但未观测到单位待命或活动状态变化，保留未核验`,
      evidence: { unit_id: uid, before_ready: before.readyUnit, after_ready: after.readyUnit },
    }
  }

  if (actionCode === 'respond_to_dialogue') {
    const dlgId = Number(params.dialogue_id ?? -1)
    const dlgClosedOrChanged =
      !after.dialogue ||
      after.dialogue.id !== dlgId ||
      after.dialogue.serial !== Number(params.statement_serial ?? -1)
    if (dlgClosedOrChanged) {
      return {
        status: 'confirmed',
        summary: `已确认外交弹窗 #${dlgId} 回应（${String(params.choice || '')}）生效`,
        evidence: { dialogue_id: dlgId, before_dialogue: before.dialogue, after_dialogue: after.dialogue },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待外交对话响应结算...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交外交回应，但弹窗 #${dlgId} 仍未变化，保留未核验`,
      evidence: { dialogue_id: dlgId, after_dialogue: after.dialogue },
    }
  }

  if (actionCode === 'open_diplomacy') {
    const targetPlayer = Number(params.target_player ?? -1)
    const interaction = String(params.interaction || '')
    const bDip = before.diplomacyDetails?.find((d) => d.player_id === targetPlayer)
    const aDip = after.diplomacyDetails?.find((d) => d.player_id === targetPlayer)
    const bCiv = before.metCivs.find((c) => c.player_id === targetPlayer)
    const aCiv = after.metCivs.find((c) => c.player_id === targetPlayer)
    const changed =
      Boolean(after.dialogue && after.dialogue.other === targetPlayer) ||
      Boolean(bDip && aDip && (aDip.has_delegation !== bDip.has_delegation || aDip.is_friend !== bDip.is_friend || aDip.has_embassy !== bDip.has_embassy)) ||
      Boolean(bCiv && aCiv && aCiv.at_war !== bCiv.at_war) ||
      (before.economy && after.economy && after.economy.gold !== before.economy.gold)
    if (changed) {
      return {
        status: 'confirmed',
        summary: `已确认对玩家 #${targetPlayer} 发起外交操作 ${interaction} 生效`,
        evidence: { target_player: targetPlayer, interaction, after_dip: aDip || null },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: `等待外交操作 ${interaction} 结算...`, evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交外交操作 ${interaction}，暂未观测到外交状态或金币变化，保留未核验`,
      evidence: { target_player: targetPlayer, interaction },
    }
  }

  if (actionCode === 'respond_to_deal' || actionCode === 'propose_exchange') {
    const targetPlayer = Number(params.target_player ?? -1)
    const bDip = before.diplomacyDetails?.find((d) => d.player_id === targetPlayer)
    const aDip = after.diplomacyDetails?.find((d) => d.player_id === targetPlayer)
    const goldChanged = Boolean(before.economy && after.economy && after.economy.gold !== before.economy.gold)
    const incomeChanged = Boolean(before.economy && after.economy && after.economy.gold_per_turn !== before.economy.gold_per_turn)
    const dealCleared = Boolean(bDip?.incoming_deal && !aDip?.incoming_deal)
    const dealPending = Boolean(aDip?.pending_deal && !bDip?.pending_deal)
    const dialogue = after.dialogue
    const newDealPhase = dialogue?.other === targetPlayer && dialogue.type === 'MAKE_DEAL' &&
      (dialogue.id !== before.dialogue?.id || dialogue.serial !== before.dialogue?.serial || dialogue.phase !== before.dialogue?.phase)
      ? dialogue.phase : undefined
    const accepted = newDealPhase === 'AI_ACCEPT_DEAL' || newDealPhase === 'HUMAN_ACCEPT_DEAL'
    const refused = newDealPhase === 'AI_REFUSE_DEAL' || newDealPhase === 'HUMAN_REFUSE_DEAL'
    const rejecting = actionCode === 'respond_to_deal' && params.accept === false
    const oneTimeGold = (params.request === 'GOLD' && Number(params.request_duration ?? 0) === 0 ? Number(params.request_amount) : 0) -
      (params.offer === 'GOLD' && Number(params.offer_duration ?? 0) === 0 ? Number(params.offer_amount) : 0)
    const exactGoldTransfer = Boolean(oneTimeGold && before.economy && after.economy && bDip && aDip &&
      Math.abs(after.economy.gold - before.economy.gold - oneTimeGold) < 0.01 &&
      Math.abs(aDip.gold - bDip.gold + oneTimeGold) < 0.01)
    const resourceTransfer = ['offer', 'request'].some(side => {
      const item = String(params[side] ?? '')
      if (!item.startsWith('RESOURCE_')) return false
      let delta: number | undefined
      if (before.luxuryResources && after.luxuryResources && (item in before.luxuryResources || item in after.luxuryResources)) {
        delta = (after.luxuryResources[item] ?? 0) - (before.luxuryResources[item] ?? 0)
      } else if (before.strategicResources && after.strategicResources && (item in before.strategicResources || item in after.strategicResources)) {
        delta = (after.strategicResources[item]?.amount ?? 0) - (before.strategicResources[item]?.amount ?? 0)
      }
      return delta === (side === 'offer' ? -1 : 1) * Number(params[`${side}_amount`])
    })
    const evidence = { target_player: targetPlayer, gold_changed: goldChanged, income_changed: incomeChanged,
      exact_gold_transfer: exactGoldTransfer, resource_transfer: resourceTransfer,
      deal_cleared: dealCleared, deal_pending: dealPending, dialogue_phase: newDealPhase }
    if (rejecting && (refused || dealCleared)) {
      return {
        status: 'confirmed',
        summary: `已拒绝玩家 #${targetPlayer} 的交易报价`,
        evidence: { ...evidence, deal_outcome: 'declined' },
      }
    }
    if (refused) {
      return {
        status: 'unverified',
        summary: `玩家 #${targetPlayer} 拒绝交易报价，未成交`,
        evidence: { ...evidence, deal_outcome: 'refused' },
      }
    }
    if (!rejecting && (accepted || exactGoldTransfer || resourceTransfer ||
        actionCode === 'respond_to_deal' && dealCleared && (goldChanged || incomeChanged))) {
      return {
        status: 'confirmed',
        summary: `已确认与玩家 #${targetPlayer} 的交易成交`,
        evidence: { ...evidence, deal_outcome: 'accepted' },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待外交交易反馈...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交与玩家 #${targetPlayer} 的交易请求，尚未观测到成交或拒绝`,
      evidence: { ...evidence, deal_outcome: 'pending' },
    }
  }

  if (['appoint_governor', 'assign_governor', 'promote_governor'].includes(actionCode)) {
    const govType = String(params.item || '')
    const bPts = before.governors?.points_available ?? 0
    const aPts = after.governors?.points_available ?? 0
    const bGov = before.governors?.appointed.find((g) => g.governor_type === govType)
    const aGov = after.governors?.appointed.find((g) => g.governor_type === govType)
    const confirmed =
      (actionCode === 'appoint_governor' && Boolean(aGov) && (!bGov || aPts < bPts)) ||
      (actionCode === 'assign_governor' && Boolean(aGov && aGov.city_id === Number(params.city_id))) ||
      (actionCode === 'promote_governor' &&
        Boolean(aGov && aGov.owned_promotions.includes(String(params.promotion || '')))) ||
      aPts < bPts
    if (confirmed) {
      return {
        status: 'confirmed',
        summary: `已确认总督操作 ${actionCode}（${govType}）生效`,
        evidence: { governor: govType, before_points: bPts, after_points: aPts, after_gov: aGov || null },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待总督状态更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交总督操作 ${actionCode}（${govType}），未观测到头衔或总督状态变化，保留未核验`,
      evidence: { governor: govType, before_points: bPts, after_points: aPts },
    }
  }

  if (['recruit_great_person', 'reject_great_person', 'patronize_great_person'].includes(actionCode)) {
    const indId = Number(params.individual_id ?? -1)
    const bHas = before.greatPeople?.some((g) => g.individual_id === indId)
    const aEntry = after.greatPeople?.find((g) => g.individual_id === indId)
    const unitCountIncreased = Object.keys(after.units).length > Object.keys(before.units).length
    if ((bHas && !aEntry) || (aEntry && !aEntry.can_recruit) || unitCountIncreased) {
      return {
        status: 'confirmed',
        summary: `已确认伟人操作 ${actionCode}（ID=${indId}）生效`,
        evidence: { individual_id: indId, unit_count_increased: unitCountIncreased },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待伟人队列更新...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交伟人操作 ${actionCode}，未观测到伟人队列或单位数变化，保留未核验`,
      evidence: { individual_id: indId },
    }
  }

  if (actionCode === 'resolve_mandatory' || actionCode === 'found_religion' || actionCode === 'add_belief' || actionCode === 'congress_submit') {
    const changed = after.blocker !== 'UNKNOWN' && before.blocker !== after.blocker
    const closed = actionCode === 'congress_submit' && before.worldCongress?.voting_open && !after.worldCongress?.voting_open
    if (changed || closed) return { status: 'confirmed', summary: '原强制选择已解除', evidence: {before:before.blocker,after:after.blocker} }
    return { status: isFinalAttempt ? 'unverified' : 'pending', summary:'等待强制选择解除', evidence:{blocker:before.blocker} }
  }

  if (actionCode === 'choose_dedication') {
    const item = String(params.item ?? '')
    if (after.dedications?.active.includes(item) && !before.dedications?.active.includes(item)) {
      return { status: 'confirmed', summary: `已确认时代着力点 ${item} 生效`, evidence: { item } }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待时代着力点生效...', evidence: {} }
    return { status: 'unverified', summary: `尚未观测到时代着力点 ${item} 生效`, evidence: { item } }
  }

  if (actionCode === 'choose_pantheon') {
    const cleared = before.religion?.can_choose_pantheon && !after.religion?.can_choose_pantheon
    const blockerCleared = before.blocker === 'ENDTURN_BLOCKING_PANTHEON' && after.blocker !== 'ENDTURN_BLOCKING_PANTHEON'
    if (cleared || blockerCleared) {
      return {
        status: 'confirmed',
        summary: `已确认创立万神殿 ${String(params.item || '')}`,
        evidence: { item: params.item, after_blocker: after.blocker },
      }
    }
    if (!isFinalAttempt) return { status: 'pending', summary: '等待万神殿选择生效...', evidence: {} }
    return {
      status: 'unverified',
      summary: `已提交万神殿 ${String(params.item || '')}，未观测到宗教阻塞解除，保留未核验`,
      evidence: { item: params.item, after_blocker: after.blocker },
    }
  }

  if (actionCode.endsWith('_attack')) {
    const attacker = String(params.unit_id)
    const oldUnit = before.units[attacker],
      newUnit = after.units[attacker]
    const target = before.visibleHostiles.find((h) => h.x === params.x && h.y === params.y && h.id != null)
    const observed =
      target && after.visibleHostiles.find((h) => h.id === target.id && h.owner === target.owner)
    const targetDamaged = !!observed && (observed.damage ?? 0) > (target?.damage ?? 0)
    const wallDamaged = !!observed && (observed.wall_damage ?? 0) > (target?.wall_damage ?? 0)
    const movedToTarget =
      newUnit &&
      newUnit.x === params.x &&
      newUnit.y === params.y &&
      (oldUnit?.x !== newUnit.x || oldUnit?.y !== newUnit.y)
    const attackerDamagedOrMoved = Boolean(
      oldUnit && (!newUnit || newUnit.damage > oldUnit.damage || movedToTarget),
    )
    const unitSpentMoves = Boolean(oldUnit && newUnit && newUnit.moves < oldUnit.moves)
    const cityAttackConsumed =
      actionCode === 'city_ranged_attack' &&
      params.city_id != null &&
      before.attackOptions.some(
        (o) => o.action === 'city_ranged_attack' && o.parameters.city_id === params.city_id,
      ) &&
      !after.attackOptions.some(
        (o) => o.action === 'city_ranged_attack' && o.parameters.city_id === params.city_id,
      )
    const targetEliminated = Boolean(target && !observed && (unitSpentMoves || cityAttackConsumed))
    const resolved =
      before.turn === after.turn &&
      after.combatObserved &&
      (targetDamaged || wallDamaged || attackerDamagedOrMoved || targetEliminated)
    return {
      status: resolved ? 'confirmed' : isFinalAttempt ? 'unverified' : 'pending',
      summary: resolved
        ? '已观察到交战后的伤害、消灭或占位变化，后续得失待复盘'
        : isFinalAttempt
          ? '已提交，尚无充分战果证据，不能凭活动状态推断成功'
          : '等待交战结算',
      evidence: {
        attacker,
        oldUnit,
        newUnit,
        target,
        observed,
        targetDamaged,
        wallDamaged,
        targetEliminated,
        unitSpentMoves,
        cityAttackConsumed,
      },
    }
  }

  if (actionCode === 'promote_unit' || actionCode === 'upgrade_unit') {
    const unitId = String(params.unit_id)
    const oldUnit = before.units[unitId]
    const newUnit = after.units[unitId]
    const fromLevel = before.unitExperience?.[unitId]?.level
    const toLevel = after.unitExperience?.[unitId]?.level
    const upgradeInfo = before.unitUpgrades?.find((unit) => String(unit.unit_id) === unitId)
    const upgradeType = upgradeInfo?.to_type
    const goldSpent =
      upgradeInfo == null || upgradeInfo.gold_cost <= 0
        ? true
        : before.economy != null &&
          after.economy != null &&
          before.economy.gold - after.economy.gold >= upgradeInfo.gold_cost - 1
    const replacement =
      upgradeType && oldUnit && !newUnit
        ? Object.values(after.units).find(
            (unit) =>
              unit.x === oldUnit.x &&
              unit.y === oldUnit.y &&
              !before.units[String(unit.id)] &&
              (unit.type === upgradeType || (unit.type !== oldUnit.type && goldSpent)),
          )
        : undefined
    const upgradedInPlace = Boolean(
      oldUnit &&
        upgradeType &&
        newUnit &&
        (newUnit.type === upgradeType || (newUnit.type !== oldUnit.type && goldSpent)),
    )
    const confirmed =
      actionCode === 'promote_unit'
        ? Boolean(oldUnit && newUnit && fromLevel != null && toLevel != null && toLevel > fromLevel)
        : Boolean(upgradedInPlace || replacement)
    return {
      status: confirmed ? 'confirmed' : isFinalAttempt ? 'unverified' : 'pending',
      summary: confirmed
        ? actionCode === 'promote_unit'
          ? '已观测到单位经验等级提升'
          : '已观测到单位换代'
        : '等待单位等级或兵种的实机回执',
      evidence: { unit_id: unitId, fromLevel, toLevel, upgradeType, replacement, goldSpent },
    }
  }

  if (actionCode === 'trade_route') {
    const increased = before.trade && after.trade && after.trade.used > before.trade.used
    const available = before.trade?.targets.some(t => t.x === params.x && t.y === params.y &&
      t.legal !== false && (t.unit_id == null || t.unit_id === params.unit_id))
    const evidence = { used_before: before.trade?.used, used_after: after.trade?.used, target_available: available }
    if (increased && available) return { status: 'confirmed', summary: '已核实新增商路和可用目标', evidence }
    return { status: isFinalAttempt ? 'unverified' : 'pending', summary: '等待商路占用增加', evidence }
  }

  // Conservative fallback for other actions
  const uid = params.unit_id != null ? String(params.unit_id) : null
  if (uid) {
    const bUnit = before.units[uid]
    const aUnit = after.units[uid]
    const changed =
      !aUnit ||
      !bUnit ||
      aUnit.type !== bUnit.type ||
      aUnit.moves !== bUnit.moves ||
      aUnit.x !== bUnit.x ||
      aUnit.y !== bUnit.y ||
      aUnit.damage !== bUnit.damage ||
      aUnit.activity !== bUnit.activity
    if (changed) {
      return {
        status: 'confirmed',
        summary: `已观测到单位 ${uid} 在 ${actionCode} 后的状态变化`,
        evidence: { unit_id: uid, before: bUnit || null, after: aUnit || null },
      }
    }
  }

  if (!isFinalAttempt) {
    return { status: 'pending', summary: `等待 ${actionCode} 结算反馈...`, evidence: {} }
  }
  return {
    status: 'unverified',
    summary: `已提交 ${actionCode}，未观测到足够的变化证据，保留未核验`,
    evidence: { action_code: actionCode, parameters: params },
  }
}

export async function executeVerifiedAction(
  req: ExecuteActionRequest,
  options: ExecutorOptions = {}
): Promise<ExecuteActionOutcome> {
  const bridge = options.bridge || DEFAULT_BRIDGE
  const persistence = options.persistence || PG_PERSISTENCE
  const pollDelayMs = options.pollDelayMs ?? 450
  const endTurnPollDelayMs = options.pollDelayMs ?? 750
  const verifyAttempts = Math.max(1, options.verifyAttempts ?? 4)
  const endTurnVerifyAttempts = Math.max(1, options.endTurnVerifyAttempts ?? 45)

  const stepId = req.stepId || `step-${randomUUID()}`
  const cleanParams = sanitizeActionParameters(req.actionCode, req.parameters || {})

  return withHostLock(req.host || CONFIG.defaultGameHost, async () => {
    // 1. Reuse stable request_id if step already exists in execution log
    const existing = await persistence.findExecutionByStepId(stepId)
    const requestId = existing?.request_id || req.requestId || `xw-${stepId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)}`

    // Hard authorization boundary: advise_only mode never writes to the game
    if (req.actionMode === 'advise_only') {
      const summary = '当前为仅提示不操作模式，统一执行器已拒绝向游戏端写入任何动作'
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'blocked',
        submitStatus: 'blocked',
        submitDetail: summary,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { reason: 'advise_only_guard' },
        playerOverrideDetected: false,
        beforeObservationId: null,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'blocked',
        submitStatus: 'blocked',
        submitDetail: summary,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { reason: 'advise_only_guard' },
        playerOverrideDetected: false,
        shouldHaltRemaining: true,
      }
    }

    // 2. Capture trusted before-observation and validate plan binding
    const reusableBefore =
      req.initialBeforeWorld &&
      req.initialBeforeWorld.quality === 'trusted' &&
      req.initialBeforeWorld.session === req.expectedSession &&
      req.initialBeforeWorld.turn === req.expectedTurn
        ? req.initialBeforeWorld
        : undefined

    let beforeWorld: WorldState
    let terminalObservation: ExecuteActionOutcome['terminalObservation']
    if (reusableBefore) {
      beforeWorld = reusableBefore
    } else {
      const beforeObs: ObservationBuildResult = await captureTrustedWorldState({
        fetcher: bridge.fetchSnapshot,
        maxAttempts: 2,
        retryDelayMs: Math.min(pollDelayMs, 250),
        snapshotRecoveryWaitMs: options.snapshotRecoveryWaitMs,
      })

      if (!beforeObs.ok) {
        const summary = `执行前观测不可信，已暂停提交：${beforeObs.detail}`
        await persistence.upsertExecution({
          stepId,
          planId: req.planId ?? null,
          matchId: req.matchId,
          turnNumber: req.expectedTurn,
          stepIndex: req.stepIndex ?? 0,
          requestId,
          actionCode: req.actionCode,
          parameters: cleanParams,
          expectedSession: req.expectedSession,
          expectedTurn: req.expectedTurn,
          status: 'unresolved',
          submitStatus: 'not_submitted',
          submitDetail: beforeObs.detail,
          verificationStatus: 'unresolved',
          verificationSummary: summary,
          evidence: { observation_code: beforeObs.code, detail: beforeObs.detail },
          playerOverrideDetected: false,
          beforeObservationId: null,
          afterObservationId: null,
        })
        return {
          stepId,
          requestId,
          actionCode: req.actionCode,
          status: 'unresolved',
          submitStatus: 'not_submitted',
          submitDetail: beforeObs.detail,
          verificationStatus: 'unresolved',
          verificationSummary: summary,
          evidence: { observation_code: beforeObs.code, detail: beforeObs.detail },
          playerOverrideDetected: false,
          shouldHaltRemaining: true,
        }
      }

      beforeWorld = beforeObs.world
      if (beforeWorld.finished && beforeWorld.session === req.expectedSession && beforeWorld.turn >= req.expectedTurn) {
        terminalObservation = beforeObs
      }
      await persistence.saveObservation(beforeWorld, req.matchId)
    }

    // Strict session & turn binding check: never rebind an old plan onto a different session or turn
    const stale = beforeWorld.session !== req.expectedSession || beforeWorld.turn !== req.expectedTurn
    if (stale || beforeWorld.finished) {
      const summary = stale
        ? `原计划绑定 Session ${req.expectedSession} / T${req.expectedTurn}，但现场为 Session ${beforeWorld.session} / T${beforeWorld.turn}，已拒绝换绑执行`
        : `T${beforeWorld.turn} 已终局，已停止提交剩余动作`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'blocked',
        submitStatus: 'blocked',
        submitDetail: summary,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: {
          expected_session: req.expectedSession,
          actual_session: beforeWorld.session,
          expected_turn: req.expectedTurn,
          actual_turn: beforeWorld.turn,
        },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'blocked',
        submitStatus: 'blocked',
        submitDetail: summary,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: {
          expected_session: req.expectedSession,
          actual_session: beforeWorld.session,
          expected_turn: req.expectedTurn,
          actual_turn: beforeWorld.turn,
        },
        playerOverrideDetected: false,
        beforeWorld,
        terminalObservation,
        shouldHaltRemaining: true,
      }
    }

    // 3. Detect player override before submitting
    const preOverride = req.beforeGuard && !req.beforeGuard(beforeWorld)
      ? { overridden: true, summary: '观测后局面已变化或控制器已停止，取消操作', evidence: { stage: 'controller_guard' } }
      : detectPreSubmitPlayerOverride(req.actionCode, cleanParams, beforeWorld, req.plannedBaseline)
    if (preOverride.overridden) {
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'overridden_by_player',
        submitStatus: 'skipped_player_override',
        submitDetail: preOverride.summary,
        verificationStatus: 'overridden_by_player',
        verificationSummary: preOverride.summary,
        evidence: preOverride.evidence,
        playerOverrideDetected: true,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: beforeWorld.observationId,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'overridden_by_player',
        submitStatus: 'skipped_player_override',
        submitDetail: preOverride.summary,
        verificationStatus: 'overridden_by_player',
        verificationSummary: preOverride.summary,
        evidence: preOverride.evidence,
        playerOverrideDetected: true,
        beforeWorld,
        afterWorld: beforeWorld,
        shouldHaltRemaining: true,
      }
    }

    // 4. Precheck with check_only: true on the exact planned session & turn
    let precheckRes: { status?: string; detail?: string | null; [key: string]: unknown }
    try {
      precheckRes = await bridge.executeAction({
        session: req.expectedSession,
        turn: req.expectedTurn,
        action: req.actionCode,
        parameters: cleanParams,
        request_id: requestId,
        check_only: true,
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const summary = `预检调用异常，未向游戏提交：${detail}`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'unresolved',
        submitStatus: 'precheck_error',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'precheck', error: detail },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'unresolved',
        submitStatus: 'precheck_error',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'precheck', error: detail },
        playerOverrideDetected: false,
        beforeWorld,
        shouldHaltRemaining: true,
      }
    }

    const preStatus = String(precheckRes?.status || '').toLowerCase()
    if (['blocked', 'rejected', 'error', 'failed'].includes(preStatus)) {
      const detail = String(precheckRes?.detail || `预检被拒绝 (${preStatus})`)
      const summary = `游戏预检拒绝该动作：${detail}`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'blocked',
        submitStatus: preStatus,
        submitDetail: detail,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { stage: 'precheck', receipt: precheckRes },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'blocked',
        submitStatus: preStatus,
        submitDetail: detail,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { stage: 'precheck', receipt: precheckRes },
        playerOverrideDetected: false,
        beforeWorld,
        rawReceipt: precheckRes,
        shouldHaltRemaining: true,
      }
    }

    if (preStatus !== 'ready' && preStatus !== 'ok') {
      const detail = String(precheckRes?.detail || `预检返回未知状态 (${preStatus || 'empty'})`)
      const summary = `预检返回异常状态，已暂停提交：${detail}`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'unresolved',
        submitStatus: preStatus || 'unknown',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'precheck', receipt: precheckRes },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'unresolved',
        submitStatus: preStatus || 'unknown',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'precheck', receipt: precheckRes },
        playerOverrideDetected: false,
        beforeWorld,
        rawReceipt: precheckRes,
        shouldHaltRemaining: true,
      }
    }

    // 5. Persist 'submitting' BEFORE calling write tool so crash recovery knows the write was attempted
    await persistence.upsertExecution({
      stepId,
      planId: req.planId ?? null,
      matchId: req.matchId,
      turnNumber: req.expectedTurn,
      stepIndex: req.stepIndex ?? 0,
      requestId,
      actionCode: req.actionCode,
      parameters: cleanParams,
      expectedSession: req.expectedSession,
      expectedTurn: req.expectedTurn,
      status: 'submitting',
      submitStatus: 'submitting',
      submitDetail: '',
      verificationStatus: 'pending',
      verificationSummary: '正在向游戏端提交动作...',
      evidence: {},
      playerOverrideDetected: false,
      beforeObservationId: beforeWorld.observationId,
      afterObservationId: null,
    })

    // 6. Submit the action with stable request_id
    let submitRes: { status?: string; detail?: string | null; [key: string]: unknown }
    try {
      submitRes = await bridge.executeAction({
        session: req.expectedSession,
        turn: req.expectedTurn,
        action: req.actionCode,
        parameters: cleanParams,
        request_id: requestId,
        check_only: false,
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const summary = `动作提交期间通信中断或异常，结果未知，请核对现场后再决定（禁止换 ID 重发）：${detail}`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'unresolved',
        submitStatus: 'unknown',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'submit', error: detail },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'unresolved',
        submitStatus: 'unknown',
        submitDetail: detail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'submit', error: detail },
        playerOverrideDetected: false,
        beforeWorld,
        shouldHaltRemaining: true,
      }
    }

    const submitStatus = String(submitRes?.status || '').toLowerCase()
    const submitDetail = String(submitRes?.detail || '')

    if (['blocked', 'rejected', 'error', 'failed'].includes(submitStatus)) {
      const summary = `动作被游戏拒绝：${submitDetail || submitStatus}`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'blocked',
        submitStatus,
        submitDetail,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { stage: 'submit', receipt: submitRes },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'blocked',
        submitStatus,
        submitDetail,
        verificationStatus: 'blocked',
        verificationSummary: summary,
        evidence: { stage: 'submit', receipt: submitRes },
        playerOverrideDetected: false,
        beforeWorld,
        rawReceipt: submitRes,
        shouldHaltRemaining: true,
      }
    }

    if (submitStatus !== 'submitted') {
      const summary = `动作回执为 ${submitStatus || 'empty'}（${submitDetail || '无详情'}），证据不足已标为结果未知并暂停`
      await persistence.upsertExecution({
        stepId,
        planId: req.planId ?? null,
        matchId: req.matchId,
        turnNumber: req.expectedTurn,
        stepIndex: req.stepIndex ?? 0,
        requestId,
        actionCode: req.actionCode,
        parameters: cleanParams,
        expectedSession: req.expectedSession,
        expectedTurn: req.expectedTurn,
        status: 'unresolved',
        submitStatus: submitStatus || 'unknown',
        submitDetail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'submit', receipt: submitRes },
        playerOverrideDetected: false,
        beforeObservationId: beforeWorld.observationId,
        afterObservationId: null,
      })
      return {
        stepId,
        requestId,
        actionCode: req.actionCode,
        status: 'unresolved',
        submitStatus: submitStatus || 'unknown',
        submitDetail,
        verificationStatus: 'unresolved',
        verificationSummary: summary,
        evidence: { stage: 'submit', receipt: submitRes },
        playerOverrideDetected: false,
        beforeWorld,
        rawReceipt: submitRes,
        shouldHaltRemaining: true,
      }
    }

    // 7. Bounded readback verification against fresh WorldState observations
    const maxPolls = req.actionCode === 'end_turn' ? endTurnVerifyAttempts : verifyAttempts
    const stepPollDelayMs = req.actionCode === 'end_turn' ? endTurnPollDelayMs : pollDelayMs
    let lastRead: ExecuteActionOutcome['advancedObservation']
    let lastObsFailure: string | null = null
    const dismissedPopups = new Set<string>()
    let lastDismissedPopupAttempt = -1
    let finalVerdict: EvidenceVerdict = {
      status: 'unverified',
      summary: '已提交动作，尚未读回可信确认证据',
      evidence: {},
    }

    for (let attempt = 0; attempt < maxPolls; attempt++) {
      if (attempt > 0 && stepPollDelayMs > 0) {
        await sleep(stepPollDelayMs)
      }
      const afterObs = await captureTrustedWorldState({
        fetcher: bridge.fetchSnapshot,
        maxAttempts: 1,
        retryDelayMs: stepPollDelayMs,
        snapshotRecoveryWaitMs: req.actionCode === 'end_turn' ? 0 : options.snapshotRecoveryWaitMs,
      })
      if (!afterObs.ok) {
        lastObsFailure = afterObs.detail
        // For end_turn, transient transition errors during turn rollover are normal; keep polling
        if (attempt < maxPolls - 1 && (req.actionCode === 'end_turn' || afterObs.code !== 'needs_snapshot')) continue
        finalVerdict =
          req.actionCode === 'end_turn' && afterObs.transition
            ? {
                status: 'waiting',
                summary: `已提交结束回合，游戏正在切换回合或同步中（${afterObs.detail}），保持等待状态`,
                evidence: { transition: true, detail: afterObs.detail },
              }
            : {
                status: 'unresolved',
                summary: `动作已提交，但核验读回失败（${afterObs.detail}），结果未知需人工核对`,
                evidence: { observation_code: afterObs.code, detail: afterObs.detail },
              }
        break
      }

      lastRead = afterObs
      lastObsFailure = null
      const stillBound = sameGame(beforeWorld, afterObs.world) && afterObs.world.turn >= beforeWorld.turn
      if (afterObs.world.finished || !stillBound) {
        if (stillBound && afterObs.world.finished) terminalObservation = afterObs
        // Completion of the game alone is not proof that a particular action succeeded.
        finalVerdict = evaluateActionEvidence(req.actionCode, cleanParams, beforeWorld, afterObs.world, true)
        break
      }
      if (
        req.actionCode === 'end_turn' &&
        attempt % 4 === 1 &&
        afterObs.world.session === req.expectedSession &&
        afterObs.world.turn === req.expectedTurn &&
        !afterObs.world.active &&
        !afterObs.world.dialogue
      ) {
        // Informational popups can open during the AI turn, after the initial end_turn preflight.
        // The bridge validates the original submission and only closes allowlisted popups.
        const settlement = await bridge.executeAction({
          session: req.expectedSession,
          turn: req.expectedTurn,
          action: 'end_turn',
          parameters: cleanParams,
          request_id: requestId,
          check_only: false,
          settle_only: true,
        }).catch(() => undefined)
        if (Array.isArray(settlement?.dismissed_popups)) {
          let closedAny = false
          for (const popup of settlement.dismissed_popups) {
            if (typeof popup === 'string') {
              dismissedPopups.add(popup)
              closedAny = true
            }
          }
          if (closedAny) {
            lastDismissedPopupAttempt = attempt
          }
        }
      }
      const noEndTurnBlocker =
        afterObs.world.blocker === '' ||
        afterObs.world.blocker === 'NO_ENDTURN_BLOCKING' ||
        afterObs.world.blocker === 'NONE'
      const earlyBlockerFinal =
        req.actionCode === 'end_turn' &&
        attempt >= 2 &&
        afterObs.world.turn === beforeWorld.turn &&
        afterObs.world.active &&
        (!afterObs.world.canEnd || !noEndTurnBlocker)
      const earlyDismissedPopupFinal =
        req.actionCode === 'end_turn' &&
        lastDismissedPopupAttempt >= 0 &&
        attempt >= lastDismissedPopupAttempt + 2 &&
        afterObs.world.session === beforeWorld.session &&
        afterObs.world.turn === beforeWorld.turn &&
        afterObs.world.active &&
        !afterObs.world.dialogue &&
        afterObs.world.canEnd &&
        noEndTurnBlocker
      const isFinal = attempt === maxPolls - 1 || earlyBlockerFinal || earlyDismissedPopupFinal
      const verdict = evaluateActionEvidence(req.actionCode, cleanParams, beforeWorld, afterObs.world, isFinal)
      if (verdict.status !== 'pending') {
        finalVerdict = verdict
        break
      }
    }

    const lastAfterWorld = lastRead?.world
    if (lastAfterWorld) {
      await persistence.saveObservation(lastAfterWorld, req.matchId)
    }

    const finalStepStatus: StepExecutionStatus =
      finalVerdict.status === 'pending' ? 'unverified' : finalVerdict.status
    const shouldHaltRemaining =
      Boolean(terminalObservation) ||
      finalStepStatus === 'blocked' ||
      finalStepStatus === 'unresolved' ||
      finalStepStatus === 'overridden_by_player' ||
      finalStepStatus === 'waiting' ||
      finalStepStatus === 'failed'
    const evidence = {
      ...finalVerdict.evidence,
      ...(dismissedPopups.size > 0 ? { dismissed_info_popups: [...dismissedPopups] } : {}),
    }

    await persistence.upsertExecution({
      stepId,
      planId: req.planId ?? null,
      matchId: req.matchId,
      turnNumber: req.expectedTurn,
      stepIndex: req.stepIndex ?? 0,
      requestId,
      actionCode: req.actionCode,
      parameters: cleanParams,
      expectedSession: req.expectedSession,
      expectedTurn: req.expectedTurn,
      status: finalStepStatus,
      submitStatus,
      submitDetail,
      verificationStatus: finalVerdict.status,
      verificationSummary: finalVerdict.summary,
      evidence: {
        ...evidence,
        ...(lastObsFailure ? { last_observation_error: lastObsFailure } : {}),
        receipt: submitRes,
      },
      playerOverrideDetected: Boolean(finalVerdict.playerOverrideDetected),
      beforeObservationId: beforeWorld.observationId,
      afterObservationId: lastAfterWorld?.observationId ?? null,
    })

    return {
      stepId,
      requestId,
      actionCode: req.actionCode,
      status: finalStepStatus,
      submitStatus,
      submitDetail,
      verificationStatus: finalVerdict.status,
      verificationSummary: finalVerdict.summary,
      evidence,
      playerOverrideDetected: Boolean(finalVerdict.playerOverrideDetected),
      beforeWorld,
      afterWorld: lastAfterWorld,
      rawReceipt: submitRes,
      shouldHaltRemaining,
      turnAdvancedTo: finalVerdict.turnAdvancedTo,
      advancedObservation: req.actionCode === 'end_turn' && finalStepStatus === 'confirmed' &&
        lastRead && lastRead.world.turn > beforeWorld.turn ? lastRead : undefined,
      matchFinished: finalVerdict.matchFinished,
      terminalObservation,
    }
  })
}
