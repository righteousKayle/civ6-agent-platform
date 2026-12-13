import type { RunTurnPoint } from './experiments.js'

const balanced = { science: 20, growth: 20, production: 15, culture: 15, military: 10, economy: 10, era: 10 }
const profiles: Record<string, typeof balanced> = {
  科技胜利: { ...balanced, science: 30, culture: 10, military: 5 },
  文化胜利: { ...balanced, culture: 30, science: 10, military: 5 },
  征服胜利: { ...balanced, military: 25, production: 20, growth: 15, science: 10, culture: 10 },
  外交胜利: { ...balanced, economy: 20, culture: 20, military: 5, science: 10 },
  宗教胜利: { ...balanced, economy: 25, science: 10, military: 5 },
}

export function powerProfile(goals: string[]) {
  const goal = goals[0]
  if (goal && profiles[goal] && goals.every((value) => value === goal)) {
    return { goal, weights: profiles[goal] }
  }
  return { goal: '均衡', weights: balanced }
}

// Signed relative difference keeps zero and negative net income comparable.
function relative(value: number | null, base: number | null) {
  if (value == null || base == null || !Number.isFinite(value) || !Number.isFinite(base)) return null
  const scale = Math.abs(value) + Math.abs(base)
  return scale === 0 ? 0 : (value - base) / scale
}

function mean(...values: (number | null)[]) {
  const known = values.filter((value): value is number => value != null)
  return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null
}

export function nationalPower(point: RunTurnPoint, base: RunTurnPoint, profile: ReturnType<typeof powerProfile>) {
  if (point.turn !== base.turn) return null
  const income = relative(point.goldPerTurn, base.goldPerTurn)
  const treasury = relative(point.gold, base.gold)
  const economy = profile.goal === '宗教胜利'
    ? mean(relative(point.faithPerTurn, base.faithPerTurn), mean(income, treasury))
    : mean(income, treasury)
  const dimensions = {
    science: relative(point.science, base.science),
    growth: mean(relative(point.cities, base.cities), relative(point.population, base.population)),
    production: relative(point.production, base.production),
    culture: relative(point.culture, base.culture),
    military: relative(point.military, base.military),
    economy,
    era: mean(relative(point.eraScore, base.eraScore), relative(base.goldenAgeGap, point.goldenAgeGap)),
  }
  let sum = 0
  let total = 0
  for (const key of Object.keys(dimensions) as (keyof typeof dimensions)[]) {
    const difference = dimensions[key]
    if (difference == null) continue
    const weight = profile.weights[key]
    sum += difference * weight
    total += weight
  }
  return total < 60 ? null : Math.round(500 + 500 * sum / total) / 10
}
