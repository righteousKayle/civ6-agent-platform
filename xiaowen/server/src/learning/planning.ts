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
  _paused = () => false,
) {
  const enrichedInput: TurnPlanningInput = { ...input, world }
  const advice = await invokeLocalModelForTurn(enrichedInput)
  if (advice.parse_failed) return { advice, feedback: [] }
  // Expose risk observations as informational feedback only; never force a retry
  // that overrides an explicit AI decision.
  const highFlags = risks(world, advice.unit_final_actions, input.learning.memory).filter((r) => r.high)
  const feedback = formatRiskFeedback(highFlags, advice.unit_final_actions)
  return { advice, feedback }
}
