import { randomUUID } from 'node:crypto'
import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { pool, queryAll, queryOne } from '../db.js'
import { cityHealth, victorySummary } from '../domain/cityHealth.js'
import { translateCode } from '../domain/i18n.js'
import { queryWikiByCodes, retrievePlayerIdentity } from '../domain/knowledgeRetriever.js'
import type { WorldState } from '../domain/world.js'
import { analyzeMacroState, gameSpeedFactor, macroInputFromWorld, scaledTurn } from '../learning/macroPacing.js'
import type { CommitmentReconciliation, PlanUpdate, ReservationResource } from '../learning/monitoring.js'
import type { Frame } from '../learning/policy.js'
import { leaderPlan, type Site } from './leaderPlan.js'
import { needsFullReview } from './planningEffort.js'
import { extractJsonObject, streamLocalChatCompletion, type TurnContextUsage, usageToTurnContext } from './llmClient.js'

export type MilestoneMetricKind =
  | 'cities'
  | 'population'
  | 'campus'
  | 'holy_site'
  | 'commercial'
  | 'gov_plaza'
  | 'trade_used'
  | 'pantheon'
  | 'classical_gov'
  | 'tech_count'
  | 'civic_count'
  | 'military_strength'
  | 'wonder'

export type MilestoneStatus = 'active' | 'paused' | 'completed' | 'abandoned'

export interface MilestoneMetricCheck {
  kind: MilestoneMetricKind
  target: number | string
}

export interface StrategicMilestone {
  id: string
  title: string
  due_turn: number
  status: MilestoneStatus
  metric_check?: MilestoneMetricCheck
  achieved_turn?: number
  pause_reason?: string
  resume_condition?: string
  abandon_reason?: string
}

export interface StrategicTechFocus {
  code: string
  reason: string
  eureka_plan?: string
}

export interface StrategicCivicFocus {
  code: string
  reason: string
  inspiration_plan?: string
}

export interface StrategicCityRole {
  city_id: number
  city_name: string
  role: string
  next_projects: string[]
}

export type DiplomacyStance = 'ally' | 'peace_trade' | 'cautious' | 'prepare_war' | 'at_war'

export interface StrategicDiplomacyStance {
  target_player?: number
  civ_name: string
  stance: DiplomacyStance
  note: string
}

export interface ResourceReservation {
  id: string
  resource: ReservationResource
  amount: number
  purpose: string
  until_turn: number
}

export interface StrategicPlanDoc {
  phase_name: string
  horizon_turns: [number, number]
  grand_thesis: string
  milestones: StrategicMilestone[]
  tech_focus: StrategicTechFocus[]
  civic_focus: StrategicCivicFocus[]
  city_roles: StrategicCityRole[]
  diplomacy_stance: StrategicDiplomacyStance[]
  resource_reservations: ResourceReservation[]
  revision_reason: string
}

export type StrategicTriggerReason =
  | 'initial'
  | 'periodic'
  | 'city_change'
  | 'war_peace'
  | 'era_change'
  | 'milestone_shift'
  | 'user_edit'
  | 'model_request'

export interface StrategicMilestoneProgress {
  id: string
  title: string
  status: MilestoneStatus
  due_turn: number
  turns_remaining: number
  current_value: number | string | null
  target_value: number | string | null
  met: boolean
  overdue: boolean
  temporarily_deferred_by_crisis: boolean
  pause_reason?: string
  resume_condition?: string
  achieved_turn?: number
}

export interface ReservationStatus {
  id: string
  resource: ReservationResource
  amount: number
  purpose: string
  until_turn: number
  current_balance: number | null
  free_balance: number | null
  shortfall: number | null
  expired: boolean
}

export interface StrategicProgressSnapshot {
  evaluated_turn: number
  city_count: number
  era: number | null
  war_civ_ids: number[]
  crisis: boolean
  milestones: StrategicMilestoneProgress[]
  reservations: ReservationStatus[]
  resumable_after_crisis: Array<{ id: string; title: string; reason?: string; resume_condition?: string }>
  counts: {
    active: number
    paused: number
    completed: number
    abandoned: number
    overdue_active: number
  }
}

export interface StrategicPlanRecord {
  id: string
  match_id: string
  session: string
  player: number
  ruleset: string
  turn_number: number
  version: number
  trigger_reason: StrategicTriggerReason
  victory_goal: string
  locked_by_user: boolean
  plan_json: StrategicPlanDoc
  progress_json: StrategicProgressSnapshot | Record<string, unknown>
  created_at: string
}

export interface StrategicBranchKey {
  session: string
  player: number
  ruleset: string
  maxTurn?: number
}

const VALID_METRIC_KINDS = new Set<MilestoneMetricKind>([
  'cities',
  'population',
  'campus',
  'holy_site',
  'commercial',
  'gov_plaza',
  'trade_used',
  'pantheon',
  'classical_gov',
  'tech_count',
  'civic_count',
  'military_strength',
  'wonder',
])

const VALID_STANCES = new Set<DiplomacyStance>(['ally', 'peace_trade', 'cautious', 'prepare_war', 'at_war'])
const VALID_RESERVATION_RESOURCES = new Set<ReservationResource>(['gold', 'faith', 'iron', 'horses', 'builder_charge'])
const VALID_STATUSES = new Set<MilestoneStatus>(['active', 'paused', 'completed', 'abandoned'])

function isDefenseMilestone(m: StrategicMilestone): boolean {
  if (m.metric_check?.kind === 'military_strength') return true
  return /防御|守军|安全|反击|城墙|军事|备战|平蛮/.test(m.title)
}

function evaluateMetricCheck(
  world: WorldState,
  check: MilestoneMetricCheck,
  macro: ReturnType<typeof analyzeMacroState>,
): { current: number | string | null; met: boolean } {
  switch (check.kind) {
    case 'cities': {
      const val = macro.citiesCount
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'population': {
      const val = macro.totalPopulation
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'campus': {
      const val = macro.districts.campus
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'holy_site': {
      const val = macro.districts.holySite
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'commercial': {
      const val = macro.districts.commercial
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'gov_plaza': {
      const val = macro.districts.governmentPlaza
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'trade_used': {
      const val = macro.trade.used
      const target = Number(check.target)
      return { current: val, met: Number.isFinite(target) && val >= target }
    }
    case 'pantheon': {
      const founded = macro.pantheon.status === 'founded'
      return { current: founded ? 1 : 0, met: founded }
    }
    case 'classical_gov': {
      const upgraded = !macro.government.isChiefdom && Boolean(macro.government.current)
      return { current: macro.government.current || '酋邦', met: upgraded }
    }
    case 'tech_count': {
      const val = world.techCount ?? null
      const target = Number(check.target)
      return { current: val, met: val != null && Number.isFinite(target) && val >= target }
    }
    case 'civic_count': {
      const val = world.civicCount ?? null
      const target = Number(check.target)
      return { current: val, met: val != null && Number.isFinite(target) && val >= target }
    }
    case 'military_strength': {
      const val = world.militaryStrength ?? null
      const target = Number(check.target)
      return { current: val, met: val != null && Number.isFinite(target) && val >= target }
    }
    case 'wonder': {
      const targetCode = String(check.target || '').trim().toUpperCase()
      const ownBuilt = (world.builtWonders || []).some(
        (w) => w.wonder.toUpperCase() === targetCode && w.owner_player === world.player,
      )
      const builtByOther = (world.builtWonders || []).some(
        (w) => w.wonder.toUpperCase() === targetCode && w.owner_player !== world.player,
      )
      return {
        current: ownBuilt ? '已建成' : builtByOther ? '他国已建成' : '未建成',
        met: ownBuilt,
      }
    }
    default:
      return { current: null, met: false }
  }
}

function balanceForResource(world: WorldState, resource: ReservationResource): number | null {
  switch (resource) {
    case 'gold':
      return world.economy?.gold ?? null
    case 'faith':
      return world.economy?.faith ?? null
    case 'iron':
      return world.strategicResources?.RESOURCE_IRON?.amount ?? world.economy?.iron ?? null
    case 'horses':
      return world.strategicResources?.RESOURCE_HORSES?.amount ?? world.economy?.horses ?? null
    case 'builder_charge': {
      const tasks = world.builderTasks || []
      return tasks.reduce((sum, b) => sum + Math.max(0, b.charges || 0), 0)
    }
  }
}

function validWonderCode(target: unknown): target is string {
  return typeof target === 'string' && /^BUILDING_[A-Z0-9_]+$/.test(target)
}

function realDiplomaticPlayer(player: { player_id: number; civ_type?: string }, ownPlayer: number): boolean {
  return player.player_id >= 0 && player.player_id !== ownPlayer && player.player_id !== 62 &&
    player.player_id !== 63 && player.civ_type !== 'CIVILIZATION_FREE_CITIES'
}

/** Correct unsupported targets in generated strategic plans using the observed game and catalog. */
export function sanitizeStrategicPlanForWorld(
  doc: StrategicPlanDoc,
  world: WorldState,
  knownNonWonders = new Set<string>(),
  knownWonders?: ReadonlySet<string>,
): StrategicPlanDoc {
  const majors = (world.metCivs ?? []).filter((c) => realDiplomaticPlayer(c, world.player))
  const players = [...majors, ...(world.cityStates ?? []).filter((c) => realDiplomaticPlayer(c, world.player))]
  const observedWonders = new Set([
    ...(world.builtWonders ?? []).map((w) => w.wonder),
    ...(world.activeWonderSites ?? []).map((w) => w.item),
    ...(world.placementCandidates ?? []).flatMap((c) => c.items.filter((w) => w.kind === 'WONDER').map((w) => w.item)),
  ])
  const cityIds = new Set(Object.values(world.cities).map((city) => city.id))
  const hasResourceTradePartner = majors.some((c) => !c.at_war)
  return {
    ...doc,
    milestones: doc.milestones.filter((m) => {
      if (m.metric_check?.kind !== 'wonder') return true
      const target = m.metric_check.target
      if (!validWonderCode(target)) return false
      if (observedWonders.has(target) || knownWonders?.has(target)) return true
      if (knownNonWonders.has(target)) return false
      const isImprovementAlias = translateCode(target) === target &&
        translateCode(target.replace('BUILDING_', 'IMPROVEMENT_')) !== target.replace('BUILDING_', 'IMPROVEMENT_')
      if (isImprovementAlias) return false
      // New model output is checked against the imported catalog. Existing
      // plans may contain a previously validated custom/modded wonder code.
      return !knownWonders || translateCode(target) !== target
    }),
    tech_focus: doc.tech_focus.map((t) => /自由城市|CIVILIZATION_FREE_CITIES/i.test(t.eureka_plan ?? '')
      ? { ...t, eureka_plan: undefined } : t),
    civic_focus: doc.civic_focus.map((c) => /自由城市|CIVILIZATION_FREE_CITIES/i.test(c.inspiration_plan ?? '')
      ? { ...c, inspiration_plan: undefined } : c),
    city_roles: doc.city_roles.filter((c) => cityIds.has(c.city_id)),
    diplomacy_stance: doc.diplomacy_stance.flatMap((d) => {
      const player = d.target_player != null
        ? players.find((c) => c.player_id === d.target_player)
        : players.find((c) => c.name === d.civ_name)
      return player ? [{ ...d, target_player: player.player_id, civ_name: player.name }] : []
    }),
    resource_reservations: doc.resource_reservations.filter((r) => {
      if (r.resource !== 'iron' && r.resource !== 'horses') return true
      const income = r.resource === 'iron'
        ? world.strategicResources?.RESOURCE_IRON?.per_turn ?? world.economy?.iron_per_turn
        : world.strategicResources?.RESOURCE_HORSES?.per_turn ?? world.economy?.horses_per_turn
      // A future unlock remains a strategic goal; there is nothing to reserve
      // yet if no stock, income, or currently known trade/upgrade option exists.
      return !(balanceForResource(world, r.resource) === 0 && income === 0 &&
        !hasResourceTradePartner && !world.unitUpgrades?.length)
    }),
  }
}

/**
 * Deterministic progress evaluator (0 LLM cost).
 * Evaluates milestone achievement, resource reservation headroom, and crisis pause/resume cues.
 */
export function evaluateStrategicProgress(
  world: WorldState,
  doc: StrategicPlanDoc,
  options: {
    victoryGoal?: string
    crisis: boolean
    pantheonChosen?: boolean
    previouslyCrisis?: boolean
  },
): { updatedDoc: StrategicPlanDoc; progress: StrategicProgressSnapshot } {
  const macro = analyzeMacroState(macroInputFromWorld(world), {
    victoryGoal: options.victoryGoal || '',
    pantheonChosenInHistory: Boolean(options.pantheonChosen),
  })

  const updatedMilestones: StrategicMilestone[] = []
  const milestoneProgress: StrategicMilestoneProgress[] = []
  const resumableAfterCrisis: StrategicProgressSnapshot['resumable_after_crisis'] = []

  for (const m of doc.milestones) {
    let next: StrategicMilestone = { ...m }
    let currentValue: number | string | null = null
    let met = next.status === 'completed'

    if (next.metric_check) {
      const res = evaluateMetricCheck(world, next.metric_check, macro)
      currentValue = res.current
      if (res.met && (next.status === 'active' || next.status === 'paused')) {
        next = {
          ...next,
          status: 'completed',
          achieved_turn: next.achieved_turn ?? world.turn,
          pause_reason: undefined,
          resume_condition: undefined,
        }
        met = true
      } else if (
        next.metric_check.kind === 'wonder' &&
        res.current === '他国已建成' &&
        (next.status === 'active' || next.status === 'paused')
      ) {
        next = {
          ...next,
          status: 'abandoned',
          abandon_reason: next.abandon_reason || '目标奇观已被他国建成',
        }
      }
    }

    const deferredByCrisis = Boolean(
      options.crisis && next.status === 'active' && !isDefenseMilestone(next),
    )

    if (!options.crisis && options.previouslyCrisis && (next.status === 'paused' || !isDefenseMilestone(next))) {
      if (next.status === 'paused' || (next.status === 'active' && next.due_turn >= world.turn)) {
        resumableAfterCrisis.push({
          id: next.id,
          title: next.title,
          reason: next.pause_reason || '危机已解除，可恢复原定发展目标',
          resume_condition: next.resume_condition,
        })
      }
    }

    updatedMilestones.push(next)
    milestoneProgress.push({
      id: next.id,
      title: next.title,
      status: next.status,
      due_turn: next.due_turn,
      turns_remaining: next.due_turn - world.turn,
      current_value: currentValue,
      target_value: next.metric_check?.target ?? null,
      met,
      overdue: next.status === 'active' && world.turn > next.due_turn,
      temporarily_deferred_by_crisis: deferredByCrisis,
      ...(next.pause_reason ? { pause_reason: next.pause_reason } : {}),
      ...(next.resume_condition ? { resume_condition: next.resume_condition } : {}),
      ...(next.achieved_turn != null ? { achieved_turn: next.achieved_turn } : {}),
    })
  }

  // Sum active reservations per resource to compute free balance accurately
  const activeReservations = doc.resource_reservations.filter((r) => r.until_turn >= world.turn)
  const reservedTotals = new Map<ReservationResource, number>()
  for (const r of activeReservations) {
    reservedTotals.set(r.resource, (reservedTotals.get(r.resource) ?? 0) + r.amount)
  }

  const reservations: ReservationStatus[] = doc.resource_reservations.map((r) => {
    const expired = r.until_turn < world.turn
    const balance = balanceForResource(world, r.resource)
    const totalRes = reservedTotals.get(r.resource) ?? 0
    return {
      ...r,
      current_balance: balance,
      free_balance: balance != null && !expired ? balance - totalRes : balance,
      shortfall: balance != null && !expired ? Math.max(0, r.amount - balance) : null,
      expired,
    }
  })

  const warCivIds = (world.metCivs || [])
    .filter((c) => c.at_war)
    .map((c) => c.player_id)
    .sort((a, b) => a - b)

  const counts = {
    active: updatedMilestones.filter((m) => m.status === 'active').length,
    paused: updatedMilestones.filter((m) => m.status === 'paused').length,
    completed: updatedMilestones.filter((m) => m.status === 'completed').length,
    abandoned: updatedMilestones.filter((m) => m.status === 'abandoned').length,
    overdue_active: milestoneProgress.filter((m) => m.overdue).length,
  }

  return {
    updatedDoc: {
      ...doc,
      milestones: updatedMilestones,
      resource_reservations: activeReservations,
    },
    progress: {
      evaluated_turn: world.turn,
      city_count: macro.citiesCount,
      era: world.strategicContext?.current_era ?? null,
      war_civ_ids: warCivIds,
      crisis: options.crisis,
      milestones: milestoneProgress,
      reservations,
      resumable_after_crisis: resumableAfterCrisis.slice(0, 4),
      counts,
    },
  }
}

/**
 * Deterministically applies lightweight turn-level `plan_updates` onto a strategic plan document
 * without spending an extra LLM call.
 */
export function applyPlanUpdatesToDoc(
  doc: StrategicPlanDoc,
  updates: PlanUpdate[],
  turn: number,
  lockedByUser = false,
): { doc: StrategicPlanDoc; changed: boolean } {
  if (!updates.length) return { doc, changed: false }
  let changed = false
  const milestones = doc.milestones.map((m) => ({ ...m }))
  let reservations = doc.resource_reservations.map((r) => ({ ...r }))

  for (const u of updates) {
    if (u.target_kind === 'milestone') {
      const m = milestones.find((item) => item.id === u.target_id)
      if (!m) continue
      if (u.op === 'pause' && m.status === 'active') {
        m.status = 'paused'
        m.pause_reason = u.reason || '局势变化暂缓'
        m.resume_condition = u.resume_condition || '干扰解除后复核恢复'
        changed = true
      } else if (u.op === 'resume' && m.status === 'paused') {
        m.status = 'active'
        m.pause_reason = undefined
        m.resume_condition = undefined
        changed = true
      } else if (u.op === 'complete' && m.status !== 'completed') {
        m.status = 'completed'
        m.achieved_turn = turn
        m.pause_reason = undefined
        m.resume_condition = undefined
        changed = true
      } else if (u.op === 'abandon' && !lockedByUser && m.status !== 'abandoned' && m.status !== 'completed') {
        m.status = 'abandoned'
        m.abandon_reason = u.reason || '前提条件失效'
        changed = true
      }
    } else if (u.target_kind === 'reservation') {
      if (u.op === 'release_reservation' || u.op === 'abandon' || u.op === 'complete') {
        const beforeLen = reservations.length
        reservations = reservations.filter((r) => r.id !== u.target_id)
        if (reservations.length !== beforeLen) changed = true
      } else if (
        u.op === 'add_reservation' &&
        u.resource &&
        typeof u.amount === 'number' &&
        u.amount > 0 &&
        typeof u.until_turn === 'number' &&
        u.until_turn > turn
      ) {
        const existingIdx = reservations.findIndex((r) => r.id === u.target_id)
        const entry: ResourceReservation = {
          id: u.target_id,
          resource: u.resource,
          amount: Math.round(u.amount),
          purpose: u.reason || '本回合规划预留',
          until_turn: u.until_turn,
        }
        if (existingIdx >= 0) {
          reservations[existingIdx] = entry
        } else if (reservations.length < 4) {
          reservations.push(entry)
        }
        changed = true
      }
    }
  }

  return {
    doc: changed ? { ...doc, milestones, resource_reservations: reservations } : doc,
    changed,
  }
}

export interface RefreshTriggerCheck {
  shouldRefresh: boolean
  reason: StrategicTriggerReason | null
  detail: string
}

/**
 * Pure trigger policy for deciding when to spend 1 dedicated LLM call to refresh the L1 strategic plan.
 */
export function extendStrategicPlanForNewCities(doc: StrategicPlanDoc, world: WorldState): StrategicPlanDoc {
  const known = new Set(doc.city_roles.map(city => city.city_id))
  const added = Object.values(world.cities).filter(city => !known.has(city.id))
  return {
    ...doc,
    city_roles: [...doc.city_roles, ...added.map(city => ({
      city_id: city.id, city_name: city.name,
      role: '新城，优先按实机人口、住房、产能与既定胜利目标安排建设；阶段复核时明确分工',
      next_projects: [],
    }))],
    revision_reason: `新增 ${added.map(city => city.name).join('、') || '城市'}，沿用当前阶段战略并更新城市清单`,
  }
}

export function shouldRefreshStrategicPlan(args: {
  world: WorldState
  latestPlan: StrategicPlanRecord | null
  progress: StrategicProgressSnapshot | null
  victoryGoal: string
  requestedByModel?: boolean
  force?: boolean
  adaptive?: boolean
}): RefreshTriggerCheck {
  const { world, latestPlan, progress, victoryGoal, requestedByModel, force } = args

  if (force) {
    return { shouldRefresh: true, reason: 'user_edit', detail: '玩家手动触发战略重算' }
  }

  const cityCount = Object.keys(world.cities || {}).length
  if (!latestPlan) {
    // Wait until capital is founded or turn >= 2 so initial plan has real map/city footing
    if (cityCount === 0 && world.turn < 2) {
      return { shouldRefresh: false, reason: null, detail: '尚未坐城（T1），待坐城后建立初始长期战略' }
    }
    return { shouldRefresh: true, reason: 'initial', detail: `T${world.turn} 建立本局初始长期战略档案` }
  }

  // Respect user-modified victory_goal immediately
  if (victoryGoal && latestPlan.victory_goal && latestPlan.victory_goal !== victoryGoal) {
    return {
      shouldRefresh: true,
      reason: 'user_edit',
      detail: `胜利目标由「${latestPlan.victory_goal}」调整为「${victoryGoal}」`,
    }
  }

  // Locked plans never auto-rewrite
  if (latestPlan.locked_by_user) {
    return { shouldRefresh: false, reason: null, detail: '当前战略已由玩家锁定，跳过自动重写' }
  }

  const prevProgress = latestPlan.progress_json as Partial<StrategicProgressSnapshot> | undefined
  const turnsSincePlan = world.turn - latestPlan.turn_number

  // Major immediate structural triggers (no 3-turn debounce)
  const currentWars = (world.metCivs || [])
    .filter((c) => c.at_war)
    .map((c) => c.player_id)
    .sort((a, b) => a - b)
  const prevWars = Array.isArray(prevProgress?.war_civ_ids) ? [...prevProgress.war_civ_ids].sort((a, b) => a - b) : []
  if (JSON.stringify(currentWars) !== JSON.stringify(prevWars)) {
    return {
      shouldRefresh: true,
      reason: 'war_peace',
      detail: currentWars.length > prevWars.length ? '外交爆发战争，需切换战时战略' : '战争状态变化/议和，重新规划发育路线',
    }
  }

  const prevCities = typeof prevProgress?.city_count === 'number' ? prevProgress.city_count : null
  if (prevCities !== null && cityCount !== prevCities && cityCount > 0) {
    return {
      shouldRefresh: true,
      reason: 'city_change',
      detail: `城市数量变化（${prevCities} → ${cityCount}），需更新各城职能与扩张计划`,
    }
  }

  const currentEra = world.strategicContext?.current_era ?? null
  const prevEra = typeof prevProgress?.era === 'number' ? prevProgress.era : null
  if (currentEra !== null && prevEra !== null && currentEra !== prevEra) {
    return {
      shouldRefresh: true,
      reason: 'era_change',
      detail: `游戏进入新时代（时代 #${prevEra} → 时代 #${currentEra}），更新阶段战略`,
    }
  }

  // Debounce softer triggers to avoid thrashing across adjacent turns
  if (turnsSincePlan < 3) {
    return { shouldRefresh: false, reason: null, detail: '距上次战略修订不足 3 回合，保持连续性' }
  }

  if (progress) {
    if (progress.counts.active === 0 && progress.counts.paused === 0) {
      return {
        shouldRefresh: true,
        reason: 'milestone_shift',
        detail: '当前阶段活跃里程碑已全部完成或结束，进入下一阶段规划',
      }
    }
    if (progress.counts.overdue_active >= 2) {
      return {
        shouldRefresh: true,
        reason: 'milestone_shift',
        detail: `存在 ${progress.counts.overdue_active} 项逾期里程碑，重新校准本局节奏`,
      }
    }
  }

  if (requestedByModel) {
    return { shouldRefresh: true, reason: 'model_request', detail: '回合规划器申请修订长期战略' }
  }

  const sf = gameSpeedFactor(world.matchMeta)
  const period = scaledTurn(15, sf)
  if (args.adaptive && world.turn >= latestPlan.plan_json.horizon_turns[1]) {
    return {
      shouldRefresh: true,
      reason: 'periodic',
      detail: '本阶段长期战略已到规划期限，续期并检查下一阶段目标',
    }
  }
  if (turnsSincePlan >= period) {
    if (args.adaptive && progress && progress.counts.active > 0 &&
      progress.counts.overdue_active === 0 && !progress.crisis && !progress.resumable_after_crisis.length) {
      return { shouldRefresh: false, reason: null, detail: '阶段复核：目标仍有效且未逾期，沿用原战略至出现重要变化或规划期限结束' }
    }
    return {
      shouldRefresh: true,
      reason: 'periodic',
      detail: `距上次战略版本已满 ${turnsSincePlan} 回合（周期 ${period}T），执行定期战略复盘与续期`,
    }
  }

  return { shouldRefresh: false, reason: null, detail: '当前长期战略仍有效，继续执行' }
}

export function parseStrategicPlanResponse(
  rawContent: string,
  args: {
    turn: number
    victoryGoal: string
    cities: Array<{ id: number; name: string }>
    speedFactor: number
  },
): StrategicPlanDoc | null {
  const parsed = extractJsonObject(rawContent)
  if (!parsed || typeof parsed !== 'object') return null

  const phaseName =
    (typeof parsed.phase_name === 'string' && parsed.phase_name.trim().slice(0, 48)) ||
    (typeof parsed.phase === 'string' && parsed.phase.trim().slice(0, 48)) ||
    ''
  const grandThesis =
    (typeof parsed.grand_thesis === 'string' && parsed.grand_thesis.trim().slice(0, 220)) ||
    (typeof parsed.thesis === 'string' && parsed.thesis.trim().slice(0, 220)) ||
    (typeof parsed.summary === 'string' && parsed.summary.trim().slice(0, 220)) ||
    ''
  if (!phaseName || !grandThesis) return null

  const defaultHorizonEnd = args.turn + scaledTurn(25, args.speedFactor)
  let horizonStart = args.turn
  let horizonEnd = defaultHorizonEnd
  if (Array.isArray(parsed.horizon_turns) && parsed.horizon_turns.length >= 2) {
    const s = Number(parsed.horizon_turns[0])
    const e = Number(parsed.horizon_turns[1])
    if (Number.isInteger(s) && s >= 1) horizonStart = s
    if (Number.isInteger(e) && e > horizonStart && e <= args.turn + 120) horizonEnd = e
  }

  const milestones: StrategicMilestone[] = []
  const seenMsIds = new Set<string>()
  if (Array.isArray(parsed.milestones)) {
    for (const raw of parsed.milestones.slice(0, 5)) {
      if (!raw || typeof raw !== 'object') continue
      const obj = raw as Record<string, unknown>
      const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 80) : ''
      if (!title) continue
      const rawId =
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim().slice(0, 48)
          : `ms-${args.turn}-${milestones.length + 1}`
      if (seenMsIds.has(rawId)) continue
      seenMsIds.add(rawId)
      const dueRaw = Number(obj.due_turn)
      const dueTurn =
        Number.isInteger(dueRaw) && dueRaw >= args.turn && dueRaw <= args.turn + 120
          ? dueRaw
          : Math.min(horizonEnd, args.turn + scaledTurn(15, args.speedFactor))
      const statusRaw = String(obj.status || 'active').trim() as MilestoneStatus
      const status: MilestoneStatus = VALID_STATUSES.has(statusRaw) ? statusRaw : 'active'

      let metricCheck: MilestoneMetricCheck | undefined
      if (obj.metric_check && typeof obj.metric_check === 'object') {
        const mc = obj.metric_check as Record<string, unknown>
        const kind = String(mc.kind || '').trim() as MilestoneMetricKind
        if (VALID_METRIC_KINDS.has(kind)) {
          if (kind === 'wonder') {
            const target = typeof mc.target === 'string' ? mc.target.trim().toUpperCase() : ''
            if (!validWonderCode(target)) continue
            metricCheck = { kind, target }
          } else if (kind === 'pantheon' || kind === 'classical_gov') {
            metricCheck = { kind, target: 1 }
          } else {
            const num = Number(mc.target)
            if (Number.isFinite(num) && num > 0) {
              metricCheck = { kind, target: Math.round(num) }
            }
          }
        }
      }

      milestones.push({
        id: rawId,
        title,
        due_turn: dueTurn,
        status,
        ...(metricCheck ? { metric_check: metricCheck } : {}),
        ...(typeof obj.pause_reason === 'string' && obj.pause_reason.trim()
          ? { pause_reason: obj.pause_reason.trim().slice(0, 120) }
          : {}),
        ...(typeof obj.resume_condition === 'string' && obj.resume_condition.trim()
          ? { resume_condition: obj.resume_condition.trim().slice(0, 120) }
          : {}),
        ...(typeof obj.abandon_reason === 'string' && obj.abandon_reason.trim()
          ? { abandon_reason: obj.abandon_reason.trim().slice(0, 120) }
          : {}),
      })
    }
  }

  const techFocus: StrategicTechFocus[] = Array.isArray(parsed.tech_focus)
    ? parsed.tech_focus
        .slice(0, 3)
        .flatMap((t): StrategicTechFocus[] => {
          if (!t || typeof t !== 'object') return []
          const obj = t as Record<string, unknown>
          const code = typeof obj.code === 'string' ? obj.code.trim().slice(0, 64) : ''
          const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 100) : ''
          if (!code || !reason) return []
          const eureka =
            typeof obj.eureka_plan === 'string' && obj.eureka_plan.trim()
              ? obj.eureka_plan.trim().slice(0, 80)
              : undefined
          return [{ code, reason, ...(eureka ? { eureka_plan: eureka } : {}) }]
        })
    : []

  const civicFocus: StrategicCivicFocus[] = Array.isArray(parsed.civic_focus)
    ? parsed.civic_focus
        .slice(0, 3)
        .flatMap((c): StrategicCivicFocus[] => {
          if (!c || typeof c !== 'object') return []
          const obj = c as Record<string, unknown>
          const code = typeof obj.code === 'string' ? obj.code.trim().slice(0, 64) : ''
          const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 100) : ''
          if (!code || !reason) return []
          const insp =
            typeof obj.inspiration_plan === 'string' && obj.inspiration_plan.trim()
              ? obj.inspiration_plan.trim().slice(0, 80)
              : undefined
          return [{ code, reason, ...(insp ? { inspiration_plan: insp } : {}) }]
        })
    : []

  const validCityMap = new Map(args.cities.map((c) => [c.id, c.name]))
  const cityRoles: StrategicCityRole[] = Array.isArray(parsed.city_roles)
    ? parsed.city_roles
        .slice(0, 10)
        .flatMap((r): StrategicCityRole[] => {
          if (!r || typeof r !== 'object') return []
          const obj = r as Record<string, unknown>
          const cid = Number(obj.city_id)
          const role = typeof obj.role === 'string' ? obj.role.trim().slice(0, 100) : ''
          if (!Number.isFinite(cid) || !role || !validCityMap.has(cid)) return []
          const cityName =
            validCityMap.get(cid) ||
            (typeof obj.city_name === 'string' && obj.city_name.trim() ? obj.city_name.trim().slice(0, 40) : `城市#${cid}`)
          const nextProjects = Array.isArray(obj.next_projects)
            ? obj.next_projects
                .slice(0, 3)
                .map((p) => String(p || '').trim().slice(0, 48))
                .filter(Boolean)
            : []
          return [{ city_id: cid, city_name: cityName, role, next_projects: nextProjects }]
        })
    : []

  const diplomacyStance: StrategicDiplomacyStance[] = Array.isArray(parsed.diplomacy_stance)
    ? parsed.diplomacy_stance
        .slice(0, 8)
        .flatMap((d): StrategicDiplomacyStance[] => {
          if (!d || typeof d !== 'object') return []
          const obj = d as Record<string, unknown>
          const civName = typeof obj.civ_name === 'string' ? obj.civ_name.trim().slice(0, 48) : ''
          const stance = String(obj.stance || '').trim() as DiplomacyStance
          const note = typeof obj.note === 'string' ? obj.note.trim().slice(0, 100) : ''
          if (!civName || !VALID_STANCES.has(stance)) return []
          const tp = Number(obj.target_player)
          return [
            {
              ...(Number.isInteger(tp) && tp >= 0 ? { target_player: tp } : {}),
              civ_name: civName,
              stance,
              note,
            },
          ]
        })
    : []

  const resourceReservations: ResourceReservation[] = Array.isArray(parsed.resource_reservations)
    ? parsed.resource_reservations
        .slice(0, 4)
        .flatMap((r, idx): ResourceReservation[] => {
          if (!r || typeof r !== 'object') return []
          const obj = r as Record<string, unknown>
          const resource = String(obj.resource || '').trim() as ReservationResource
          const amount = Number(obj.amount)
          const purpose = typeof obj.purpose === 'string' ? obj.purpose.trim().slice(0, 100) : ''
          const untilRaw = Number(obj.until_turn)
          if (!VALID_RESERVATION_RESOURCES.has(resource) || !Number.isFinite(amount) || amount <= 0 || !purpose) {
            return []
          }
          const untilTurn =
            Number.isInteger(untilRaw) && untilRaw >= args.turn && untilRaw <= args.turn + 40
              ? untilRaw
              : args.turn + 10
          const id =
            typeof obj.id === 'string' && obj.id.trim()
              ? obj.id.trim().slice(0, 48)
              : `res-${resource}-${args.turn}-${idx + 1}`
          return [{ id, resource, amount: Math.round(amount), purpose, until_turn: untilTurn }]
        })
    : []

  const revisionReason =
    typeof parsed.revision_reason === 'string' && parsed.revision_reason.trim()
      ? parsed.revision_reason.trim().slice(0, 180)
      : `围绕「${args.victoryGoal}」制定本阶段长期规划`

  return {
    phase_name: phaseName,
    horizon_turns: [horizonStart, horizonEnd],
    grand_thesis: grandThesis,
    milestones,
    tech_focus: techFocus,
    civic_focus: civicFocus,
    city_roles: cityRoles,
    diplomacy_stance: diplomacyStance,
    resource_reservations: resourceReservations,
    revision_reason: revisionReason,
  }
}

/**
 * Compact view of the active strategic plan injected into `turnAdvisor` each turn.
 */
export function buildTurnStrategicContext(
  record: StrategicPlanRecord,
  progress: StrategicProgressSnapshot,
) {
  const doc = record.plan_json
  return {
    version: record.version,
    created_turn: record.turn_number,
    trigger_reason: record.trigger_reason,
    locked_by_user: record.locked_by_user,
    phase_name: doc.phase_name,
    horizon_turns: doc.horizon_turns,
    grand_thesis: doc.grand_thesis,
    milestones: progress.milestones.filter((m) => m.status !== 'abandoned').slice(0, 5),
    tech_focus: doc.tech_focus.slice(0, 2),
    civic_focus: doc.civic_focus.slice(0, 2),
    city_roles: doc.city_roles.slice(0, 8),
    diplomacy_stance: doc.diplomacy_stance.slice(0, 6),
    resource_reservations: progress.reservations.filter((r) => !r.expired),
    ...(progress.resumable_after_crisis.length > 0
      ? { resumable_after_crisis: progress.resumable_after_crisis }
      : {}),
  }
}

const STRATEGIC_PLAN_SYSTEM_PROMPT = `你是《文明 VI》资深战略参谋「小文」。你的任务是基于当前可信的实机局势快照、上一版战略进度与玩家胜利目标，制定或修订**本局未来 15–35 回合的结构化长期战略档案**，用于指导接下来每一回合的具体行动，避免短视和相邻回合无故摇摆。

严格原则：
1. 必须忠实于玩家的 victory_goal 与 hard_constraints，不得擅自更改玩家指定的胜利路线。
2. 所有判断仅基于输入中的真实观测数据（城市遥测、经济、区域机会、科技/市政、外交、胜利进度、领袖特性），严禁捏造未探索地块或未知文明信息。
3. 连续性优先：若 previous_plan 中存在仍然合理且尚未完成的里程碑、城市定位或资源预留，应**沿用原 id 和主线**，只在前提失效、达成或局势发生实质变化时调整，并在 revision_reason 说明变更理由。
4. milestones 设 3–5 项最关键的可检验中长期目标（按游戏速度缩放的绝对回合 due_turn）。尽量填写 metric_check 以便系统每回合自动追踪真实进度：
   - kind 可选值：cities | population | campus | holy_site | commercial | gov_plaza | trade_used | pantheon | classical_gov | tech_count | civic_count | military_strength | wonder
   - wonder 的 target 只填真实的世界奇观代码如 "BUILDING_PYRAMIDS"，不得将地块改良（包括中国长城 IMPROVEMENT_GREAT_WALL）当作奇观，也不得填数字；pantheon / classical_gov 的 target 填 1；其余填目标整数。
5. resource_reservations 仅为确有用途、可取得的资源设置合理预留（最多 4 项）。没有库存、当前产量或可验证获得渠道的战略资源应先作为解锁发展目标；不要将它设为当前预留，也不必因日常积累过程反复调整行动。
6. 主动结合 my_identity（领袖与文明特色）与 leader_plan（如有）设计本局路线。外交目标仅使用已接触的真实文明或城邦，不能对自由城市派代表团或安排外交关系。

严格输出单个 JSON 对象：
{
  "phase_name": "当前阶段名称（如：早期铺城与学院锁锤期）",
  "horizon_turns": [当前回合, 预计结束回合],
  "grand_thesis": "不超过 80 字的本阶段核心制胜主线与当前最大瓶颈",
  "milestones": [
    {
      "id": "ms-3-cities",
      "title": "T45 前建成至少 3 座城市",
      "due_turn": 45,
      "status": "active",
      "metric_check": { "kind": "cities", "target": 3 }
    }
  ],
  "tech_focus": [
    { "code": "TECH_WRITING", "reason": "解锁学院并尽早拍下锁造价", "eureka_plan": "探路结识另一文明" }
  ],
  "civic_focus": [
    { "code": "CIVIC_POLITICAL_PHILOSOPHY", "reason": "尽快脱离酋邦切换古典政体", "inspiration_plan": "结识 3 个城邦" }
  ],
  "city_roles": [
    { "city_id": 1, "city_name": "西安", "role": "主城兼移民与核心学院基地", "next_projects": ["UNIT_SETTLER", "DISTRICT_CAMPUS", "BUILDING_LIBRARY"] }
  ],
  "diplomacy_stance": [
    { "target_player": 1, "civ_name": "罗马", "stance": "peace_trade", "note": "先派代表团稳关系并卖多余奢侈品换金" }
  ],
  "resource_reservations": [
    { "id": "res-gold-upgrade", "resource": "gold", "amount": 110, "purpose": "预留勇士升级剑客费用", "until_turn": 40 }
  ],
  "revision_reason": "简述本版战略相对上一版的核心调整或延续依据"
}`

export async function generateStrategicPlan(args: {
  matchId?: string
  adaptive?: boolean
  world: WorldState
  inspect: LiveInspectResult
  triggerReason: StrategicTriggerReason
  triggerDetail: string
  config: {
    victory_goal: string
    intent_style: string
    hard_constraints: string[]
  }
  previousPlan: StrategicPlanRecord | null
  previousProgress: StrategicProgressSnapshot | null
  commitments?: CommitmentReconciliation
  sites?: Site[]
  userNote?: string
  completionFn?: typeof streamLocalChatCompletion
}): Promise<{
  doc: StrategicPlanDoc | null
  elapsedMs: number
  usage?: TurnContextUsage
  parseError?: string
}> {
  const { world, inspect } = args
  const sf = gameSpeedFactor(world.matchMeta)
  const macro = analyzeMacroState(macroInputFromWorld(world), {
    victoryGoal: args.config.victory_goal,
  })
  const cities = Object.values(world.cities || {}).map((c) => ({
    id: c.id,
    name: c.name,
    population: c.population,
    production_type: c.productionType || null,
    turns_left: c.turnsLeft,
    districts: world.cityDistricts?.[String(c.id)] || [],
    health: cityHealth(c),
  }))
  const identity = world.matchMeta ? await retrievePlayerIdentity({
    leaderCode: world.matchMeta.leader_type,
    leaderName: world.matchMeta.leader_name,
    civilizationName: world.matchMeta.civilization_name,
  }) : null

  const payload = {
    turn: world.turn,
    game_speed: world.matchMeta?.game_speed_name || '标准',
    speed_factor: sf,
    trigger_reason: args.triggerReason,
    trigger_detail: args.triggerDetail,
    my_identity: world.matchMeta
      ? {
          leader: world.matchMeta.leader_name,
          leader_type: world.matchMeta.leader_type,
          civilization: world.matchMeta.civilization_name,
          difficulty: world.matchMeta.difficulty_name,
          map_type: world.matchMeta.map_script,
          ...(identity?.identity || {}),
        }
      : null,
    player_config: args.config,
    ...(args.userNote ? { user_note: args.userNote } : {}),
    strategic_context: world.strategicContext ?? null,
    victory_progress: victorySummary(world.victoryProgress, world.player, args.config.victory_goal),
    economy: world.economy,
    strategic_resources: world.strategicResources || {},
    extra_luxuries: world.extraLuxuries || {},
    tech_count: world.techCount ?? null,
    civic_count: world.civicCount ?? null,
    military_strength: world.militaryStrength ?? null,
    current_research: world.research,
    current_civic: world.civic,
    available_research: world.availableResearch.slice(0, 8),
    available_civics: world.availableCivics.slice(0, 8),
    cities,
    macro_summary: {
      districts: macro.districts,
      pantheon: {
        status: macro.pantheon.status,
        faith: macro.pantheon.faith,
        faith_per_turn: macro.pantheon.faithPerTurn,
        can_slot_god_king: macro.pantheon.canSlotGodKing,
      },
      trade: macro.trade,
      government: macro.government,
      district_opportunities: [...macro.districtOpportunities]
        .sort((a, b) => a.turns - b.turns || a.city_id - b.city_id || a.item.localeCompare(b.item))
        .map((d) => ({
          city_id: d.city_id,
          city_name: d.city_name,
          item: d.item,
          name: d.item_name,
          turns: d.turns,
        })),
    },
    leader_plan: leaderPlan(inspect, args.sites, []) || null,
    met_civs: (world.metCivs || []).filter((c) => realDiplomaticPlayer(c, world.player)).map((c) => ({
      player_id: c.player_id,
      name: c.name,
      at_war: c.at_war,
    })),
    city_states: (world.cityStates || []).filter((c) => realDiplomaticPlayer(c, world.player)).slice(0, 8).map((cs) => ({
      player_id: cs.player_id,
      name: cs.name,
      envoys_sent: cs.envoys_sent,
      is_suzerain: cs.is_suzerain,
    })),
    built_wonders: (world.builtWonders || []).slice(0, 12).map((w) => ({
      type: w.wonder,
      name: translateCode(w.wonder),
      owner: w.owner_player,
    })),
    visible_hostiles_count: (world.visibleHostiles || []).length,
    previous_plan: args.previousPlan
      ? {
          version: args.previousPlan.version,
          turn_number: args.previousPlan.turn_number,
          plan: args.previousPlan.plan_json,
          progress: args.previousProgress,
        }
      : null,
    active_commitments: args.commitments?.active || [],
    recently_overdue_commitments: args.commitments?.recently_overdue || [],
  }

  const runCompletion = args.completionFn || streamLocalChatCompletion
  const userJson = JSON.stringify(payload)
  const compact = Boolean(
    args.adaptive && !args.userNote && !needsFullReview(inspect) &&
    (args.triggerReason === 'initial' || args.triggerReason === 'periodic')
  )
  const systemPrompt = compact && args.triggerReason === 'periodic'
    ? STRATEGIC_PLAN_SYSTEM_PROMPT + '\n本次为定期刷新。集中分析上一版以来的变化、未达标里程碑及新增机会，沿用仍然有效的主线、目标和 ID。'
    : STRATEGIC_PLAN_SYSTEM_PROMPT
  const parseArgs = {
    turn: world.turn,
    victoryGoal: args.config.victory_goal,
    cities: cities.map((c) => ({ id: c.id, name: c.name })),
    speedFactor: sf,
  }

  const streamed = await runCompletion({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userJson },
    ],
    maxTokens: 65536,
    temperature: 0.45,
    topP: 0.9,
    presencePenalty: 0.4,
    reasoningEffort: 'high',
    reasoningBudgetTokens: compact ? 16384 : 32768,
    priority: 'checkpoint',
    callSite: 'strategic_plan',
    matchId: args.matchId,
    turnNumber: world.turn,
  })

  let doc = streamed.truncated || streamed.incomplete_stream || streamed.runaway_output
    ? null
    : parseStrategicPlanResponse(streamed.content, parseArgs)
  let totalElapsedMs = streamed.elapsed_ms
  let totalUsage = usageToTurnContext(streamed.usage)
  let parseError: string | undefined

  // Retry invalid JSON once, restoring the full budget after a compact attempt or adjusting penalty on runaway output.
  if (!doc) {
    const firstFinish = streamed.finish_reason || 'unknown'
    const firstLen = streamed.content.trim().length
    const runawayOrBloated = Boolean(
      streamed.runaway_output || (streamed.truncated && firstLen > 16000 && !streamed.budget_reached),
    )
    console.warn(
      `[strategic-plan] first attempt parse failed (finish_reason=${firstFinish}, content_len=${firstLen}, reasoning_len=${streamed.reasoning.length}, runaway=${Boolean(streamed.runaway_output)}), retrying structured output...`,
    )
    const retryBudget = runawayOrBloated ? 16384 : compact ? 32768 : 16384
    const retry = await runCompletion({
      messages: [
        { role: 'system', content: STRATEGIC_PLAN_SYSTEM_PROMPT },
        {
          role: 'user',
          content: runawayOrBloated
            ? `${userJson}\n\n注意：上一次生成出现正文复读或异常膨胀已被中止。请严禁重复输出，直接返回单个精简合法 JSON 对象（必须包含 phase_name、horizon_turns、grand_thesis、milestones、tech_focus、civic_focus、city_roles、diplomacy_stance、resource_reservations、revision_reason）。`
            : `${userJson}\n\n注意：上一次生成未输出完整合法 JSON。请不要长篇思考，直接输出单个合法 JSON 对象（必须包含 phase_name、horizon_turns、grand_thesis、milestones、tech_focus、civic_focus、city_roles、diplomacy_stance、resource_reservations、revision_reason）。`,
        },
      ],
      maxTokens: 65536,
      temperature: runawayOrBloated ? 0.25 : 0.3,
      topP: 0.9,
      presencePenalty: runawayOrBloated ? 1.2 : 0.8,
      reasoningEffort: compact && !runawayOrBloated ? 'high' : 'low',
      reasoningBudgetTokens: retryBudget,
      priority: 'checkpoint',
      callSite: 'strategic_plan_retry',
      matchId: args.matchId,
      turnNumber: world.turn,
    })
    totalElapsedMs += retry.elapsed_ms
    const retryUsage = usageToTurnContext(retry.usage)
    if (totalUsage && retryUsage) {
      totalUsage = {
        ...retryUsage,
        prompt_tokens: totalUsage.prompt_tokens + retryUsage.prompt_tokens,
        completion_tokens: totalUsage.completion_tokens + retryUsage.completion_tokens,
        total_tokens: totalUsage.total_tokens + retryUsage.total_tokens,
        cached_tokens: totalUsage.cached_tokens + retryUsage.cached_tokens,
        reasoning_tokens: totalUsage.reasoning_tokens + retryUsage.reasoning_tokens,
        calls: totalUsage.calls + retryUsage.calls,
        ...(totalUsage.truncated_calls || retryUsage.truncated_calls
          ? { truncated_calls: (totalUsage.truncated_calls || 0) + (retryUsage.truncated_calls || 0) }
          : {}),
      }
    } else {
      totalUsage = totalUsage || retryUsage
    }
    doc = retry.truncated || retry.incomplete_stream || retry.runaway_output
      ? null
      : parseStrategicPlanResponse(retry.content, parseArgs)
    if (!doc) {
      parseError = `两次生成均未解析出合法战略 JSON（首轮 finish=${firstFinish} len=${firstLen}，重试 finish=${retry.finish_reason || 'unknown'} len=${retry.content.trim().length}）`
      console.warn(`[strategic-plan] ${parseError}`)
    }
  }

  if (doc) {
    const wonderTargets = doc.milestones.flatMap((m) =>
      m.metric_check?.kind === 'wonder' && validWonderCode(m.metric_check.target) ? [m.metric_check.target] : []
    )
    const known = await queryWikiByCodes(wonderTargets)
    const knownWonders = new Set(known.filter((r) => r.entity_type === 'WONDER').map((r) => r.entity_code))
    const knownNonWonders = new Set(known.filter((r) => !knownWonders.has(r.entity_code)).map((r) => r.entity_code))
    doc = sanitizeStrategicPlanForWorld(doc, world, knownNonWonders, knownWonders)
  }
  return {
    doc,
    elapsedMs: totalElapsedMs,
    usage: totalUsage,
    ...(parseError ? { parseError } : {}),
  }
}

// ---------------- PostgreSQL Branch-Isolated Persistence ----------------

export async function getLatestStrategicPlan(
  matchId: string,
  branch: StrategicBranchKey,
): Promise<StrategicPlanRecord | null> {
  if (typeof branch.maxTurn === 'number') {
    return queryOne<StrategicPlanRecord>(
      `SELECT * FROM match_strategic_plans
       WHERE match_id = $1 AND session = $2 AND player = $3 AND ruleset = $4 AND turn_number <= $5
       ORDER BY turn_number DESC, version DESC
       LIMIT 1`,
      [matchId, branch.session, branch.player, branch.ruleset, branch.maxTurn],
    )
  }
  return queryOne<StrategicPlanRecord>(
    `SELECT * FROM match_strategic_plans
     WHERE match_id = $1 AND session = $2 AND player = $3 AND ruleset = $4
     ORDER BY version DESC
     LIMIT 1`,
    [matchId, branch.session, branch.player, branch.ruleset],
  )
}

export async function getLatestStrategicPlanForMatch(matchId: string): Promise<StrategicPlanRecord | null> {
  return queryOne<StrategicPlanRecord>(
    `SELECT * FROM match_strategic_plans
     WHERE match_id = $1
     ORDER BY created_at DESC, version DESC
     LIMIT 1`,
    [matchId],
  )
}

export async function listStrategicPlanHistory(
  matchId: string,
  branch?: Partial<StrategicBranchKey>,
): Promise<StrategicPlanRecord[]> {
  if (branch?.session) {
    return queryAll<StrategicPlanRecord>(
      `SELECT * FROM match_strategic_plans
       WHERE match_id = $1 AND session = $2
         AND ($3::int IS NULL OR player = $3)
         AND ($4::text IS NULL OR ruleset = $4)
       ORDER BY version DESC
       LIMIT 30`,
      [matchId, branch.session, branch.player ?? null, branch.ruleset ?? null],
    )
  }
  return queryAll<StrategicPlanRecord>(
    `SELECT * FROM match_strategic_plans
     WHERE match_id = $1
     ORDER BY created_at DESC, version DESC
     LIMIT 30`,
    [matchId],
  )
}

export async function saveStrategicPlanVersion(params: {
  matchId: string
  session: string
  player: number
  ruleset: string
  turnNumber: number
  triggerReason: StrategicTriggerReason
  victoryGoal: string
  lockedByUser?: boolean
  plan: StrategicPlanDoc
  progress: StrategicProgressSnapshot
}): Promise<StrategicPlanRecord> {
  const revRow = await queryOne<{ next_version: number }>(
    `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_version
     FROM match_strategic_plans
     WHERE match_id = $1 AND session = $2 AND player = $3 AND ruleset = $4`,
    [params.matchId, params.session, params.player, params.ruleset],
  )
  const version = revRow?.next_version ?? 1
  const id = `splan-${randomUUID().slice(0, 12)}`
  const row = await queryOne<StrategicPlanRecord>(
    `INSERT INTO match_strategic_plans (
       id, match_id, session, player, ruleset, turn_number, version,
       trigger_reason, victory_goal, locked_by_user, plan_json, progress_json
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb)
     RETURNING *`,
    [
      id,
      params.matchId,
      params.session,
      params.player,
      params.ruleset,
      params.turnNumber,
      version,
      params.triggerReason,
      params.victoryGoal,
      Boolean(params.lockedByUser),
      JSON.stringify(params.plan),
      JSON.stringify(params.progress),
    ],
  )
  if (!row) throw new Error('Failed to insert match_strategic_plans row')
  return row
}

export async function updateStrategicPlanInPlace(
  id: string,
  patch: {
    plan?: StrategicPlanDoc
    progress?: StrategicProgressSnapshot
    lockedByUser?: boolean
  },
): Promise<StrategicPlanRecord | null> {
  const fields: string[] = []
  const values: unknown[] = [id]
  if (patch.plan) {
    values.push(JSON.stringify(patch.plan))
    fields.push(`plan_json = $${values.length}::jsonb`)
  }
  if (patch.progress) {
    values.push(JSON.stringify(patch.progress))
    fields.push(`progress_json = $${values.length}::jsonb`)
  }
  if (typeof patch.lockedByUser === 'boolean') {
    values.push(patch.lockedByUser)
    fields.push(`locked_by_user = $${values.length}`)
  }
  if (!fields.length) return queryOne<StrategicPlanRecord>('SELECT * FROM match_strategic_plans WHERE id = $1', [id])
  return queryOne<StrategicPlanRecord>(
    `UPDATE match_strategic_plans SET ${fields.join(', ')} WHERE id = $1 RETURNING *`,
    values,
  )
}

export async function deleteStrategicPlansForMatch(matchId: string): Promise<void> {
  await pool.query('DELETE FROM match_strategic_plans WHERE match_id = $1', [matchId])
}

export function summarizeStrategicMilestonesFromRecords(records: StrategicPlanRecord[]) {
  const latest = records[0]
  if (!latest) return null
  const prog = latest.progress_json as Partial<StrategicProgressSnapshot> | undefined
  return {
    version: latest.version,
    turn_number: latest.turn_number,
    phase_name: latest.plan_json.phase_name,
    grand_thesis: latest.plan_json.grand_thesis,
    locked_by_user: latest.locked_by_user,
    counts: prog?.counts ?? {
      active: latest.plan_json.milestones.filter((m) => m.status === 'active').length,
      paused: latest.plan_json.milestones.filter((m) => m.status === 'paused').length,
      completed: latest.plan_json.milestones.filter((m) => m.status === 'completed').length,
      abandoned: latest.plan_json.milestones.filter((m) => m.status === 'abandoned').length,
      overdue_active: 0,
    },
    milestones: prog?.milestones ?? [],
  }
}

export function extractPreviouslyCrisis(history: Frame[], world: WorldState): boolean {
  const prev = [...history]
    .reverse()
    .find(
      (f) =>
        f.world.session === world.session &&
        f.world.player === world.player &&
        f.world.host === world.host &&
        f.world.ruleset === world.ruleset &&
        f.world.turn < world.turn,
    )
  if (!prev) return false
  return prev.world.visibleHostiles.some((h) => (h.distance_to_own_city ?? 99) <= 3)
}
