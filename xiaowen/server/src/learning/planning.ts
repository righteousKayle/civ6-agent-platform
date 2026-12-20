import { leaderPlan, reviewLeaderPlan } from '../agent/leaderPlan.js'
import { mergeTurnContextUsage } from '../agent/llmClient.js'
import { invokeLocalModelForTurn, type TurnActionStep, type TurnPlanningInput } from '../agent/turnAdvisor.js'
import type { WorldState } from '../domain/world.js'
import { risks } from './policy.js'

function formatRiskFeedback(
  flags: Array<{ rule: string; unit?: number; high: boolean; text: string }>,
  steps: TurnActionStep[],
): string[] {
  return flags.map((flag) => {
    if (flag.unit == null) return flag.text
    const step = steps.find(
      (s) => Number(s.parameters?.unit_id ?? s.unit_id) === flag.unit,
    )
    if (!step) return `[单位 ${flag.unit}] ${flag.text}`
    const coordSuffix =
      step.action_code === 'move_unit' &&
      step.parameters?.x !== undefined &&
      step.parameters?.y !== undefined
        ? ` → (${step.parameters.x}, ${step.parameters.y})`
        : ''
    return `[单位 ${flag.unit} · ${step.action_code}${coordSuffix}] ${flag.text}`
  })
}

export async function reviewedPlan(
  world: WorldState,
  input: TurnPlanningInput & { learning: NonNullable<TurnPlanningInput['learning']> },
  paused = () => false,
) {
  const enrichedInput: TurnPlanningInput = { ...input, world }
  let advice = await invokeLocalModelForTurn(enrichedInput)
  if (advice.parse_failed) return { advice, feedback: [] }
  const highFlags = risks(world, advice.unit_final_actions, input.learning.memory).filter((r) => r.high)
  const feedback = formatRiskFeedback(highFlags, advice.unit_final_actions)
  if (!input.learning.memory.recentlyThreatened && !input.blockedActions?.length) {
    const plan = leaderPlan(input.inspect, input.learning.sites, input.learning.memory.atRisk)
    feedback.push(...reviewLeaderPlan(plan, advice.unit_final_actions, input.config.thinking_intensity === 'adaptive'))
  }
  if (feedback.length && !input.userInstruction && !paused()) {
    const initialAdvice = advice
    const advisory = input.config.thinking_intensity === 'adaptive' &&
      !initialAdvice.parse_failed && Boolean(initialAdvice.adaptive_tier) &&
      initialAdvice.adaptive_tier !== 'deep' && highFlags.length === 0
    const reviewed = await invokeLocalModelForTurn({
      ...enrichedInput,
      strategySelection: initialAdvice.strategy_selection,
      riskFeedback: feedback,
      ...(advisory ? { advisoryReview: {
        turn_summary: initialAdvice.turn_summary,
        unit_final_actions: initialAdvice.unit_final_actions,
        commitments: initialAdvice.commitments,
        plan_updates: initialAdvice.plan_updates,
        defer_end_turn: initialAdvice.defer_end_turn,
        continuation_note: initialAdvice.continuation_note,
        monitored_domains: initialAdvice.monitored_domains,
        request_strategy_refresh: initialAdvice.request_strategy_refresh,
      } } : {}),
    })
    // An advisory retry cannot invalidate the earlier plan unless it actually
    // produces a valid and tactically safe replacement.
    if (advisory && (reviewed.parse_failed || risks(world, reviewed.unit_final_actions, input.learning.memory).some((r) => r.high))) {
      advice = initialAdvice
      feedback.push('局部收益复核未产生可用的安全替代方案，保留初版已通过风险检查的计划。')
    } else {
      advice = reviewed
    }
    advice.elapsed_ms = initialAdvice.elapsed_ms + reviewed.elapsed_ms
    if (initialAdvice.strategy_selection_duration_ms != null) {
      advice.strategy_selection_duration_ms = initialAdvice.strategy_selection_duration_ms +
        (reviewed.strategy_selection_duration_ms ?? 0)
    }
    const mergedUsage = mergeTurnContextUsage(initialAdvice.context_usage, reviewed.context_usage)
    if (mergedUsage) {
      advice.context_usage = mergedUsage
    }
  }
  return { advice, feedback }
}
