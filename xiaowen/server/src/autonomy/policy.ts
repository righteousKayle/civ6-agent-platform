import type { WorldState } from '../domain/world.js'
import { unitAwaitingOrder } from '../domain/unitActivity.js'
import { victorySummary } from '../domain/cityHealth.js'
import { hexDistance } from '../learning/policy.js'
import { rankValue, type Model, type Vector } from './model.js'

export const objectives = ['science', 'culture', 'growth', 'defence', 'industry', 'victory'] as const
export type Objective = (typeof objectives)[number]
export interface Memory {
  goal: Objective
  review: number
  alarm: boolean
  rival?: number
  turn: number
  tried: string[]
  visited: string[]
  tasks: Record<string, { x: number; y: number; expires: number; purpose: 'settle' | 'improve' }>
}
export function initialMemory(): Memory {
  return { goal: 'growth', review: 0, alarm: false, turn: 0, tried: [], visited: [], tasks: {} }
}
export interface Choice {
  code: string
  args: Record<string, unknown>
  priority: number
  prior: number
  value: number
  x: Vector
  key: string
  task: string
}

type Tile = { x: number; y: number }
function distance(w: WorldState, a: Tile, b: Tile) {
  return hexDistance(a, b, w.mapInfo?.wrap_x ? w.mapInfo.width : undefined)
}
const tile = (p: Tile) => `${p.x}:${p.y}`
const clamp = (n: number) => Math.max(0, Math.min(1, n))

export function updateStrategy(w: WorldState, m: Memory, preferred: Objective) {
  if (m.turn !== w.turn) {
    m.tried = []
    m.turn = w.turn
    m.visited = [...new Set([...Object.values(w.units).map(tile), ...m.visited])].slice(0, 160)
    for (const [id, task] of Object.entries(m.tasks)) {
      const u = w.units[id]
      if (!u || task.expires < w.turn || tile(u) === tile(task)) delete m.tasks[id]
    }
  }
  const cities = Object.values(w.cities)
  const alarm = cities.some((c) => c.under_siege || w.visibleHostiles.some((h) => distance(w, h, c) <= 4))
  if (m.review > w.turn && m.alarm === alarm) return false
  m.review = w.turn + 5
  m.alarm = alarm
  const races = ['科技胜利', '文化胜利', '宗教胜利', '外交胜利', '征服胜利'].map((g) =>
    victorySummary(w.victoryProgress, w.player, g),
  )
  const rival = races
    .filter((r) => r.unit === 'percent' && (r.leadingRival?.score ?? 0) >= 75)
    .sort((a, b) => b.leadingRival!.score! - a.leadingRival!.score!)[0]
  m.rival = rival?.leadingRival?.player
  m.goal = alarm
    ? 'defence'
    : rival || races.some((r) => (r.ownPercent ?? 0) >= 75)
      ? 'victory'
      : cities.length < 3 && w.turn < 100
        ? 'growth'
        : preferred
  return true
}

function production(w: WorldState, m: Memory, id: number, item: string, adjacent: number): [number, Vector] {
  const city = w.cities[id]
  const opt = w.productionOptions?.[id]?.find((p) => p.item === item)
  const science = +/CAMPUS|LIBRARY|UNIVERSITY|RESEARCH_LAB/.test(item)
  const expansion = +(item === 'UNIT_SETTLER')
  const defence =
    +/^UNIT_.*(WARRIOR|ARCHER|SLINGER|SPEAR|SWORD|GUN|INFANTRY|CROSSBOW|PIKE|KNIGHT|CAVALRY|TANK)|WALLS/.test(item)
  const industry = +/INDUSTRIAL|WORKSHOP|FACTORY|POWER_PLANT|WATER_MILL/.test(item)
  const victory = +/SPACEPORT|LAUNCH_|LASER_STATION|MOON_LANDING|MARS_|EXOPLANET/.test(item)
  const growth = +/BUILDER|GRANARY|AQUEDUCT|HOUSING/.test(item)
  const culture = +/MONUMENT|THEATER|AMPHITHEATER|MUSEUM|BROADCAST/.test(item)
  const gold = +/HARBOR|COMMERCIAL|MARKET|BANK|TRADER/.test(item)
  const turns = clamp((opt?.turns ?? 12) / 40)
  const progress = clamp((opt?.progress ?? 0) / Math.max(1, opt?.cost ?? 1))
  const adjacency = clamp(adjacent / 6)
  const x: Vector = {
    expansion,
    defence,
    science,
    industry,
    growth,
    culture,
    gold,
    victory,
    threatDefence: +m.alarm * defence,
    threatExpansion: +m.alarm * expansion,
    earlyExpansion: expansion * clamp(1 - w.turn / 140),
    lateScience: science * clamp(w.turn / 150),
    adjacency,
    turns,
    progress,
  }
  x.strategy = x[m.goal] ?? 0
  const units = Object.values(w.units)
  const needSettler =
    !m.alarm &&
    city.population >= 2 &&
    Object.keys(w.cities).length < 8 &&
    !units.some((u) => u.type === 'UNIT_SETTLER') &&
    !Object.values(w.cities).some((c) => c.productionType === 'UNIT_SETTLER')
  const builders = units.filter((u) => u.type === 'UNIT_BUILDER').length
  const enoughTroops =
    units.filter((u) => !/BUILDER|SETTLER|TRADER|GREAT_|SCOUT/.test(u.type)).length >=
    Object.keys(w.cities).length + 1
  let prior =
    2 * x.strategy +
    2 * progress +
    adjacency -
    1.8 * turns +
    2.4 * science +
    2 * industry +
    1.7 * culture +
    1.6 * gold +
    10 * victory +
    defence * (m.alarm ? 9 : enoughTroops ? -1 : 2.6)
  if (expansion) prior += needSettler ? (w.turn < 120 ? 5 : 2) : -6
  if (growth) prior += item === 'UNIT_BUILDER' ? (builders === 0 ? 3 : -2) : 1.2
  if (item === 'UNIT_SCOUT' && w.turn <= 20 && !units.some((u) => u.type === item)) prior += 3.5
  if (
    item === 'UNIT_TRADER' &&
    (!w.trade || w.trade.used >= w.trade.capacity || units.some((u) => u.type === item))
  )
    prior -= 6
  return [prior, x]
}

/** Priority handles hard constraints. Learned weights only rank alternatives within a task. */
export function candidates(w: WorldState, m: Memory, model: Model): Choice[] {
  if (w.finished) return []
  const list: Choice[] = []
  const add = (
    priority: number,
    task: string,
    code: string,
    args: Record<string, unknown>,
    prior = 0,
    x: Vector = {},
  ) => {
    const key = JSON.stringify([code, args])
    if (m.tried.includes(key) || list.some((a) => a.key === key)) return
    list.push({ code, args, key, priority, task, prior, value: rankValue(model, prior, x, code), x })
  }
  const ranked = () =>
    list.sort(
      (a, b) =>
        b.priority - a.priority || a.task.localeCompare(b.task) || b.value - a.value || a.key.localeCompare(b.key),
    )
  const dlg = w.dialogue
  if (dlg?.choices.length) {
    for (const choice of ['EXIT', 'REFUSE', 'WELCOME'])
      if (dlg.choices.includes(choice)) {
        add(
          200,
          '外交回应',
          'respond_to_dialogue',
          { dialogue_id: dlg.id, statement_serial: dlg.serial, choice },
          3 - list.length,
        )
      }
    return ranked()
  }
  for (const d of w.diplomacyDetails ?? [])
    if (d.incoming_deal) {
      add(195, '外交交易', 'respond_to_deal', { target_player: d.player_id, accept: false })
    }
  if (!w.active || list.length) return ranked()
  const block = w.blocker
  if (
    [
      'ENDTURN_BLOCKING_CONSIDER_RAZE_CITY',
      'ENDTURN_BLOCKING_ARTIFACT',
      'ENDTURN_BLOCKING_SPY_CHOOSE_ESCAPE_ROUTE',
      'ENDTURN_BLOCKING_SPY_CHOOSE_DRAGNET_PRIORITY',
    ].includes(block)
  ) {
    add(194, '强制选择', 'resolve_mandatory', { blocker: block })
    return ranked()
  }
  if (w.dedications?.remaining)
    for (const c of w.dedications.choices) {
      if (!w.dedications.active.includes(c.item)) add(184, '时代奉献', 'choose_dedication', { item: c.item })
    }
  const religion = w.religion
  if (religion?.can_choose_pantheon)
    for (const item of religion.available_pantheons) add(182, '万神殿', 'choose_pantheon', { item })
  if (religion?.can_found_religion)
    for (const item of religion.available_religions ?? []) add(181, '创立宗教', 'found_religion', { item })
  if (block.includes('BELIEF'))
    for (const item of religion?.available_beliefs ?? []) add(180, '选择信条', 'add_belief', { item })
  for (const gp of w.greatPeople ?? []) {
    if (gp.can_recruit) add(179, '招募伟人', 'recruit_great_person', { individual_id: gp.individual_id })
    else if (gp.can_reject && block.includes('GREAT_PERSON'))
      add(178, '暂缓招募', 'reject_great_person', { individual_id: gp.individual_id })
  }
  for (const [slot, choices] of Object.entries(w.availablePolicies)) {
    if (w.policies[+slot] && w.policies[+slot] !== '-') continue
    for (const item of choices)
      if (!w.policies.includes(item)) {
        add(
          170,
          '政策槽' + slot,
          'set_policy_slot',
          { slot: +slot, item },
          /DISCIPLINE|URBAN_PLANNING/.test(item) ? 1 : 0,
        )
      }
  }
  if (block.includes('GOVERNMENT') && !block.includes('POLICY')) {
    for (const item of w.availableGovernments)
      if (item !== w.economy?.government) add(169, '政体', 'change_government', { item })
  }
  if (w.governors) {
    const promote = w.governors.points_available > 0 || block.includes('GOVERNOR')
    if (promote)
      for (const item of w.governors.available_to_appoint) add(169, '任命总督', 'appoint_governor', { item })
    for (const gov of w.governors.appointed) {
      if (promote)
        for (const promotion of gov.available_promotions)
          add(168, '晋升总督', 'promote_governor', { item: gov.governor_type, promotion })
      if (gov.city_id < 0)
        for (const c of Object.values(w.cities))
          if (!w.governors.appointed.some((g) => g.city_id === c.id))
            add(167, '派驻总督', 'assign_governor', { item: gov.governor_type, city_id: c.id }, c.population)
    }
  }
  if (w.economy?.envoys_available)
    for (const cs of w.cityStates)
      if (!cs.at_war) {
        add(133, '城邦使者', 'send_envoy', { target_player: cs.player_id }, cs.envoys_sent === 0 ? 2 : 0)
      }
  if (w.worldCongress?.voting_open) {
    for (const r of w.worldCongress.resolutions) {
      add(191, '议案' + r.hash, 'congress_vote', { resolution: r.hash, option: 1, target_index: 0, votes: 1 })
    }
    if (!list.some((c) => c.code === 'congress_vote')) add(190, '提交议案', 'congress_submit', {})
  }
  if (!w.research || block.endsWith('_RESEARCH'))
    for (const item of w.availableResearch) {
      const tech = w.researchDetails?.[item]
      const defence = +/ARCHERY|BRONZE_WORKING|MACHINERY|GUNPOWDER|STEEL/.test(item)
      const science = +/POTTERY|WRITING|EDUCATION|CHEMISTRY|ROCKETRY|SATELLITES/.test(item)
      const progress = tech?.boosted ? 1 : clamp((tech?.progress ?? 0) / Math.max(1, tech?.cost ?? 1))
      add(155, '科技', 'research', { item }, 2 * science + progress + defence * (m.alarm ? 6 : 1), {
        science,
        defence,
        progress,
        threatDefence: +m.alarm * defence,
      })
    }
  if (!w.civic || block.endsWith('_CIVIC'))
    for (const item of w.availableCivics) {
      add(
        154,
        '市政',
        'civic',
        { item },
        /POLITICAL_PHILOSOPHY|FOREIGN_TRADE|FEUDALISM|CRAFTSMANSHIP/.test(item) ? 1 : 0,
      )
    }
  const cities = Object.values(w.cities)
  for (const c of cities) {
    if (m.alarm && w.visibleHostiles.some((h) => distance(w, c, h) <= 3)) {
      for (const p of w.purchaseOptions?.[c.id] ?? []) {
        if (
          p.currency === 'gold' &&
          p.cost <= (w.economy?.gold ?? 0) &&
          /UNIT_(ARCHER|SLINGER|CROSSBOWMAN|WARRIOR)$/.test(p.item) &&
          !Object.values(w.units).some((u) => tile(u) === tile(c))
        ) {
          add(
            152,
            '紧急守军' + c.id,
            'purchase_item',
            { city_id: c.id, currency: p.currency, item: p.item },
            -p.cost / 100,
          )
        }
      }
    }
    if ((c.productionType || c.productionHash) && c.turnsLeft >= 0) continue
    const placements = w.placementCandidates?.find((p) => p.city_id === c.id)?.items
    const ongoing = [...(w.activeDistrictSites ?? []), ...(w.activeWonderSites ?? [])].filter(
      (v) => v.city_id === c.id,
    )
    const items = new Set([
      ...(w.availableProduction[c.id] ?? []),
      ...(placements ?? []).map((v) => v.item),
      ...ongoing.map((v) => v.item),
    ])
    for (const item of items) {
      const site = placements?.find((p) => p.item === item)
      const best = site?.valid_tiles.slice().sort((a, b) => (b.adjacency ?? 0) - (a.adjacency ?? 0))[0]
      const current = ongoing.find((v) => v.item === item)
      const place = current ?? best
      if ((site || item.startsWith('DISTRICT_')) && !place) continue
      const [prior, x] = production(w, m, c.id, item, best?.adjacency ?? 0)
      add(
        150,
        '生产' + c.id,
        'set_production',
        { city_id: c.id, item, ...(place ? { x: place.x, y: place.y } : {}) },
        prior + (current ? 3 : 0),
        x,
      )
    }
  }
  for (const a of w.attackOptions) {
    const ranged = a.action === 'ranged_attack' || a.action === 'city_ranged_attack' || a.action === 'air_attack'
    const unit = w.units[String(a.parameters.unit_id)]
    if (!ranged && (!unit || unit.damage > 35 || /SETTLER|BUILDER|SCOUT/.test(unit.type))) continue
    add(ranged ? 164 : 140, '作战', a.action, a.parameters, ranged ? 3 : 1, {
      combat: 1,
      health: unit ? 1 - unit.damage / 100 : 1,
    })
  }
  const ready = w.readyUnit
  const units =
    ready != null && w.units[ready]
      ? [w.units[ready]]
      : Object.values(w.units).filter((u) => u.moves > 0 && unitAwaitingOrder(u.activity, u.autoExplore))
  for (const unit of units) {
    const id = unit.id
    const p = { unit_id: id }
    const actions = w.unitActions?.[id] ?? (id === ready ? w.readyUnitActions : [])
    const task = '单位' + id
    const promotion = w.unitPromotions?.find((u) => u.unit_id === id)
    for (const item of promotion?.available_promotions ?? []) add(158, task, 'promote_unit', { ...p, item })
    const settler = unit.type === 'UNIT_SETTLER'
    const civilian = settler || /BUILDER|GREAT_|TRADER|MISSIONARY/.test(unit.type)
    if (settler && actions.includes('found_city')) add(165, task, 'found_city', p)
    if (actions.includes('heal_unit') && unit.damage > 45) add(143, task, 'heal_unit', p)
    const builder = w.builderTasks.find((b) => b.unit_id === id)
    for (const item of builder?.can_build_here ?? [])
      add(142, task, 'build_improvement', { ...p, item }, 1, { industry: 1 })
    if (unit.type.startsWith('UNIT_GREAT_')) add(139, task, 'activate_great_person', p)
    const upgrade = w.unitUpgrades?.find((u) => u.unit_id === id)
    if (upgrade && m.alarm && upgrade.gold_cost <= (w.economy?.gold ?? 0)) add(144, task, 'upgrade_unit', p)
    const spy = w.spyTasks?.find((s) => s.unit_id === id)
    if (spy) {
      for (const item of spy.missions) add(139, task, 'spy_mission', { ...p, item, x: spy.x, y: spy.y })
      for (const t of spy.travel_targets)
        add(138, task, 'spy_travel', { ...p, x: t.x, y: t.y }, t.owner === m.rival ? 3 : 0)
    }
    if (unit.type === 'UNIT_TRADER')
      for (const target of w.trade?.targets ?? []) {
        if (target.legal === false || (target.unit_id != null && target.unit_id !== id)) continue
        const value = Object.values(target.yields ?? {}).reduce((s, n) => s + n, 0)
        add(137, task, 'trade_route', { ...p, x: target.x, y: target.y }, value, { gold: clamp(value / 20) })
      }
    for (const target of religion?.spread_targets ?? [])
      if (target.unit_id === id) add(137, task, 'spread_religion', { ...p, x: target.x, y: target.y })
    const moves = w.unitMoveOptions?.[id] ?? []
    const sites = (w.settlerSites ?? []).filter((s) => s.unit_id === id)
    const destination = settler
      ? sites.sort(
          (a, b) =>
            +b.fresh_water * 4 +
            (b.ring1_prod ?? 0) -
            b.distance -
            (+a.fresh_water * 4 + (a.ring1_prod ?? 0) - a.distance),
        )[0]
      : builder
        ? builder.nearby_targets.slice().sort((a, b) => a.distance - b.distance)[0]
        : undefined
    const existing = m.tasks[id]
    const available = settler ? sites : builder?.nearby_targets
    if (existing && !available?.some((t) => tile(t) === tile(existing))) delete m.tasks[id]
    if (destination && !m.tasks[id])
      m.tasks[id] = {
        x: destination.x,
        y: destination.y,
        purpose: settler ? 'settle' : 'improve',
        expires: w.turn + Math.max(3, destination.distance * 2),
      }
    const goal =
      m.alarm && !civilian
        ? cities.find((c) => w.visibleHostiles.some((h) => distance(w, c, h) <= 4))
        : m.tasks[id]
    for (const pos of moves) {
      if (tile(pos) === tile(unit)) continue
      const danger = +w.visibleHostiles.some((h) => distance(w, h, pos) <= 2)
      if (civilian && (danger || !w.combatObserved)) continue
      const advance = goal ? Math.sign(distance(w, unit, goal) - distance(w, pos, goal)) : 0
      const newTile = +!m.visited.includes(tile(pos))
      const args = { ...p, x: pos.x, y: pos.y }
      add(120, task, 'move_unit', args, 3 * advance + newTile - 2 * danger, {
        danger,
        newTile,
        distance: advance,
        health: 1 - unit.damage / 100,
      })
    }
    for (const code of ['fortify_unit', 'skip_unit', 'sleep_unit'])
      if (actions.includes(code) || (code === 'skip_unit' && id === ready)) {
        add(
          120,
          task,
          code,
          p,
          code === 'fortify_unit' && m.alarm && !civilian ? 1.5 : code === 'skip_unit' ? -1 : -2,
        )
      }
  }
  if (w.canEnd && ['NO_ENDTURN_BLOCKING', 'NONE', 'ENDTURN_BLOCKING_NONE', '-1'].includes(block))
    add(1, '结束回合', 'end_turn', {})
  return ranked()
}
