import type { TurnPlanningInput } from './turnAdvisor.js'

export interface StrategySelection {
  ids: string[]
  candidateCount: number
  mode: 'direct'
  reported: boolean
}

/** Record only strategy IDs reported by the decision model and present in its prompt. */
export function reportedTurnStrategies(
  strategies: TurnPlanningInput['strategies'],
  rawIds: unknown,
): StrategySelection | undefined {
  if (!strategies.length) return undefined
  const known = new Set(strategies.map(s => s.id))
  const ids = Array.isArray(rawIds)
    ? [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && known.has(id)))]
    : []
  return { ids, candidateCount: strategies.length, mode: 'direct', reported: Array.isArray(rawIds) }
}
