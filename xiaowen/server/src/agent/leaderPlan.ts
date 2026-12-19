import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { hexDistance, type Frame, type Step } from '../learning/policy.js'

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
    reserve_last_charge: !!(active.length || choices.length || current.length) && builders.length === 1 && builders[0].charges === 1
      ? builders[0].unit_id : undefined,
    consider_new_builder: !builders.length && !Object.values(i.cities).some(c => c.production_type === 'UNIT_BUILDER'),
    guidance: '先保城和工人。安全时优先对 rush_now 用 rush_wonder；active 中的 site 是已开工奇观的真实坐标（distance 已按地图卷绕计算），工人不在该格时直接 move_unit 前往 site，到位后用 rush_wonder 加速，缺坐标勿猜。空闲城市优先比较 choices 与常规生产，值得抢建时先 set_production 再派工。每次15%，估算按单个工人从零开工，不含赶路，不能重复分配。结合地形评估解锁路线，未验证选址不算可建。尽量保留最后一次或补工，选址不符、收益低或防御紧迫时放弃并说明原因。',
  }
}

export function reviewLeaderPlan(
  plan: ReturnType<typeof leaderPlan>,
  steps: Step[],
  allowExplainedTradeoff = false,
) {
  if (!plan) return []
  const reminders: string[] = []
  for (const id of plan.rush_now) {
    if (!steps.some(s => s.action_code === 'rush_wonder' && s.parameters.unit_id === id))
      reminders.push('建造者 ' + id + ' 当前可加速奇观，请复核剩余工期与收益。')
  }
  const lastCharge = plan.reserve_last_charge != null
    ? steps.find(s => s.action_code === 'build_improvement' && s.parameters.unit_id === plan.reserve_last_charge)
    : undefined
  if (lastCharge) {
    // A last-charge comparison can be accepted in the first plan if there are
    // no currently actionable wonders and its reason explains the tradeoff.
    const reason = lastCharge.reason ?? ''
    const explained = allowExplainedTradeoff && !plan.active.length && !plan.choices.length && !plan.rush_now.length &&
      /(?:无|暂无|没有|未解锁|未发现|缺少)[^，。；]{0,12}奇观|奇观[^，。；]{0,12}(?:无合法|不可建|未解锁|无落格)/.test(reason) &&
      /粮|住房|人口|产能|生产|扩张|科技|补造|防御|安全/.test(reason)
    if (!explained) reminders.push('改良将耗尽最后一次劳动力，请比较预留给奇观或补造工人的收益。')
  }
  for (const step of steps) {
    if (step.action_code !== 'set_production' || step.parameters.item === 'UNIT_BUILDER') continue
    const options = plan.choices.filter(c => c.city_id === step.parameters.city_id && c.pair && c.percent >= 30)
    if (!options.length || plan.choices.some(c => c.item === step.parameters.item)) continue
    if (/奇观|劳力|抢建/.test(step.reason ?? '')) continue
    reminders.push('城市 ' + step.parameters.city_id + ' 有可加速至少30%的奇观，复核工人赶路与建造收益，保留其他生产时说明取舍。')
  }
  return reminders
}
