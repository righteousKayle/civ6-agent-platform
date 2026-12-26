import type { WorldCity, WorldState, WorldUnit } from '../domain/world.js'
import { defender } from '../learning/policy.js'
import { unitHasOngoingOrder } from '../domain/unitActivity.js'
import { distance, isCombatHostile, tile } from './planning.js'
import type { Memory } from './policy.js'

export interface Deployment {
  posts: Record<string, number>
  escorts: Record<string, number>
}
const lineUnit = (u: WorldUnit) => defender(u) && !/SCOUT|RANGER|SKIRMISHER|SPEC_OPS/.test(u.type)
const nearbyEnemies = (w: WorldState, c: WorldCity) =>
  w.visibleHostiles.filter((h) => isCombatHostile(h) && distance(w, c, h) <= 4).length
/** Give each exposed city a distinct defender before assigning spare troops to settlers. */
export function deploy(w: WorldState, m: Memory): Deployment {
  const posts: Record<string, number> = {},
    escorts: Record<string, number> = {}
  const troops = Object.values(w.units).filter(lineUnit)
  const cities = Object.values(w.cities)
    .map((city) => ({ city, pressure: nearbyEnemies(w, city) + (city.under_siege ? 10 : 0) }))
    .sort((a, b) => b.pressure - a.pressure || b.city.population - a.city.population || a.city.id - b.city.id)
  function closest(to: WorldCity | WorldUnit, previous: Record<string, number>, limit: number) {
    const cost = (g: WorldUnit) => distance(w, to, g) + g.damage / 50 - (previous[g.id] === to.id ? 1.5 : 0)
    return troops
      .filter((u) => !(u.id in posts) && !(u.id in escorts) && u.damage <= 45 && distance(w, to, u) <= limit)
      .sort((a, b) => cost(a) - cost(b) || a.id - b.id)[0]
  }
  for (const { city, pressure } of cities) {
    if (!pressure) continue
    const guard = closest(city, m.posts ?? {}, Infinity)
    if (guard) posts[guard.id] = city.id
  }
  for (const settler of Object.values(w.units).filter((u) => u.type === 'UNIT_SETTLER')) {
    const guard = closest(settler, m.escorts ?? {}, 5)
    if (guard) escorts[guard.id] = settler.id
  }
  // A lone starting warrior can scout locally. It must be able to return for the next settler.
  for (const { city, pressure } of cities) {
    if (pressure) continue
    const guard = closest(city, m.posts ?? {}, Infinity)
    if (guard) posts[guard.id] = city.id
  }
  return { posts, escorts }
}

export function postRadius(w: WorldState, city: WorldCity) {
  if (city.under_siege || nearbyEnemies(w, city)) return 1
  if (city.productionType === 'UNIT_SETTLER' && city.turnsLeft <= 4) return 2
  return w.metCivs.some((c) => c.at_war) ? 3 : 5
}

export function combatPriority(w: WorldState, m: Memory, params: Record<string, unknown>, ranged: boolean) {
  const h = w.visibleHostiles.find((t) => t.x === params.x && t.y === params.y)
  if (!h) return ranged ? 2 : 0
  const unit = w.units[String(params.unit_id)]
  const wounded = (h.damage ?? 0) / 100
  const pressure = Object.values(w.cities).some((c) => distance(w, c, h) <= 2)
  const civilians = Object.values(w.units).some((u) => /SETTLER|BUILDER/.test(u.type) && distance(w, u, h) <= 2)
  const support = Object.values(w.units).filter(
    (u) => u.id !== unit?.id && lineUnit(u) && u.damage < 50 && distance(w, h, u) <= 2,
  ).length
  const opponents = w.visibleHostiles.filter((t) => distance(w, h, t) <= 2).length
  // No blind attack into an enemy group, or abandoning a defended city to make a melee attack.
  if (!ranged && unit) {
    const post = w.cities[String(m.posts?.[unit.id])]
    if (post && distance(w, post, h) > 1 && distance(w, post, unit) <= 1) return null
    if (opponents > support + 1 && wounded < 0.65) return null
  }
  return (
    (ranged ? 3 : 1) + Number(pressure) * 3 + Number(civilians) * 2 + wounded * 1.5 + Math.min(2, support) * 0.5
  )
}

export type QueuedMove = { id: string; session: string; turn: number; unit: number; x: number; y: number }
export function trackMove(move: QueuedMove, w: WorldState) {
  const u = w.units[move.unit]
  if (w.session !== move.session || w.turn < move.turn || !u) return 'unknown'
  if (tile(u) === tile(move)) return 'arrived'
  if (w.turn > move.turn + 3 || !unitHasOngoingOrder(u.activity, u.autoExplore)) return 'unknown'
  return 'queued'
}
