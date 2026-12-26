import type { WorldState, WorldCity } from '../domain/world.js'
import { hexDistance } from '../learning/policy.js'
import type { Memory, Objective } from './policy.js'
import type { Vector } from './model.js'

type Tile = { x: number; y: number }
type Threat = Tile & { seen: number; owner?: number }
export interface Agenda {
  city: number
  goal: Objective
  started: number
  due: number
  queue: string[]
  reason: string
  paused?: { goal: Objective; queue: string[]; remaining: number }
}
export interface Intelligence {
  threats: Threat[]
  observed: number
  war: number[]
  cities: number[]
  lost: number[]
  economyTurn?: number
  lastGold?: number
  uncertain: string[]
}
export interface Plan {
  agendas: Record<string, Agenda>
  reserve: number
  reserveCity?: number
  stage: 'settle' | 'develop' | 'emergency' | 'race'
  leadCity?: number
  route: Record<string, number>
}
export const tile = (t: Tile) => t.x + ':' + t.y
export const isCombatHostile = (h: { type?: string }) =>
  !/^UNIT_(BUILDER|SETTLER|TRADER|GREAT_)/.test(h.type ?? '')
export const distance = (w: WorldState, a: Tile, b: Tile) =>
  hexDistance(a, b, w.mapInfo?.wrap_x ? w.mapInfo.width : undefined)

export function intelligence(w: WorldState, m: Memory) {
  const prior = m.intel
  const ids = Object.values(w.cities).map((c) => c.id)
  const lost = prior?.cities.filter((id) => !ids.includes(id)) ?? []
  const threats: Threat[] = w.visibleHostiles.map((h) => ({ x: h.x, y: h.y, owner: h.owner, seen: w.turn }))
  // Never turn a remembered enemy into an attack target. Only movement uses stale sightings.
  for (const h of prior?.threats ?? [])
    if (w.turn - h.seen <= 3 && !threats.some((t) => tile(t) === tile(h))) threats.push(h)
  const war = w.metCivs
    .filter((c) => c.at_war)
    .map((c) => c.player_id)
    .sort((a, b) => a - b)
  const changed = !!lost.length || prior?.war.join() !== war.join() || prior?.cities.length !== ids.length
  m.intel = {
    observed: w.turn,
    threats: threats.slice(0, 96),
    war,
    cities: ids,
    lost: [...new Set([...(prior?.lost ?? []), ...lost])].slice(-16),
    economyTurn: w.economy ? w.turn : prior?.economyTurn,
    lastGold: w.economy?.gold ?? prior?.lastGold,
    uncertain: [
      ...(!w.combatObserved ? ['combat'] : []),
      ...(!w.economy ? ['economy'] : []),
      ...(!w.victoryProgress ? ['victory'] : []),
    ],
  }
  return changed
}

// Search backwards from victory milestones. Only immediately available technologies are actionable.
export function researchPaths(w: WorldState, goal: Objective) {
  const targets =
    goal === 'defence'
      ? ['TECH_ARCHERY', 'TECH_MACHINERY', 'TECH_STEEL']
      : goal === 'culture'
        ? ['TECH_PRINTING', 'TECH_RADIO', 'TECH_COMPUTERS']
        : goal === 'industry'
          ? ['TECH_APPRENTICESHIP', 'TECH_INDUSTRIALIZATION']
          : [
              'TECH_WRITING',
              'TECH_EDUCATION',
              'TECH_INDUSTRIALIZATION',
              'TECH_CHEMISTRY',
              'TECH_ROCKETRY',
              'TECH_SATELLITES',
              'TECH_NANOTECHNOLOGY',
              'TECH_SMART_MATERIALS',
              'TECH_OFFWORLD_MISSION',
            ]
  const scores: Record<string, number> = {}
  for (const target of targets) {
    const queue: [string, number][] = [[target, 0]]
    const visited = new Set<string>()
    for (let i = 0; i < queue.length && i < 512; i++) {
      const [item, depth] = queue[i]
      if (visited.has(item)) continue
      visited.add(item)
      if (w.availableResearch.includes(item)) {
        scores[item] = (scores[item] ?? 0) + 1 / (depth + 1)
        continue
      }
      for (const pre of w.techPrerequisites?.[item] ?? []) queue.push([pre, depth + 1])
    }
  }
  return scores
}

const chains: Record<Objective, string[]> = {
  science: ['DISTRICT_CAMPUS', 'BUILDING_LIBRARY', 'BUILDING_UNIVERSITY', 'BUILDING_RESEARCH_LAB'],
  industry: ['DISTRICT_INDUSTRIAL_ZONE', 'BUILDING_WORKSHOP', 'BUILDING_FACTORY'],
  culture: ['DISTRICT_THEATER', 'BUILDING_AMPHITHEATER', 'BUILDING_MUSEUM_ART', 'BUILDING_BROADCAST_CENTER'],
  growth: ['BUILDING_GRANARY', 'UNIT_BUILDER'],
  defence: ['BUILDING_WALLS', 'UNIT_ARCHER'],
  victory: [
    'DISTRICT_SPACEPORT',
    'PROJECT_LAUNCH_EARTH_SATELLITE',
    'PROJECT_LAUNCH_MOON_LANDING',
    'PROJECT_LAUNCH_MARS_BASE',
    'PROJECT_LAUNCH_EXOPLANET_EXPEDITION',
  ],
}
function owned(w: WorldState, c: WorldCity) {
  return new Set([...(w.cityBuildings?.[c.id] ?? []), ...(w.cityDistricts?.[c.id] ?? [])])
}
export function coordinate(w: WorldState, m: Memory) {
  const cities = Object.values(w.cities).sort((a, b) => b.productionYield - a.productionYield || a.id - b.id)
  const danger = (c: WorldCity) =>
    c.under_siege || w.visibleHostiles.some((h) => isCombatHostile(h) && distance(w, c, h) <= 4)
  const front = cities
    .filter(danger)
    .sort((a, b) => Number(b.under_siege ?? false) - Number(a.under_siege ?? false) || a.defense - b.defense)[0]
  const prices = front
    ? w.purchaseOptions?.[front.id]
        ?.filter((p) => p.currency === 'gold' && /^UNIT_(SLINGER|ARCHER|WARRIOR|CROSSBOWMAN)$/.test(p.item))
        .map((p) => p.cost)
    : []
  const agendas: Plan['agendas'] = {}
  for (const c of cities) {
    const previous = m.plan?.agendas[c.id]
    const needFood = (c.food_surplus ?? 0) < 0 || (c.housing != null && c.housing <= c.population)
    const goal: Objective = danger(c)
      ? 'defence'
      : needFood && m.goal !== 'victory'
        ? 'growth'
        : m.alarm
          ? (previous?.paused?.goal ?? previous?.goal ?? 'industry')
          : m.goal === 'victory' && m.preferred === 'culture'
            ? 'culture'
            : m.goal === 'victory' && c.id !== cities[0]?.id
              ? 'industry'
              : m.goal
    const completed = owned(w, c)
    const reason = danger(c)
      ? '敌军接近'
      : needFood
        ? '粮食或住房不足'
        : c.id === cities[0]?.id
          ? '主力生产城市'
          : '配合阶段目标'
    let agenda: Agenda = {
      city: c.id,
      goal,
      started: w.turn,
      due: w.turn + (danger(c) ? 5 : 20),
      queue: [...chains[goal]],
      reason,
    }
    if (previous?.goal === goal && previous.due >= w.turn) agenda = { ...previous, reason }
    else if (goal === 'defence' && previous && previous.goal !== 'defence') {
      agenda.paused = { goal: previous.goal, queue: previous.queue, remaining: Math.max(1, previous.due - w.turn) }
    } else if (previous?.paused?.goal === goal) {
      agenda.queue = previous.paused.queue
      agenda.due = w.turn + previous.paused.remaining
    }
    agenda.queue = agenda.queue.filter((item) => !completed.has(item))
    agendas[c.id] = agenda
  }
  m.plan = {
    agendas,
    reserve: prices?.length ? Math.min(...prices) : 0,
    reserveCity: front?.id,
    leadCity: cities[0]?.id,
    stage: m.alarm ? 'emergency' : m.goal === 'victory' ? 'race' : cities.length < 3 ? 'settle' : 'develop',
    route: researchPaths(w, m.goal),
  }
}

// Compare feasible production sequences over a bounded 24-turn window. Later items are
// estimates, never orders. Every actual action still needs the next live preflight.
export function sequenceBenefit(w: WorldState, c: WorldCity, item: string, x: Vector, m: Memory) {
  const goal = m.plan?.agendas[c.id]
  const options = w.productionOptions?.[c.id]
  if (!goal || !options?.length) return 0
  const turns = options.find((v) => v.item === item)?.turns
  if (turns == null || turns <= 0) return 0
  const rate = Math.max(1, c.productionYield)
  const gain = (x.industry ?? 0) * 2 + (x.growth ?? 0) * 0.5
  const remaining = Math.max(0, 24 - turns)
  let best = 0
  for (const opt of options) {
    if (opt.item === item || !opt.turns || opt.turns < 1) continue
    const next = Math.ceil((opt.turns * rate) / (rate + gain))
    const value = goal.queue.includes(opt.item) ? 1 : 0.35
    best = Math.max(best, (value * Math.max(0, remaining - next)) / 24)
  }
  return Math.min(1.5, (goal.queue.includes(item) ? remaining / 24 : 0) + best)
}

export function domainFeatures(code: string, args: Record<string, unknown>, w: WorldState, m: Memory): Vector {
  const item = String(args.promotion ?? args.item ?? '')
  const defence =
    +/DEFEN|DISCIPLINE|AGOGE|CONSCRIPTION|GARRISON|BATTLECRY|VOLLEY|VICTOR|ARCHER|WARRIOR|SLINGER|CROSSBOW|OLIGARCHY/.test(
      item,
    )
  const industry =
    +/PRODUCTION|URBAN_PLANNING|MINE|QUARRY|LUMBER_MILL|CRAFTSMANSHIP|ILKUM|INDUSTR|MAGNUS|RESOURCE_MANAGER/.test(
      item,
    )
  const growth = +/FARM|CAMP|PASTURE|FERTILITY|FEUDALISM|GRANARY|BUILDER|REPUBLIC|FOOD|HOUSING/.test(item)
  const expansion = +/SETTLER|COLONIZATION|RELIGIOUS_SETTLEMENTS|EARLY_EMPIRE/.test(item)
  const science = +/SCIENCE|NATURAL_PHILOSOPHY|RATIONALISM|EDUCATOR|PINGALA|RESEARCH|EDUCATION/.test(item)
  const culture = +/CULTURE|DRAMA|POLITICAL_PHILOSOPHY|THEATER|HUMANISM|AESTHETICS|ART|MONUMENT/.test(item)
  const gold = +/GOLD|TRADE|COINAGE|MARKET|COMMERCE|MERCHANT|TAX/.test(item)
  const base: Vector = {
    defence,
    industry,
    growth,
    expansion,
    science,
    culture,
    gold,
    threatDefence: +m.alarm * defence,
  }
  if (code === 'send_envoy') {
    const city = w.cityStates.find((c) => c.player_id === args.target_player)
    if (city) {
      base.newTile = +(city.envoys_sent === 0)
      base.science = +/SCIENT/i.test(city.category)
      base.culture = +/CULTUR/i.test(city.category)
      base.industry = +/INDUSTR/i.test(city.category)
    }
  }
  if (code === 'assign_governor') {
    const c = w.cities[String(args.city_id)]
    if (c) {
      base.growth = Math.min(1, c.population / 15)
      base.defence = +(c.under_siege || false)
      base.industry = Math.min(1, c.productionYield / 50)
    }
  }
  if (code === 'trade_route') {
    const route = w.trade?.targets.find(
      (t) => t.x === args.x && t.y === args.y && (t.unit_id == null || t.unit_id === args.unit_id),
    )
    for (const [name, n] of Object.entries(route?.yields ?? {})) {
      const key = /FOOD/i.test(name)
        ? 'growth'
        : /PRODUCTION/i.test(name)
          ? 'industry'
          : /SCIENCE/i.test(name)
            ? 'science'
            : /CULTURE/i.test(name)
              ? 'culture'
              : /GOLD/i.test(name)
                ? 'gold'
                : null
      if (key) base[key] = Math.min(1, Math.max(0, n / 12))
    }
    base.distance = Math.min(1, (route?.distance ?? 0) / 30)
  }
  if (code.endsWith('_attack')) {
    const enemy = w.visibleHostiles.find((h) => h.x === args.x && h.y === args.y)
    if (enemy) {
      base.enemyDamage = (enemy.damage ?? 0) / 100
      base.threatDefence = +Object.values(w.cities).some((c) => distance(w, enemy, c) <= 3)
    }
  }
  base.strategy = base[m.goal] ?? 0
  return base
}
