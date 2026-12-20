import { readFileSync } from 'node:fs'
import { CONFIG } from '../config.js'
import { extractJsonObject, mergeTurnContextUsage, streamLocalChatCompletion, usageToTurnContext } from './llmClient.js'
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
    const userJson = JSON.stringify({
      strategy_catalog: strategies.map(({ id, title, trigger_condition }) => ({
        id, title, description: trigger_condition || title,
      })),
      ...situation,
    })
    const baseMaxTokens = options.compact ? 24576 : 32768
    const baseBudget = options.compact ? 8192 : 16384
    let result = await complete({
      messages: [
        { role: 'system', content: skill },
        { role: 'user', content: userJson },
      ],
      maxTokens: baseMaxTokens,
      temperature: 0.2,
      reasoningEffort: 'high',
      reasoningBudgetTokens: baseBudget,
      callSite: 'strategy_selection',
      matchId: options.matchId,
      turnNumber: typeof situation.turn === 'number' ? situation.turn : undefined,
    })
    let totalElapsedMs = result.elapsed_ms
    let usage = usageToTurnContext(result.usage)

    if (result.truncated || result.incomplete_stream || result.runaway_output) {
      const runawayOrBloated = Boolean(
        result.runaway_output || (result.truncated && result.content.trim().length > 16000 && !result.budget_reached),
      )
      const retryBudget = runawayOrBloated ? 8192 : Math.min(32768, baseBudget * 2)
      const retry = await complete({
        messages: [
          { role: 'system', content: skill },
          {
            role: 'user',
            content: `${userJson}\n\n注意：上一次生成未完整结束。请精简思考，直接输出合法 JSON：{"strategy_ids":[...]}。`,
          },
        ],
        maxTokens: Math.min(65536, Math.max(baseMaxTokens, retryBudget + 16384)),
        temperature: 0.2,
        presencePenalty: runawayOrBloated ? 1.2 : 0.4,
        reasoningEffort: 'high',
        reasoningBudgetTokens: retryBudget,
        callSite: 'strategy_selection_retry',
        matchId: options.matchId,
        turnNumber: typeof situation.turn === 'number' ? situation.turn : undefined,
      })
      totalElapsedMs += retry.elapsed_ms
      usage = mergeTurnContextUsage(usage, usageToTurnContext(retry.usage))
      result = retry
    }

    const usable = !result.truncated && !result.incomplete_stream && !result.runaway_output
    const requested = usable ? extractJsonObject(result.content)?.strategy_ids : undefined
    let selection = fallback
    if (Array.isArray(requested)) {
      const ids = [...new Set(requested.filter((id): id is string => typeof id === 'string' && byId.has(id)))]
        .slice(0, maxStrategies)
      if (ids.length || !requested.length) selection = { ids, candidateCount, mode: 'selected' }
    }
    return { selection, elapsedMs: totalElapsedMs, usage }
  } catch {
    return { selection: fallback, elapsedMs: Date.now() - started }
  }
}
