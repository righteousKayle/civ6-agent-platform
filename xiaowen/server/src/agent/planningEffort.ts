import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { MAX_OUTPUT_TOKENS_CAP, MIN_OUTPUT_HEADROOM_TOKENS, normalizeTokenLimits } from './llmClient.js'
import type { TurnPlanningInput } from './turnAdvisor.js'

export type AdaptiveTier = 'quiet' | 'routine' | 'continuation' | 'review' | 'important' | 'deep'
export const DEFAULT_THINKING_INTENSITY = 'adaptive'
export const ADAPTIVE_POLICY_VERSION = 5

export interface AdaptiveBudgetHistoryItem {
  callSite?: string
  adaptiveTier?: AdaptiveTier
  reasoningBudgetTokens?: number
  reasoningTokens?: number
  budgetReached?: boolean
  outputTruncated?: boolean
  runawayOutput?: boolean
  incompleteStream?: boolean
  parseFailed?: boolean
}

export const ADAPTIVE_BUDGET_LADDERS: Record<AdaptiveTier, readonly number[]> = {
  quiet:        [4096, 8192, 16384],
  routine:      [8192, 16384, 32768],
  continuation: [8192, 16384, 32768],
  review:       [8192, 16384, 32768],
  important:    [12288, 24576, 32768, 49152],
  deep:         [16384, 32768, 49152],
}

export const SCALE_UP_USAGE_RATIO = 0.85
export const SCALE_DOWN_USAGE_RATIO = 0.6
export const SCALE_DOWN_STREAK = 3

const profiles = {
  quiet:        { maxTokens: 24576, reasoningEffort: 'low',   reasoningBudgetTokens: 8192 },
  routine:      { maxTokens: 32768, reasoningEffort: 'high',  reasoningBudgetTokens: 16384 },
  continuation: { maxTokens: 32768, reasoningEffort: 'high',  reasoningBudgetTokens: 16384 },
  review:       { maxTokens: 32768, reasoningEffort: 'high',  reasoningBudgetTokens: 16384 },
  important:    { maxTokens: 49152, reasoningEffort: 'high',  reasoningBudgetTokens: 24576 },
  complex:      { maxTokens: 65536, reasoningEffort: 'high',  reasoningBudgetTokens: 32768 },
  adaptiveDeep: { maxTokens: 65536, reasoningEffort: 'xhigh', reasoningBudgetTokens: 32768 },
  fast:         { maxTokens: 32768, reasoningEffort: 'high',  reasoningBudgetTokens: 16384 },
  standard:     { maxTokens: 65536, reasoningEffort: 'high',  reasoningBudgetTokens: 32768 },
  deep:         { maxTokens: 65536, reasoningEffort: 'xhigh', reasoningBudgetTokens: 49152 },
} as const

function snapRungIndex(ladder: readonly number[], budget: number): number {
  let idx = 0
  for (let i = 0; i < ladder.length; i++) {
    if (budget >= ladder[i]) idx = i
  }
  return idx
}

/**
 * Bidirectional adaptive budget controller with fast scale-up and hysteretic scale-down.
 * `recentModelRequests` must be ordered newest-first.
 */
export function adjustAdaptiveReasoningBudget<
  T extends { maxTokens: number; reasoningEffort: 'off' | 'low' | 'high' | 'xhigh'; reasoningBudgetTokens: number },
>(
  tier: AdaptiveTier | undefined,
  baseProfile: T,
  recentModelRequests?: readonly AdaptiveBudgetHistoryItem[],
): T {
  if (!tier) {
    const limits = normalizeTokenLimits(baseProfile.maxTokens, baseProfile.reasoningBudgetTokens)
    return { ...baseProfile, maxTokens: limits.maxTokens, reasoningBudgetTokens: limits.reasoningBudgetTokens ?? baseProfile.reasoningBudgetTokens }
  }
  const ladder = ADAPTIVE_BUDGET_LADDERS[tier]
  const history = (recentModelRequests || []).filter(
    (r) => r.adaptiveTier === tier && (!r.callSite || r.callSite === 'turn_advisor'),
  )
  let adjustedBudget = baseProfile.reasoningBudgetTokens
  if (history.length > 0) {
    const latest = history[0]
    const latestBudget =
      typeof latest.reasoningBudgetTokens === 'number' && latest.reasoningBudgetTokens > 0
        ? latest.reasoningBudgetTokens
        : baseProfile.reasoningBudgetTokens
    const currentIdx = snapRungIndex(ladder, latestBudget)
    const highUtilization =
      typeof latest.reasoningTokens === 'number' &&
      Number.isFinite(latest.reasoningTokens) &&
      latestBudget > 0 &&
      latest.reasoningTokens >= latestBudget * SCALE_UP_USAGE_RATIO

    if (latest.budgetReached || highUtilization) {
      const nextRung = ladder[Math.min(ladder.length - 1, currentIdx + 1)]
      adjustedBudget = Math.max(nextRung, Math.min(ladder[ladder.length - 1], baseProfile.reasoningBudgetTokens))
    } else if (currentIdx > 0 && history.length >= SCALE_DOWN_STREAK) {
      const lowerRung = ladder[currentIdx - 1]
      const recentStreak = history.slice(0, SCALE_DOWN_STREAK)
      const canScaleDown = recentStreak.every((r) => {
        const b = r.reasoningBudgetTokens ?? 0
        const rt = r.reasoningTokens
        return (
          b > 0 &&
          snapRungIndex(ladder, b) >= currentIdx &&
          !r.budgetReached &&
          !r.outputTruncated &&
          !r.runawayOutput &&
          !r.incompleteStream &&
          !r.parseFailed &&
          typeof rt === 'number' &&
          Number.isFinite(rt) &&
          rt <= lowerRung * SCALE_DOWN_USAGE_RATIO
        )
      })
      adjustedBudget = canScaleDown ? lowerRung : ladder[currentIdx]
    } else {
      adjustedBudget = ladder[currentIdx]
    }
  }
  const desiredMax = Math.min(
    MAX_OUTPUT_TOKENS_CAP,
    Math.max(baseProfile.maxTokens, adjustedBudget + MIN_OUTPUT_HEADROOM_TOKENS),
  )
  const limits = normalizeTokenLimits(desiredMax, adjustedBudget)
  return {
    ...baseProfile,
    reasoningBudgetTokens: limits.reasoningBudgetTokens ?? adjustedBudget,
    maxTokens: limits.maxTokens,
  }
}

export function isBoundedDialogue(inspect: LiveInspectResult): boolean {
  const dialogue = inspect.dialogue
  return Boolean(dialogue?.choices.length &&
    (/^FIRST_MEET_/.test(dialogue.type) || ['DIPLOMATIC_DELEGATION', 'RESIDENT_EMBASSY'].includes(dialogue.type)) &&
    dialogue.choices.every(choice => ['WELCOME', 'REFUSE', 'EXIT'].includes(choice)))
}

export function needsFullReview(inspect: LiveInspectResult): boolean {
  return Boolean(
    inspect.combat_observed !== true ||
    inspect.visible_hostiles?.length || inspect.attack_options?.length ||
    inspect.met_civs?.some((c) => c.at_war) ||
    // Free Cities have a permanent at-war flag even before one exists on the
    // map. Any visible Free City threat is covered by visible_hostiles above.
    inspect.city_states?.some((c) => c.player_id !== 62 && c.civ_type !== 'CIVILIZATION_FREE_CITIES' && c.at_war) ||
    inspect.dialogue?.choices?.length || inspect.diplomacy_details?.some((d) => d.incoming_deal) ||
    Object.values(inspect.cities).some((c) =>
      (c.under_siege ?? 0) > 0 ||
      (c.turns_to_rebel != null && c.turns_to_rebel > 0 && c.turns_to_rebel <= 5) ||
      (c.turns_until_starvation != null && c.turns_until_starvation > 0 && c.turns_until_starvation <= 2)
    )
  )
}

export function verifiedDeferredBatch(
  phase: { sameTurnPhases: number; deferredEndTurn: boolean; pendingStepsCount: number },
  executions: readonly { status: string; player_override_detected: boolean; action_code: string }[],
): boolean {
  return (
    phase.sameTurnPhases > 0 && phase.deferredEndTurn && phase.pendingStepsCount > 0 &&
    executions.length === phase.pendingStepsCount &&
    executions.every((row) =>
      row.status === 'confirmed' && !row.player_override_detected && row.action_code !== 'end_turn'
    )
  )
}

/** A shortage matters to this batch only if there is a spending/use decision available now. */
function hasReservationDecision(params: TurnPlanningInput): boolean {
  const { inspect } = params
  return Boolean(params.strategicPlan?.resource_reservations.some((r) => {
    if (r.expired || (r.shortfall ?? 0) <= 0) return false
    const balance = r.current_balance ?? 0
    if (r.resource === 'gold' || r.resource === 'faith') {
      const affordable = Object.values(inspect.purchase_options ?? {}).some((items) =>
        items.some((item) => item.currency === r.resource && item.cost <= balance)
      )
      if (affordable) return true
      if (r.resource === 'faith') return Boolean(inspect.great_people?.some((g) => g.can_patronize_faith))
      return Boolean(
        inspect.unit_upgrades?.some((u) => u.gold_cost <= balance) ||
        inspect.great_people?.some((g) => g.can_patronize_gold) ||
        inspect.diplomacy_details?.some((d) => d.available_actions.some((a) =>
          (a === 'DIPLOMATIC_DELEGATION' && balance >= 25) ||
          (a === 'RESIDENT_EMBASSY' && balance >= 50)
        ))
      )
    }
    if (r.resource === 'builder_charge') {
      return Boolean(inspect.builder_tasks?.some((b) => b.charges > 0 &&
        (b.can_build_here.some((item) => item !== 'REPAIR') ||
          inspect.unit_actions?.[String(b.unit_id)]?.some((a) => a === 'rush_wonder' || a === 'rush_district'))
      ))
    }
    return Boolean(inspect.unit_upgrades?.length)
  }))
}

export function turnPlanningEffort(
  params: TurnPlanningInput,
  opportunities: { pending: boolean; important: boolean; complex?: boolean },
): { tier?: AdaptiveTier; profile: typeof profiles[keyof typeof profiles] } {
  const intensity = params.config.thinking_intensity || DEFAULT_THINKING_INTENSITY
  if (intensity !== 'adaptive') {
    const key = intensity === 'deep' || intensity === 'fast' ? intensity : 'standard'
    return { profile: profiles[key] }
  }

  const { inspect, learning, sameTurnContext } = params
  if (params.forceFullReview || params.userInstruction || sameTurnContext?.turnUserInstruction) {
    return { tier: 'deep', profile: profiles.deep }
  }
  const simpleContact = isBoundedDialogue(inspect)
  if (simpleContact && inspect.combat_observed === true && !inspect.visible_hostiles?.length && !inspect.attack_options?.length &&
      !inspect.met_civs?.some(c => c.at_war) && !params.riskFeedback?.length) {
    return { tier: 'routine', profile: profiles.routine }
  }
  if (
    needsFullReview(inspect) ||
    (params.riskFeedback?.length && !params.advisoryReview) ||
    learning?.memory.recentlyThreatened || learning?.memory.atRisk.length ||
    params.strategicPlan?.resumable_after_crisis?.length ||
    (sameTurnContext?.unconfirmedSteps?.some(step => step.status === 'overridden_by_player' || step.status === 'failed' || step.status === 'unresolved'))
  ) {
    return { tier: 'deep', profile: profiles.adaptiveDeep }
  }

  if (params.advisoryReview && params.riskFeedback?.length) {
    return { tier: 'review', profile: profiles.review }
  }
  if (params.blockedActions?.length || params.unsuccessfulExploreUnits?.length || (sameTurnContext && !sameTurnContext.previousBatchVerified)) {
    return { tier: 'review', profile: profiles.review }
  }
  if (opportunities.complex) return { tier: 'important', profile: profiles.complex }
  if (
    opportunities.important ||
    (opportunities.pending && learning?.commitments?.recently_overdue.some((c) => !c.stale_reason)) ||
    (opportunities.pending && learning?.commitments?.active.some((c) =>
      c.status === 'pending' && c.due_turn <= inspect.turn && !c.stale_reason
    )) ||
    params.strategicPlan?.milestones.some((m) => m.status === 'active' && m.overdue) ||
    hasReservationDecision(params)
  ) {
    return { tier: 'important', profile: profiles.important }
  }
  if (sameTurnContext?.previousBatchVerified) {
    return { tier: 'continuation', profile: profiles.continuation }
  }
  // can_end is also true while the game requires research, production or unit choices.
  if (inspect.can_end && inspect.blocker === 'NO_ENDTURN_BLOCKING' && !opportunities.pending) {
    return { tier: 'quiet', profile: profiles.quiet }
  }
  return { tier: 'routine', profile: profiles.routine }
}

export const deepPlanningProfile = profiles.deep
