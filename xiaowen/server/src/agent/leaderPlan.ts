import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { hexDistance, type Frame } from '../learning/policy.js'

// Ancient and Classical wonders by prerequisite in the Gathering Storm game data.
const unlocks: Record<string, string> = {
  TECH_ASTROLOGY: 'STONEHENGE', TECH_IRRIGATION: 'HANGING_GARDENS', TECH_MASONRY: 'PYRAMIDS',
  TECH_POTTERY: 'GREAT_BATH', TECH_WRITING: 'ETEMENANKI', TECH_ARCHERY: 'TEMPLE_ARTEMIS',
  TECH_CELESTIAL_NAVIGATION: 'GREAT_LIGHTHOUSE', TECH_SHIPBUILDING: 'COLOSSUS',
  TECH_MATHEMATICS: 'PETRA', TECH_CONSTRUCTION: 'TERRACOTTA_ARMY', TECH_IRON_WORKING: 'JEBEL_BARKAL',
  TECH_ENGINEERING: 'MACHU_PICCHU', CIVIC_MYSTICISM: 'ORACLE', CIVIC_GAMES_RECREATION: 'COLOSSEUM',
  CIVIC_RECORDED_HISTORY: 'GREAT_LIBRARY', CIVIC_THEOLOGY: 'MAHABODHI_TEMPLE',
  CIVIC_POLITICAL_PHILOSOPHY: 'APADANA', CIVIC_DEFENSIVE_TACTICS: 'HALICARNASSUS_MAUSOLEUM',
  CIVIC_MILITARY_TRAINING: 'STATUE_OF_ZEUS',
}
const eligible = new Set(Object.values(unlocks).map(name => 'BUILDING_' + name))
export type Site = { city_id: number; item: string; x: number; y: number }

export function confirmedSites(rows: Pick<Frame, 'submitted'>[]): Site[] {
  const sites = new Map<number, Site>()
  for (const row of rows) {
    for (const step of row.submitted) {
      if (step.action_code !== 'set_production' || step.status !== 'confirmed') continue
      const { city_id, item, x, y } = step.parameters
      if (typeof city_id !== 'number') continue
      sites.delete(city_id)
      if (typeof item === 'string' && eligible.has(item) && typeof x === 'number' && typeof y === 'number')
        sites.set(city_id, { city_id, item, x, y })
    }
  }
  return [...sites.values()]
}

export function leaderPlan(i: LiveInspectResult, sites: Site[] = [], unsafe: number[] = []) {
  if (i.match_meta?.leader_type !== 'LEADER_QIN') return
  const wrapWidth = i.map_info?.wrap_x ? i.map_info.width : undefined
  const liveSites = i.active_wonder_sites ?? []
  const placedItems = new Set(liveSites.map(s => s.item))
  const builders = (i.builder_tasks ?? []).filter(b => b.charges > 0 && !unsafe.includes(b.unit_id))
  const ready = builders.filter(b => (i.unit_actions?.[b.unit_id] ??
    (i.ready_unit === b.unit_id ? i.ready_unit_actions : []))?.includes('rush_wonder')).map(b => b.unit_id)
  const active = Object.entries(i.cities).flatMap(([id, c]) => {
    if (!c.production_type || !eligible.has(c.production_type)) return []
    const cid = Number(id)
    const site = liveSites.find(s => s.city_id === cid && s.item === c.production_type)
      ?? liveSites.find(s => s.item === c.production_type)
      ?? sites.find(s => s.city_id === cid && s.item === c.production_type)
    const nearest = site && [...builders].sort((a,b) => hexDistance(a,site,wrapWidth) - hexDistance(b,site,wrapWidth))[0]
    const distance = site && nearest ? hexDistance(nearest, site, wrapWidth) : undefined
    placedItems.add(c.production_type)
    return [{ city_id: cid, item: c.production_type, site, send_builder: nearest?.unit_id,
      distance, builder_on_site: distance === 0, turns_left: c.turns_left }]
  })
  const choices = (i.placement_candidates ?? []).flatMap(c => c.items.flatMap(w => {
    if (w.kind !== 'WONDER' || !eligible.has(w.item) || placedItems.has(w.item) || !w.valid_tiles.length) return []
    const pair = builders.flatMap(b => w.valid_tiles.map(tile => ({
      unit_id: b.unit_id, charges: b.charges, tile, distance: hexDistance(b, tile, wrapWidth),
    }))).sort((a,b) => a.distance - b.distance || b.charges - a.charges)[0]
    const percent = Math.min(100, (pair?.charges ?? 0) * 15)
    return [{ city_id: c.city_id, item: w.item, pair, percent, base_turns: w.turns,
      estimated_natural_turns: w.turns > 0 ? Math.ceil(w.turns * (100 - percent) / 100) : null }]
  }))
  const current = [i.research, i.civic].filter((k): k is string => !!k && !!unlocks[k])
  const possible = [...(i.available_research ?? []), ...(i.available_civics ?? [])].filter(k => unlocks[k])
  if (!active.length && !choices.length && !current.length && !possible.length && !ready.length) return
  return {
    rush_now: ready, active, choices,
    unlocks_to_check: [...new Set([...current, ...possible])].map(k => [k, 'BUILDING_' + unlocks[k]]),
  }
}
