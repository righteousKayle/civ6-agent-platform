import { readFileSync } from 'node:fs'
import { CONFIG } from '../config.js'
import { extractJsonObject, streamLocalChatCompletion, usageToTurnContext } from './llmClient.js'
import type { TurnPlanningInput } from './turnAdvisor.js'

const skillPath = new URL('../../skills/select-turn-strategies/SKILL.md', import.meta.url)

export interface StrategySelection {
  ids: string[]
  candidateCount: number
  mode: 'selected' | 'fallback' | 'inline'
}

export function inlineTurnStrategies(strategies: TurnPlanningInput['strategies']): StrategySelection | undefined {
  // Expand every candidate only when the complete list fits a small prompt.
  if (!strategies.length || strategies.length > Math.min(CONFIG.turnStrategyLimit, 8)) return
  if (JSON.stringify(strategies).length > 3072) return
  return { ids: strategies.map((s) => s.id), candidateCount: strategies.length, mode: 'inline' }
}

export async function chooseTurnStrategies(
  strategies: TurnPlanningInput['strategies'],
  situation: Record<string, unknown>,
  complete: typeof streamLocalChatCompletion,
  options: { compact?: boolean; matchId?: string } = {},
) {
  const maxStrategies = CONFIG.turnStrategyLimit
  const candidateCount = strategies.length
  const byId = new Map(strategies.map((strategy) => [strategy.id, strategy]))
  const fallback: StrategySelection = {
    ids: [...byId.keys()].slice(0, maxStrategies),
    candidateCount,
    mode: 'fallback',
  }
  const started = Date.now()
  try {
    const skill = readFileSync(skillPath, 'utf8')
    const result = await complete({
      messages: [
        { role: 'system', content: skill },
        {
          role: 'user',
          content: JSON.stringify({
            strategy_catalog: strategies.map(({ id, title, trigger_condition }) => ({
              id, title, description: trigger_condition || title,
            })),
            ...situation,
          }),
        },
      ],
      maxTokens: options.compact ? 8192 : 32768,
      temperature: 0.2,
      reasoningEffort: 'high',
      reasoningBudgetTokens: options.compact ? 1024 : 16384,
      callSite: 'strategy_selection',
      matchId: options.matchId,
      turnNumber: typeof situation.turn === 'number' ? situation.turn : undefined,
    })
    const requested = extractJsonObject(result.content)?.strategy_ids
    let selection = fallback
    if (Array.isArray(requested)) {
      const ids = [...new Set(requested.filter((id): id is string => typeof id === 'string' && byId.has(id)))]
        .slice(0, maxStrategies)
      if (ids.length || !requested.length) selection = { ids, candidateCount, mode: 'selected' }
    }
    return { selection, elapsedMs: result.elapsed_ms, usage: usageToTurnContext(result.usage) }
  } catch {
    return { selection: fallback, elapsedMs: Date.now() - started }
  }
}
