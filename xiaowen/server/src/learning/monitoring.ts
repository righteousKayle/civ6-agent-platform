import type { WorldState } from '../domain/world.js'
import type { Frame, Step } from './policy.js'

export const MONITOR_DOMAINS = ['cities', 'victory', 'military', 'economy', 'technology', 'diplomacy'] as const
export type MonitorDomain = (typeof MONITOR_DOMAINS)[number]

export interface Commitment {
  action_code: string
  parameters: Record<string, string | number>
  due_turn: number
}

export type PlanUpdateTargetKind = 'commitment' | 'milestone' | 'reservation'
export type PlanUpdateOp =
  | 'keep'
  | 'pause'
  | 'resume'
  | 'complete'
  | 'abandon'
  | 'add_reservation'
  | 'release_reservation'

export type ReservationResource = 'gold' | 'faith' | 'iron' | 'horses' | 'builder_charge'

export interface PlanUpdate {
  target_kind: PlanUpdateTargetKind
  target_id: string
  op: PlanUpdateOp
  reason?: string
  resume_condition?: string
  resource?: ReservationResource
  amount?: number
  until_turn?: number
}

export interface ReconciledCommitment extends Commitment {
  id: string
  created_turn: number
  turns_remaining: number
  status: 'pending' | 'paused'
  pause_reason?: string
  resume_condition?: string
  stale_reason?: string
}

export interface OverdueCommitmentSummary extends Commitment {
  id: string
  created_turn: number
  turns_overdue: number
  stale_reason?: string
}

export interface CommitmentReconciliation {
  active: ReconciledCommitment[]
  recently_overdue: OverdueCommitmentSummary[]
  recently_fulfilled_count: number
}

const VALID_TARGET_KINDS = new Set<PlanUpdateTargetKind>(['commitment', 'milestone', 'reservation'])
const VALID_OPS = new Set<PlanUpdateOp>([
  'keep',
  'pause',
  'resume',
  'complete',
  'abandon',
  'add_reservation',
  'release_reservation',
])
const VALID_RESOURCES = new Set<ReservationResource>(['gold', 'faith', 'iron', 'horses', 'builder_charge'])

const actionRequirements: Record<string, string[]> = {
  found_city: ['unit_id'],
  set_production: ['city_id', 'item'],
  purchase_item: ['city_id', 'item'],
  research: ['item'],
  civic: ['item'],
  build_improvement: ['unit_id', 'item'],
  rush_wonder: ['unit_id'],
  trade_route: ['unit_id', 'x', 'y'],
  upgrade_unit: ['unit_id'],
  send_envoy: ['target_player'],
  change_government: ['item'],
  appoint_governor: ['item'],
}

export function commitmentId(c: Pick<Commitment, 'action_code' | 'parameters'>): string {
  const keys = Object.keys(c.parameters || {}).sort()
  const parts = keys.map((k) => `${k}=${String(c.parameters[k])}`).join('&')
  return `c:${c.action_code}:${parts}`
}

export function parseCommitments(raw: unknown, turn: number): Commitment[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 4).flatMap((item) => {
    const p = item?.parameters
    const code = item?.action_code
    const due = item?.due_turn
    const required = typeof code === 'string' ? actionRequirements[code] : undefined
    if (!required || !Number.isInteger(due) || due <= turn || due > turn + 10 || !p || typeof p !== 'object') return []
    if (required.some((key) => typeof p[key] !== 'string' && typeof p[key] !== 'number')) return []
    return [{ action_code: code, due_turn: due, parameters: Object.fromEntries(required.map((key) => [key, p[key]])) }]
  })
}

export function parsePlanUpdates(raw: unknown, turn: number): PlanUpdate[] {
  if (!Array.isArray(raw)) return []
  const out: PlanUpdate[] = []
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const targetKind = String(obj.target_kind || '').trim() as PlanUpdateTargetKind
    const targetId = String(obj.target_id || '').trim().slice(0, 120)
    const op = String(obj.op || '').trim() as PlanUpdateOp
    if (!VALID_TARGET_KINDS.has(targetKind) || !targetId || !VALID_OPS.has(op)) continue
    const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 160) : undefined
    const resumeCondition =
      typeof obj.resume_condition === 'string' && obj.resume_condition.trim()
        ? obj.resume_condition.trim().slice(0, 160)
        : undefined
    const update: PlanUpdate = {
      target_kind: targetKind,
      target_id: targetId,
      op,
      ...(reason ? { reason } : {}),
      ...(resumeCondition ? { resume_condition: resumeCondition } : {}),
    }
    if (op === 'add_reservation' && targetKind === 'reservation') {
      const resource = String(obj.resource || '').trim() as ReservationResource
      const amount = Number(obj.amount)
      const untilTurn = Number(obj.until_turn)
      if (
        !VALID_RESOURCES.has(resource) ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        !Number.isInteger(untilTurn) ||
        untilTurn <= turn ||
        untilTurn > turn + 30
      ) {
        continue
      }
      update.resource = resource
      update.amount = Math.round(amount)
      update.until_turn = untilTurn
    }
    out.push(update)
  }
  return out
}

export function parseMonitored(raw: unknown): MonitorDomain[] {
  if (!Array.isArray(raw)) return []
  return MONITOR_DOMAINS.filter((domain) => raw.includes(domain))
}

function matches(step: Step, commitment: Commitment): boolean {
  return (
    step.status === 'confirmed' &&
    step.action_code === commitment.action_code &&
    Object.entries(commitment.parameters).every(([k, v]) => String(step.parameters[k]) === String(v))
  )
}

function sameBranch(a: WorldState, b: WorldState): boolean {
  return a.session === b.session && a.player === b.player && a.host === b.host && a.ruleset === b.ruleset
}

function detectStaleCommitmentReason(world: WorldState, c: Commitment): string | undefined {
  const p = c.parameters || {}
  if (p.unit_id !== undefined && !world.units[String(p.unit_id)]) {
    return `单位 #${p.unit_id} 已不存在，请放弃或替换承诺`
  }
  if (p.city_id !== undefined && !world.cities[String(p.city_id)]) {
    return `城市 #${p.city_id} 已不在己方控制下，请放弃或调整承诺`
  }
  if ((c.action_code === 'set_production' || c.action_code === 'purchase_item') && typeof p.item === 'string') {
    const item = p.item
    const cityKey = String(p.city_id)
    if (world.builtWonders?.some((w) => w.wonder === item)) {
      return `奇观 ${item} 已被建成，请放弃此承诺`
    }
    if (world.cityDistricts?.[cityKey]?.includes(item)) {
      return `城市 #${cityKey} 已建成 ${item}，无需重复生产`
    }
    if (world.cityBuildings?.[cityKey]?.includes(item)) {
      return `城市 #${cityKey} 已拥有建筑 ${item}`
    }
  }
  if (c.action_code === 'research' && typeof p.item === 'string' && world.research === p.item) {
    return `当前已在研究 ${p.item}`
  }
  if (c.action_code === 'civic' && typeof p.item === 'string' && world.civic === p.item) {
    return `当前已在推进市政 ${p.item}`
  }
  return undefined
}

/**
 * Deterministic cross-turn commitment reconciler.
 * Strictly isolated to the current (session, player, host, ruleset) branch and turns <= world.turn.
 * Produces active/paused commitments and recently overdue items to feed back into turnAdvisor.
 */
export function reconcileCommitments(world: WorldState, history: Frame[]): CommitmentReconciliation {
  const branchRows = history.filter(
    (f) => sameBranch(f.world, world) && f.world.turn <= world.turn && f.world.turn >= world.turn - 20,
  )

  const opportunities: Array<{
    index: number
    frame: Frame
    id: string
    commitment: Commitment
  }> = []
  const lastById = new Map<string, Commitment>()

  for (let idx = 0; idx < branchRows.length; idx++) {
    const frame = branchRows[idx]
    if (!frame.id) continue
    // Commitments created on the current turn belong to an earlier phase of this turn or a rethink;
    // still include them if from earlier frames so same-turn multi-phase sees them.
    for (const commitment of frame.commitments ?? []) {
      const id = commitmentId(commitment)
      const prior = lastById.get(id)
      if (!prior || prior.due_turn < frame.world.turn) {
        opportunities.push({ index: idx, frame, id, commitment })
        lastById.set(id, commitment)
      }
    }
  }

  const active: ReconciledCommitment[] = []
  const recentlyOverdue: OverdueCommitmentSummary[] = []
  let recentlyFulfilledCount = 0

  for (const opp of opportunities) {
    const after = branchRows.slice(opp.index)
    const fulfilled = after.some(
      (r) => r.world.turn <= opp.commitment.due_turn && r.submitted.some((s) => matches(s, opp.commitment)),
    )
    if (fulfilled) {
      if (world.turn - opp.frame.world.turn <= 5) recentlyFulfilledCount++
      continue
    }

    let status: 'pending' | 'paused' | 'cancelled' = 'pending'
    let pauseReason: string | undefined
    let resumeCondition: string | undefined
    for (const r of after) {
      for (const u of r.planUpdates ?? []) {
        if (u.target_kind !== 'commitment' || u.target_id !== opp.id) continue
        if (u.op === 'abandon') {
          status = 'cancelled'
        } else if (u.op === 'pause') {
          status = 'paused'
          pauseReason = u.reason
          resumeCondition = u.resume_condition
        } else if (u.op === 'resume' && status === 'paused') {
          status = 'pending'
          pauseReason = undefined
          resumeCondition = undefined
        }
      }
    }
    if (status === 'cancelled') continue

    const staleReason = detectStaleCommitmentReason(world, opp.commitment)
    if (world.turn > opp.commitment.due_turn) {
      const turnsOverdue = world.turn - opp.commitment.due_turn
      if (turnsOverdue <= 3) {
        recentlyOverdue.push({
          ...opp.commitment,
          id: opp.id,
          created_turn: opp.frame.world.turn,
          turns_overdue: turnsOverdue,
          ...(staleReason ? { stale_reason: staleReason } : {}),
        })
      }
      continue
    }

    active.push({
      ...opp.commitment,
      id: opp.id,
      created_turn: opp.frame.world.turn,
      turns_remaining: opp.commitment.due_turn - world.turn,
      status,
      ...(pauseReason ? { pause_reason: pauseReason } : {}),
      ...(resumeCondition ? { resume_condition: resumeCondition } : {}),
      ...(staleReason ? { stale_reason: staleReason } : {}),
    })
  }

  active.sort((a, b) => a.due_turn - b.due_turn || a.created_turn - b.created_turn)
  recentlyOverdue.sort((a, b) => a.turns_overdue - b.turns_overdue)

  return {
    active: active.slice(0, 6),
    recently_overdue: recentlyOverdue.slice(0, 3),
    recently_fulfilled_count: recentlyFulfilledCount,
  }
}

export interface ProductionChurnEvent {
  turn: number
  city_id: number
  from_item: string
  to_item: string
  detail: string
}

/**
 * Detects non-crisis, non-completion, non-override production switches within 3 turns
 * where a city switches away from an unfinished item or bounces back and forth.
 */
export function detectProductionChurn(rows: Frame[]): { count: number; events: ProductionChurnEvent[] } {
  const events: ProductionChurnEvent[] = []
  // Track last intentional production start per (session, city_id)
  const lastProd = new Map<string, { turn: number; item: string; turnsLeft: number }>()

  for (const frame of rows) {
    if (!frame.id) continue
    const w = frame.world
    const hasThreat = w.visibleHostiles.some((h) => (h.distance_to_own_city ?? 99) <= 3)
    if (frame.overriddenCount && frame.overriddenCount > 0) continue

    for (const step of frame.submitted) {
      if (step.status !== 'confirmed' || step.action_code !== 'set_production') continue
      const cid = Number(step.parameters.city_id)
      const item = typeof step.parameters.item === 'string' ? step.parameters.item : ''
      if (!Number.isFinite(cid) || !item) continue
      const city = w.cities[String(cid)]
      const key = `${w.session}:${cid}`
      const prev = lastProd.get(key)
      const currentItem = city?.productionType && city.productionType !== '-' ? city.productionType : ''
      const currentTurnsLeft = city?.turnsLeft ?? -1

      // Switching away from an unfinished item within 3 turns without nearby hostiles
      if (
        prev &&
        prev.item !== item &&
        w.turn - prev.turn <= 3 &&
        currentItem === prev.item &&
        currentTurnsLeft > 1 &&
        !hasThreat
      ) {
        events.push({
          turn: w.turn,
          city_id: cid,
          from_item: prev.item,
          to_item: item,
          detail: `T${prev.turn} 排 ${prev.item} 尚未完工（余 ${currentTurnsLeft}T），T${w.turn} 无近城威胁下切换为 ${item}`,
        })
      }
      lastProd.set(key, { turn: w.turn, item, turnsLeft: currentTurnsLeft })
    }
  }

  return { count: events.length, events: events.slice(-20) }
}

/** Actual confirmed actions are compared to commitments made before their deadline. */
export function monitoringReport(rows: Frame[]) {
  const observed = new Map<
    string,
    { turn: number; session: string; available: Set<MonitorDomain>; reported: Set<MonitorDomain> }
  >()
  const opportunities: Array<{ index: number; frame: Frame; id: string; commitment: Commitment }> = []
  const lastOpportunity = new Map<string, Commitment>()

  for (let i = 0; i < rows.length; i++) {
    const frame = rows[i]
    if (!frame.id) continue
    const w = frame.world
    const key = JSON.stringify([w.session, w.turn])
    const available: MonitorDomain[] = []
    if (Object.values(w.cities).some((c) => c.housing != null && c.amenities_needed != null)) available.push('cities')
    if (w.victoryProgress && Object.values(w.victoryProgress).some((p) => Object.keys(p).length))
      available.push('victory')
    if (w.combatObserved) available.push('military')
    if (w.economy) available.push('economy')
    if (w.availableResearch.length || w.research) available.push('technology')
    if (w.metCivs.length || w.cityStates.length) available.push('diplomacy')
    const observation = observed.get(key) ?? {
      turn: w.turn,
      session: w.session,
      available: new Set(),
      reported: new Set(),
    }
    available.forEach((d) => observation.available.add(d))
    // The model is explicitly asked what it checked. This is self-reported coverage, not a tool query.
    frame.monitoredDomains?.filter((d) => available.includes(d)).forEach((d) => observation.reported.add(d))
    observed.set(key, observation)

    for (const commitment of frame.commitments ?? []) {
      const id = commitmentId(commitment)
      const dedupeKey = JSON.stringify([w.session, id])
      const prior = lastOpportunity.get(dedupeKey)
      if (!prior || prior.due_turn < w.turn) {
        opportunities.push({ index: i, frame, id, commitment })
        lastOpportunity.set(dedupeKey, commitment)
      }
    }
  }

  const commitments = opportunities.map(({ index, frame, id, commitment }) => {
    const branch = rows
      .slice(index)
      .filter((r) => r.world.session === frame.world.session && r.world.turn >= frame.world.turn)
    const fulfilled = branch.some(
      (r) => r.world.turn <= commitment.due_turn && r.submitted.some((s) => matches(s, commitment)),
    )
    let cancelReason: string | undefined
    if (!fulfilled) {
      for (const r of branch) {
        if (r.world.turn > commitment.due_turn + 1) break
        const abandoned = (r.planUpdates ?? []).find(
          (u) => u.target_kind === 'commitment' && u.target_id === id && u.op === 'abandon',
        )
        if (abandoned) {
          cancelReason = abandoned.reason || '模型主动取消'
          break
        }
      }
    }
    const latest = Math.max(frame.world.turn, ...branch.map((r) => r.world.turn))
    const status: 'fulfilled' | 'cancelled' | 'overdue' | 'pending' = fulfilled
      ? 'fulfilled'
      : cancelReason
        ? 'cancelled'
        : latest > commitment.due_turn
          ? 'overdue'
          : 'pending'
    return {
      ...commitment,
      id,
      turn: frame.world.turn,
      status,
      ...(cancelReason ? { cancel_reason: cancelReason } : {}),
    }
  })

  const domains = MONITOR_DOMAINS.map((domain) => ({
    domain,
    available: Array.from(observed.values()).filter((o) => o.available.has(domain)).length,
    reported: Array.from(observed.values()).filter((o) => o.reported.has(domain)).length,
  }))
  const fulfilled = commitments.filter((c) => c.status === 'fulfilled').length
  const cancelled = commitments.filter((c) => c.status === 'cancelled').length
  const overdue = commitments.filter((c) => c.status === 'overdue').length
  const pending = commitments.filter((c) => c.status === 'pending').length
  const productionChurn = detectProductionChurn(rows)

  return {
    domains,
    commitments,
    fulfilled,
    cancelled,
    overdue,
    pending,
    fulfillmentRate: fulfilled + overdue ? fulfilled / (fulfilled + overdue) : null,
    strictFulfillmentRate: fulfilled + overdue + cancelled ? fulfilled / (fulfilled + overdue + cancelled) : null,
    productionChurn,
  }
}
