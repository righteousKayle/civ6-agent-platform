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
  const highFlags = risks(world, advice.unit_final_actions, input.learning.memory).filter((r) => r.high)
  const feedback = formatRiskFeedback(highFlags, advice.unit_final_actions)
  if (!input.learning.memory.recentlyThreatened && !input.blockedActions?.length) {
    const plan = leaderPlan(input.inspect, input.learning.sites, input.learning.memory.atRisk)
    feedback.push(...reviewLeaderPlan(plan, advice.unit_final_actions))
  }
  if (feedback.length && !input.userInstruction && !paused()) {
    const elapsed = advice.elapsed_ms
    const prevUsage = advice.context_usage
    advice = await invokeLocalModelForTurn({
      ...enrichedInput,
      strategySelection: advice.strategy_selection,
      riskFeedback: feedback,
    })
    advice.elapsed_ms += elapsed
    const mergedUsage = mergeTurnContextUsage(prevUsage, advice.context_usage)
    if (mergedUsage) {
      advice.context_usage = mergedUsage
    }
  }
  return { advice, feedback }
}
