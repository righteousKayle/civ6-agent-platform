import type { RunTurnPoint } from './experiments.js'

const balanced = {
  science: 15, growth: 15, production: 15, culture: 10, military: 10,
  economy: 10, era: 5, cityHealth: 10, diplomacy: 5, religion: 5,
}
const profiles: Record<string, typeof balanced> = {
  科技胜利: { ...balanced, science: 25, growth: 15, production: 20, culture: 10, military: 5, economy: 10, era: 3, cityHealth: 8, diplomacy: 2, religion: 2 },
  文化胜利: { ...balanced, science: 10, growth: 15, production: 10, culture: 25, military: 5, economy: 10, era: 5, cityHealth: 10, diplomacy: 5, religion: 5 },
  征服胜利: { ...balanced, science: 15, growth: 10, production: 20, culture: 5, military: 25, economy: 10, era: 3, cityHealth: 5, diplomacy: 5, religion: 2 },
  外交胜利: { ...balanced, science: 10, growth: 10, production: 10, culture: 15, military: 5, economy: 15, era: 5, cityHealth: 10, diplomacy: 15, religion: 5 },
  宗教胜利: { ...balanced, science: 5, growth: 15, production: 10, culture: 10, military: 5, economy: 10, era: 5, cityHealth: 10, diplomacy: 5, religion: 25 },
}

export function powerProfile(goals: string[]) {
  const goal = goals[0]
  if (goal && profiles[goal] && goals.every(value => value === goal)) return { goal, weights: profiles[goal] }
  return { goal: '均衡', weights: balanced }
}

function relative(value: number | null | undefined, base: number | null | undefined, floor = 1) {
  if (value == null || base == null || !Number.isFinite(value) || !Number.isFinite(base)) return null
  return (value - base) / Math.max(floor, Math.abs(value) + Math.abs(base))
}

function completeMean(...values: (number | null)[]) {
  return values.every((value): value is number => value != null)
    ? values.reduce((sum, value) => sum + value, 0) / values.length : null
}

function healthyShare(point: RunTurnPoint) {
  const h = point.cityHealth
  if (!h || !h.total) return null
  const flags = [h.housingLimited, h.amenityDeficit, h.starving, h.loyaltyRisk]
  // Partial coverage is visible separately. Do not give a full dimension weight for one probe.
  if (flags.some(flag => flag.known !== h.total || flag.count == null)) return null
  return 1 - flags.reduce((n, flag) => n + flag.count!, 0) / (h.total * flags.length)
}

export function nationalPowerBreakdown(point: RunTurnPoint, base: RunTurnPoint, profile: ReturnType<typeof powerProfile>) {
  const hasStrength=point.militaryStrength!=null&&base.militaryStrength!=null
  const dimensions = {
    science: relative(point.science, base.science, 4),
    growth: completeMean(relative(point.cities, base.cities, 2), relative(point.population, base.population, 4)),
    production: relative(point.production, base.production, 5),
    culture: relative(point.culture, base.culture, 4),
    military: hasStrength ? relative(point.militaryStrength,base.militaryStrength,20) : relative(point.military,base.military,2),
    economy: completeMean(relative(point.goldPerTurn, base.goldPerTurn, 5), relative(point.gold, base.gold, 40)),
    era: completeMean(relative(point.eraScore, base.eraScore, 10), relative(base.goldenAgeGap, point.goldenAgeGap, 10)),
    cityHealth: relative(healthyShare(point), healthyShare(base), 1),
    diplomacy: relative(point.diplomaticInfluence, base.diplomaticInfluence, 2),
    religion: relative(point.faithPerTurn, base.faithPerTurn, 4),
  }
  let sum = 0
  let coverage = 0
  for (const key of Object.keys(dimensions) as (keyof typeof dimensions)[]) {
    const difference = dimensions[key]
    if (difference == null) continue
    const weight = profile.weights[key]
    sum += difference * weight
    coverage += weight
  }
  return {
    dimensions, coverage,
    score: point.turn !== base.turn || coverage < 60 ? null : Math.round(500 + 500 * sum / coverage) / 10,
  }
}

export function nationalPower(point: RunTurnPoint, base: RunTurnPoint, profile: ReturnType<typeof powerProfile>) {
  return nationalPowerBreakdown(point, base, profile).score
}
