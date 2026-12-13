import type { LiveGameStateResult, LiveInspectResult } from '../bridge/mcpClient.js'

export function describeUnitProgression(state: LiveGameStateResult, inspect: LiveInspectResult) {
  const completed = state.game.latest?.tech?.completed
  const available = new Set(inspect.available_research)
  const prerequisites = inspect.tech_prerequisites || {}
  const upgrades = new Map(inspect.unit_upgrades?.map((entry) => [entry.unit_id, entry]))
  const promotions = new Map(inspect.unit_promotions?.map((entry) => [entry.unit_id, entry.available_promotions]))
  const visited = new Set<string>()

  function researchOptions(tech: string): string[] {
    if (visited.has(tech) || completed?.includes(tech)) return []
    visited.add(tech)
    return available.has(tech) ? [tech] : (prerequisites[tech] || []).flatMap(researchOptions)
  }

  return Object.entries(inspect.units).flatMap(([id, unit]) => {
    const unitId = Number(id)
    const upgrade = upgrades.get(unitId)
    const route = state.game.latest?.unit_upgrades?.[id]
    const experience = inspect.unit_experience?.[id]
    const promotionChoices = promotions.get(unitId)
    if (!upgrade && !route && !experience && !promotionChoices) return []
    visited.clear()
    return [{
      unit_id: unitId,
      unit_type: unit.type,
      x: unit.x,
      y: unit.y,
      moves: unit.moves,
      experience,
      promotion_choices: inspect.unit_promotions ? promotionChoices || [] : undefined,
      upgrade: upgrade || route ? {
        to_type: upgrade?.to_type ?? route?.to_type,
        can_upgrade_now: inspect.unit_upgrades ? Boolean(upgrade) : undefined,
        gold_cost: upgrade?.gold_cost,
        in_territory: route?.in_territory,
        required_tech: route?.tech,
        tech_completed: route?.tech && completed ? completed.includes(route.tech) : undefined,
        research_options: route?.tech ? researchOptions(route.tech) : [],
        strategic_cost: route?.strategic,
        missing_resources: Object.entries(route?.strategic || {}).flatMap(([resource, required]) => {
          const amount = inspect.strategic_resources?.[resource]?.amount ??
            (resource === 'RESOURCE_IRON' ? inspect.economy?.iron : undefined) ??
            (resource === 'RESOURCE_HORSES' ? inspect.economy?.horses : undefined)
          return amount != null && amount < required ? [{ resource, amount, required }] : []
        }),
      } : undefined,
    }]
  })
}
