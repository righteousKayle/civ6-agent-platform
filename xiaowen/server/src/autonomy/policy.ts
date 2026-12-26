import { phaseAt, planBonus, type Program } from './strategy.js'
import type { WorldState } from '../domain/world.js'
import { deploy, postRadius, combatPriority } from './tactics.js'
import { unitAwaitingOrder, unitHasOngoingOrder } from '../domain/unitActivity.js'
import { victorySummary } from '../domain/cityHealth.js'
import {
  coordinate,
  distance,
  isCombatHostile,
  tile,
  intelligence,
  sequenceBenefit,
  domainFeatures,
  type Intelligence,
  type Plan,
} from './planning.js'
import { rankValue, type Model, type Vector } from './model.js'

export const trainable = new Set([
  'strategy',
  'set_production',
  'research',
  'move_unit',
  'civic',
  'set_policy_slot',
  'change_government',
  'appoint_governor',
  'promote_governor',
  'assign_governor',
  'send_envoy',
  'choose_pantheon',
  'choose_dedication',
  'build_improvement',
  'promote_unit',
  'trade_route',
  'ranged_attack',
  'melee_attack',
  'city_ranged_attack',
  'air_attack',
])
export const objectives = ['science', 'culture', 'growth', 'defence', 'industry', 'victory'] as const
export type Objective = (typeof objectives)[number]
export interface Memory {
  program?: Program
  programReview?: number
  intel?: Intelligence
  plan?: Plan
  preferred?: Objective
  goal: Objective
  review: number
  alarm: boolean
  rival?: number
  turn: number
  tried: string[]
  visited: string[]
  contacts?: Record<string, number>
  tracks?: Record<string, string[]>
  posts?: Record<string, number>
  escorts?: Record<string, number>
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

const clamp = (n: number) => Math.max(0, Math.min(1, n))

export function updateStrategy(w: WorldState, m: Memory, preferred: Objective) {
  if (m.turn !== w.turn) {
    m.tried = []
    m.turn = w.turn
    m.visited = [...new Set([...Object.values(w.units).map(tile), ...m.visited])].slice(0, 160)
    for (const [id, task] of Object.entries(m.tasks)) {
      const u = w.units[id]
      if (!u || (task.expires < w.turn && tile(u) !== tile(task))) delete m.tasks[id]
    }
  }
  // Keep a short per-unit trail. A unit may cross several tiles in the same turn.
  m.tracks ??= {}
  for (const id of Object.keys(m.tracks)) if (!w.units[id]) delete m.tracks[id]
  for (const u of Object.values(w.units)) {
    const path = m.tracks[u.id] ?? []
    if (path[0] !== tile(u)) m.tracks[u.id] = [tile(u), ...path.slice(0, 7)]
  }
  const deployment = deploy(w, m)
  m.escorts = deployment.escorts
  m.posts = deployment.posts
  const changed = intelligence(w, m)
  m.preferred = preferred
  const cities = Object.values(w.cities)
  const alarm = cities.some(
    (c) => c.under_siege || w.visibleHostiles.some((h) => isCombatHostile(h) && distance(w, h, c) <= 4),
  )
  if (!changed && m.review > w.turn && m.alarm === alarm) {
    coordinate(w, m)
    return false
  }
  m.review = w.turn + 5
  m.alarm = alarm
  if (alarm) {
    delete m.program
    delete m.programReview
  }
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
  coordinate(w, m)
  return true
}

function production(w: WorldState, m: Memory, id: number, item: string, adjacent: number): [number, Vector] {
  const city = w.cities[id]
  const opt = w.productionOptions?.[id]?.find((p) => p.item === item)
  const repeatableProject = item.startsWith('PROJECT_ENHANCE_DISTRICT_')
  const science = +(!repeatableProject && /CAMPUS|LIBRARY|UNIVERSITY|RESEARCH_LAB/.test(item))
  const expansion = +(item === 'UNIT_SETTLER')
  const defence =
    +/^UNIT_.*(WARRIOR|ARCHER|SLINGER|SPEAR|SWORD|GUN|INFANTRY|CROSSBOW|PIKE|KNIGHT|CAVALRY|TANK)|WALLS/.test(item)
  const industry = +(!repeatableProject && /INDUSTRIAL|WORKSHOP|FACTORY|POWER_PLANT|WATER_MILL/.test(item))
  const victory = +/SPACEPORT|LAUNCH_|LASER_STATION|MOON_LANDING|MARS_|EXOPLANET/.test(item)
  const growth = +/BUILDER|GRANARY|AQUEDUCT|HOUSING/.test(item)
  const culture = +(!repeatableProject && /MONUMENT|THEATER|AMPHITHEATER|MUSEUM|BROADCAST/.test(item))
  const gold = +(!repeatableProject && /HARBOR|COMMERCIAL|MARKET|BANK|TRADER/.test(item))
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
  const combatUnits = units.filter((u) => !/BUILDER|SETTLER|TRADER|GREAT_|SCOUT/.test(u.type)).length
  const enoughTroops = combatUnits >= Object.keys(w.cities).length + 1
  const surplusTroops = combatUnits >= Math.max(6, Object.keys(w.cities).length * 2 + 2)
  const defenceWeight = m.alarm ? (item.startsWith('UNIT_') && surplusTroops ? 1 : 9) : enoughTroops ? -1 : 2.6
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
    defence * defenceWeight
  if (expansion) prior += needSettler ? (w.turn < 120 ? 5 : 2) : -6
  if (repeatableProject) prior -= 2.5
  if (defence && item.startsWith('UNIT_') && surplusTroops) prior -= m.alarm ? 6 : 4
  const localTroops = units.filter(
    (u) => !/BUILDER|SETTLER|TRADER|GREAT_|SCOUT/.test(u.type) && distance(w, u, city) <= 1,
  ).length
  if (defence && item.startsWith('UNIT_') && localTroops >= 4) prior -= 4
  const gpt = w.economy?.gold_per_turn ?? 0
  if (gold && gpt < 2) prior += gpt < 0 ? 3.5 : 2
  if (!m.alarm && gpt < 0 && defence && item.startsWith('UNIT_')) prior -= 3
  const spaceports = Object.values(w.cities).filter(
    (c) =>
      c.productionType === 'DISTRICT_SPACEPORT' ||
      (w.cityDistricts?.[c.id] ?? []).includes('DISTRICT_SPACEPORT') ||
      (w.activeDistrictSites ?? []).some((d) => d.city_id === c.id && d.item === 'DISTRICT_SPACEPORT'),
  ).length
  if (item === 'DISTRICT_SPACEPORT' && (spaceports >= 2 || (spaceports >= 1 && id !== m.plan?.leadCity))) prior -= 9
  if (/^PROJECT_(LAUNCH_|EXOPLANET|TERRESTRIAL_LASER|LAGRANGE_LASER)/.test(item)) prior += 2
  if (growth) prior += item === 'UNIT_BUILDER' ? (builders === 0 ? 3 : -2) : 1.2
  const scouts = units.filter((u) => u.type === 'UNIT_SCOUT').length
  if (item === 'UNIT_SCOUT') prior += w.turn <= 20 && scouts === 0 ? 3.5 : scouts >= 1 || w.turn > 35 ? -6 : 0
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
    if (trainable.has(code) && !['set_production', 'research', 'move_unit'].includes(code)) {
      const fx = domainFeatures(code, args, w, m)
      x = { ...fx, ...x }
      prior += (fx.strategy ?? 0) * 1.1 + (fx.threatDefence ?? 0) * 1.6 + (fx.enemyDamage ?? 0) * 2
    }
    prior += planBonus(phaseAt(m, w.turn), code, x)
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
      'ENDTURN_BLOCKING_CONSIDER_DISLOYAL_CITY',
      'ENDTURN_BLOCKING_EMERGENCY_NEEDS_ATTENTION',
      'ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK',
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
  const slots = Object.entries(w.availablePolicies).filter(([k]) => !w.policies[+k] || w.policies[+k] === '-')
  const coverage = slotCoverage(slots, w.policies)
  for (const [slot, choices] of slots) {
    if (w.policies[+slot] && w.policies[+slot] !== '-') continue
    for (const item of choices)
      if (!w.policies.includes(item) && 1 + slotCoverage(slots, w.policies, slot, item) >= coverage) {
        add(
          170,
          '政策槽' + slot,
          'set_policy_slot',
          { slot: +slot, item },
          /DISCIPLINE|URBAN_PLANNING/.test(item) ? 1 : 0,
        )
      }
  }
  if (
    block.includes('GOVERNMENT') &&
    !block.includes('POLICY') &&
    !m.tried.some((k) => k.startsWith('["change_government"'))
  ) {
    for (const item of w.availableGovernments)
      if (item !== w.economy?.government) add(169, '政体', 'change_government', { item })
  }
  if (w.governors) {
    const promote = w.governors.points_available > 0 || block.includes('GOVERNOR')
    if (promote)
      for (const item of w.governors.available_to_appoint) {
        // Some rulesets enumerate undiscovered societies alongside ordinary governors.
        const priority =
          m.alarm && item === 'GOVERNOR_THE_DEFENDER'
            ? 5
            : item === 'GOVERNOR_THE_EDUCATOR' && m.preferred === 'science'
              ? 2
              : item === 'GOVERNOR_THE_RESOURCE_MANAGER' && m.goal === 'growth'
                ? 1.5
                : 0
        if (!/OWLS_OF_MINERVA|HERMETIC_ORDER|VOIDSINGERS|SANGUINE_PACT/.test(item))
          add(169, '任命总督', 'appoint_governor', { item }, priority)
      }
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
  if (block === 'ENDTURN_BLOCKING_GOVERNOR_APPOINTMENT') {
    return ranked().filter((v) => v.code === 'appoint_governor' || v.code === 'promote_governor')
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
  if (block === 'ENDTURN_BLOCKING_WORLD_CONGRESS_SESSION')
    return ranked().filter((v) => v.code.startsWith('congress_'))
  if (!w.research || block.endsWith('_RESEARCH'))
    for (const item of w.availableResearch) {
      const tech = w.researchDetails?.[item]
      const defence = +/ARCHERY|BRONZE_WORKING|MACHINERY|GUNPOWDER|STEEL/.test(item)
      const science = +/POTTERY|WRITING|EDUCATION|INDUSTRIALIZATION|CHEMISTRY|ROCKETRY|SATELLITES|NANOTECHNOLOGY|SMART_MATERIALS|OFFWORLD_MISSION/.test(item)
      const progress = tech?.boosted ? 1 : clamp((tech?.progress ?? 0) / Math.max(1, tech?.cost ?? 1))
      add(
        155,
        '科技',
        'research',
        { item },
        2 * science + progress + defence * (m.alarm ? 6 : 1) + Math.min(2, m.plan?.route[item] ?? 0),
        {
          science,
          defence,
          progress,
          threatDefence: +m.alarm * defence,
        },
      )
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
  // Only initiate offers explicitly available in this observation. Never initiate war.
  if (!m.tried.some((k) => k.startsWith('["open_diplomacy"') || k.startsWith('["propose_exchange"'))) {
    for (const d of w.diplomacyDetails ?? []) {
      const target = d.player_id
      const civ = w.metCivs.find((c) => c.player_id === target)
      if (!civ || d.pending_deal || (m.contacts?.[target] ?? 0) > w.turn) continue
      if (civ.at_war) {
        if (m.alarm && d.available_actions.includes('MAKE_PEACE'))
          add(132, '议和', 'open_diplomacy', { target_player: target, interaction: 'MAKE_PEACE' })
        continue
      }
      if (m.rival === target || m.alarm) continue
      if (!d.is_friend && civ.relationship > 0 && d.available_actions.includes('DECLARE_FRIEND')) {
        add(
          131,
          '友好宣言',
          'open_diplomacy',
          { target_player: target, interaction: 'DECLARE_FRIEND' },
          civ.relationship,
        )
      }
      if (!d.available_actions.includes('MAKE_DEAL') || !w.luxuryResources || !d.luxury_resources) continue
      const give = d.our_tradeable_resources?.find(
        (r) =>
          r.kind === 'LUXURY' &&
          r.max_amount >= 1 &&
          (r.duration ?? 0) > 0 &&
          (w.extraLuxuries?.[r.item] ?? 0) > 0 &&
          w.luxuryResources![r.item] >= 2 &&
          !d.luxury_resources![r.item],
      )
      const take = d.tradeable_resources?.find(
        (r) =>
          r.kind === 'LUXURY' &&
          r.max_amount >= 1 &&
          r.duration === give?.duration &&
          d.luxury_resources![r.item] >= 2 &&
          !w.luxuryResources![r.item],
      )
      if (give && take)
        add(130, '交换多余奢侈品', 'propose_exchange', {
          target_player: target,
          offer: give.item,
          offer_amount: 1,
          offer_duration: give.duration,
          request: take.item,
          request_amount: 1,
          request_duration: take.duration,
        })
    }
  }
  const cities = Object.values(w.cities)
  for (const c of cities) {
    if (
      !m.alarm &&
      w.economy &&
      w.economy.gold_per_turn >= 0 &&
      !m.tried.some((k) => k.startsWith('["purchase_plot"'))
    ) {
      for (const plot of w.cityTiles?.[c.id]?.purchasable_plots ?? []) {
        const resource = w.revealedMapResources?.find((r) => r.owner === -1 && tile(r) === tile(plot))
        if (
          !resource ||
          plot.cost <= 0 ||
          plot.cost > Math.min(w.economy.gold / 4, w.economy.gold - (m.plan?.reserve ?? 0) - 100)
        )
          continue
        const missing =
          resource.kind === 'LUXURY'
            ? w.luxuryResources && !w.luxuryResources[resource.code]
            : resource.kind === 'STRATEGIC' &&
              w.strategicResources &&
              !w.strategicResources[resource.code]?.per_turn
        if (missing)
          add(129, '资源地块', 'purchase_plot', { city_id: c.id, x: plot.x, y: plot.y }, -plot.cost / 100)
      }
    }
    if (m.alarm && w.visibleHostiles.some((h) => distance(w, c, h) <= 3)) {
      for (const p of w.purchaseOptions?.[c.id] ?? []) {
        if (
          p.currency === 'gold' &&
          p.cost <= (w.economy?.gold ?? 0) - (m.plan?.reserveCity === c.id ? 0 : (m.plan?.reserve ?? 0)) &&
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
        prior + (current ? 3 : 0) + sequenceBenefit(w, c, item, x, m),
        x,
      )
    }
  }
  for (const a of w.attackOptions) {
    const ranged = a.action === 'ranged_attack' || a.action === 'city_ranged_attack' || a.action === 'air_attack'
    const unit = w.units[String(a.parameters.unit_id)]
    if (!ranged && (!unit || unit.damage > 35 || /SETTLER|BUILDER|SCOUT/.test(unit.type))) continue
    const targetPriority = combatPriority(w, m, a.parameters, ranged)
    if (targetPriority === null) continue
    add(
      ranged ? 164 : 140,
      '作战' + (a.parameters.unit_id ?? '城市' + a.parameters.city_id),
      a.action,
      a.parameters,
      targetPriority,
      {
        combat: 1,
        health: unit ? 1 - unit.damage / 100 : 1,
      },
    )
  }
  const stacked = block === 'ENDTURN_BLOCKING_STACKED_UNITS'
  const ready = w.readyUnit
  const units =
    !stacked && ready != null && w.units[ready]
      ? [w.units[ready]]
      : Object.values(w.units).filter((u) => u.moves > 0 && unitAwaitingOrder(u.activity, u.autoExplore))
  for (const unit of units) {
    if (!stacked && unitHasOngoingOrder(unit.activity, unit.autoExplore)) continue
    const id = unit.id
    const p = { unit_id: id }
    const actions = w.unitActions?.[id] ?? (id === ready ? w.readyUnitActions : [])
    const task = '单位' + id
    const promotion = w.unitPromotions?.find((u) => u.unit_id === id)
    for (const item of promotion?.available_promotions ?? []) add(158, task, 'promote_unit', { ...p, item })
    const settler = unit.type === 'UNIT_SETTLER'
    const civilian = settler || /BUILDER|GREAT_|TRADER|MISSIONARY/.test(unit.type)
    if (actions.includes('repair_improvement')) add(145, task, 'repair_improvement', p)
    for (const action of ['rush_district', 'rush_wonder']) if (actions.includes(action)) add(141, task, action, p)
    if (
      actions.includes('heal_unit') &&
      unit.damage > 45 &&
      !w.visibleHostiles.some((h) => distance(w, h, unit) <= 2)
    )
      add(143, task, 'heal_unit', p)
    const builder = w.builderTasks.find((b) => b.unit_id === id)
    for (const item of builder?.can_build_here ?? []) {
      if (item === 'REPAIR') add(145, task, 'repair_improvement', p)
      else add(142, task, 'build_improvement', { ...p, item }, 1)
    }
    if (unit.type.startsWith('UNIT_GREAT_') && actions.includes('activate_great_person'))
      add(159, task, 'activate_great_person', p)
    const upgrade = w.unitUpgrades?.find((u) => u.unit_id === id)
    const upgradeBuffer = m.alarm ? 0 : 120
    const fiscalOk = m.alarm || (w.economy?.gold_per_turn ?? 0) >= -2
    if (
      upgrade &&
      fiscalOk &&
      upgrade.gold_cost <= (w.economy?.gold ?? 0) - (m.plan?.reserve ?? 0) - upgradeBuffer
    )
      add(m.alarm ? 144 : 142, task, 'upgrade_unit', p, Math.max(0, 3 - upgrade.gold_cost / 100))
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
        add(137, task, 'trade_route', { ...p, x: target.x, y: target.y }, value / 4)
      }
    for (const target of religion?.spread_targets ?? [])
      if (target.unit_id === id) add(137, task, 'spread_religion', { ...p, x: target.x, y: target.y })
    const moves = w.unitMoveOptions?.[id] ?? []
    const sites = (w.settlerSites ?? []).filter((s) => s.unit_id === id)
    const reserved = new Set(
      Object.entries(m.tasks)
        .filter(([other]) => Number(other) !== id)
        .map(([, t]) => tile(t)),
    )
    const free = (t: { x: number; y: number }) =>
      !reserved.has(tile(t)) && !w.visibleHostiles.some((h) => distance(w, h, t) <= 2)
    const destination = settler
      ? sites
          .filter(free)
          .sort(
            (a, b) =>
              +b.fresh_water * 4 +
              (b.ring1_prod ?? 0) -
              b.distance -
              (+a.fresh_water * 4 + (a.ring1_prod ?? 0) - a.distance),
          )[0]
      : builder
        ? builder.nearby_targets
            .filter(free)
            .sort((a, b) => Number(!!b.resource) * 4 - Number(!!a.resource) * 4 + a.distance - b.distance)[0]
        : undefined
    const trail = m.tracks?.[id] ?? []
    const cycling = trail.length >= 4 && trail[0] === trail[2] && trail[1] === trail[3]
    const existing = m.tasks[id]
    const arrived = existing && tile(unit) === tile(existing)
    const available = settler ? sites : builder?.nearby_targets
    if (
      existing &&
      (!free(existing) ||
        (arrived
          ? !settler || (!actions.includes('found_city') && unit.moves > 0)
          : available?.length && !available.some((t) => tile(t) === tile(existing))))
    )
      delete m.tasks[id]
    const preferSite =
      destination &&
      'fresh_water' in destination &&
      destination.fresh_water &&
      destination.distance <= 3 &&
      !sites.some((s) => tile(unit) === tile(s) && s.fresh_water) &&
      moves.some((pos) => distance(w, pos, destination) < destination.distance && free(pos))
    if (
      settler &&
      actions.includes('found_city') &&
      (!cities.length ||
        arrived ||
        cycling ||
        (existing && existing.expires <= w.turn) ||
        (!m.tasks[id] && !preferSite) ||
        (m.tasks[id] && tile(unit) === tile(m.tasks[id])))
    ) {
      add(165, task, 'found_city', p)
      if (!stacked && list.some((c) => c.code === 'found_city' && c.args.unit_id === id)) continue
    }
    if (destination && !m.tasks[id])
      m.tasks[id] = {
        x: destination.x,
        y: destination.y,
        purpose: settler ? 'settle' : 'improve',
        expires: w.turn + Math.max(3, destination.distance * 2),
      }
    const escort = m.escorts?.[id]
    const ward = escort != null ? w.units[escort] : undefined
    const post = w.cities[String(m.posts?.[id])]
    const radius = post ? postRadius(w, post) : Infinity
    const returning = post && distance(w, unit, post) > radius
    const retreat = !civilian && unit.damage > 45 && cities.length > 0
    const greatPerson = unit.type.startsWith('UNIT_GREAT_')
    const gpGoal = greatPerson ? greatPersonTarget(w, unit) : undefined
    const goal = retreat
      ? cities.slice().sort((a, b) => distance(w, a, unit) - distance(w, b, unit))[0]
      : returning
        ? post
        : post
          ? undefined
          : greatPerson
            ? gpGoal
            : (ward ??
              (m.alarm && !civilian
                ? cities.find((c) => w.visibleHostiles.some((h) => distance(w, c, h) <= 4))
                : m.tasks[id]))
    const actionsKnown = w.unitActions != null && id in w.unitActions
    const mustMove =
      stacked ||
      (actionsKnown &&
        !actions.includes('skip_unit') &&
        !actions.includes('fortify_unit') &&
        !actions.includes('sleep_unit'))
    for (const pos of moves) {
      if (tile(pos) === tile(unit)) continue
      if (w.visibleHostiles.some((h) => tile(h) === tile(pos))) continue
      if (!stacked && !retreat && !m.alarm && cycling && tile(pos) === trail[1]) continue
      if (!stacked && post && !retreat && distance(w, pos, post) > Math.max(radius, distance(w, unit, post)))
        continue
      if (
        !mustMove &&
        (builder || greatPerson) &&
        !goal &&
        !retreat &&
        !w.visibleHostiles.some((h) => isCombatHostile(h) && distance(w, h, unit) <= 2)
      )
        continue
      if (!mustMove && greatPerson && goal && distance(w, pos, goal) >= distance(w, unit, goal)) continue
      const danger = +w.visibleHostiles.some((h) => distance(w, h, pos) <= 2)
      if ((civilian && (danger || !w.combatObserved)) || (retreat && danger && !stacked)) continue
      if (ward && !m.alarm && !stacked && distance(w, unit, ward) <= 1 && distance(w, pos, ward) > 1) continue
      const caution = +(m.intel?.threats.some((t) => t.seen < w.turn && distance(w, t, pos) <= 2) ?? false)
      if (civilian && reserved.has(tile(pos))) continue
      const advance = goal ? Math.sign(distance(w, unit, goal) - distance(w, pos, goal)) : 0
      const newTile = +!m.visited.includes(tile(pos))
      const frontier =
        !newTile || goal
          ? 0
          : 1 -
            Math.min(
              1,
              m.visited.filter((key) => {
                const [x, y] = key.split(':').map(Number)
                return distance(w, { x, y }, pos) <= 2
              }).length / 12,
            )
      const args = { ...p, x: pos.x, y: pos.y }
      const unstack = (stacked || mustMove) && Object.values(w.units).some((u) => u.id !== id && tile(u) === tile(unit))
      add(
        unstack ? 166 : 120,
        task,
        'move_unit',
        args,
        3 * advance +
          newTile +
          frontier * 0.65 -
          2 * danger -
          caution * (civilian ? 3 : 0.5) -
          (tile(pos) === trail[1] && !retreat && !m.alarm ? 1.75 : 0),
        {
          danger,
          newTile,
          distance: advance,
          health: 1 - unit.damage / 100,
        },
      )
    }
    for (const code of ['fortify_unit', 'skip_unit', 'sleep_unit'])
      if (actions.includes(code) || (code === 'skip_unit' && id === ready && !actionsKnown)) {
        add(
          120,
          task,
          code,
          p,
          code === 'fortify_unit' && m.alarm && !civilian
            ? 1.5
            : code === 'skip_unit'
              ? ward && !m.alarm && distance(w, unit, ward) <= 1
                ? 2
                : greatPerson && !goal
                  ? 0.5
                  : -1
              : -2,
        )
      }
  }
  if (stacked) {
    const direct = ranked().filter((v) => v.code === 'move_unit' && v.priority === 166)
    if (direct.length > 0) return direct
  }
  // If a ready/stacked unit is trapped by surrounding friendly units, peel back ring 1..3 neighbors.
  const trapped =
    (ready != null && w.units[ready]) ||
    (stacked
      ? Object.values(w.units).find((u) =>
          Object.values(w.units).some((o) => o.id !== u.id && tile(o) === tile(u)),
        )
      : undefined)
  if ((list.length === 0 || stacked) && trapped) {
    const peel: Choice[] = []
    for (const ring of [1, 2, 3]) {
      for (const neighbor of Object.values(w.units)) {
        if (
          neighbor.id === trapped.id ||
          neighbor.moves <= 0 ||
          unitHasOngoingOrder(neighbor.activity, neighbor.autoExplore) ||
          distance(w, neighbor, trapped) !== ring
        )
          continue
        for (const pos of w.unitMoveOptions?.[neighbor.id] ?? []) {
          if (tile(pos) === tile(neighbor) || tile(pos) === tile(trapped)) continue
          if (w.visibleHostiles.some((h) => tile(h) === tile(pos))) continue
          const args = { unit_id: neighbor.id, x: pos.x, y: pos.y }
          const key = JSON.stringify(['move_unit', args])
          if (m.tried.includes(key) || peel.some((a) => a.key === key)) continue
          const danger = +w.visibleHostiles.some((h) => isCombatHostile(h) && distance(w, h, pos) <= 2)
          const x: Vector = { danger, distance: distance(w, pos, trapped) }
          const prior = distance(w, pos, trapped) - ring - 2 * danger
          peel.push({
            code: 'move_unit',
            args,
            key,
            priority: 166,
            task: '疏通堆叠',
            prior,
            value: rankValue(model, prior, x, 'move_unit'),
            x,
          })
        }
      }
      if (peel.length > 0)
        return peel.sort(
          (a, b) =>
            b.priority - a.priority || a.task.localeCompare(b.task) || b.value - a.value || a.key.localeCompare(b.key),
        )
    }
    if (stacked) return []
  }
  if (
    w.canEnd &&
    (ready == null || (w.units[ready]?.moves ?? 0) <= 0) &&
    [
      'NO_ENDTURN_BLOCKING',
      'NONE',
      'ENDTURN_BLOCKING_NONE',
      '-1',
      'ENDTURN_BLOCKING_CONSIDER_GOVERNMENT_CHANGE',
      'ENDTURN_BLOCKING_GIVE_INFLUENCE_TOKEN',
    ].includes(block)
  )
    add(1, '结束回合', 'end_turn', {})
  return ranked()
}

// Guide great people to their matching safe completed district (or active wonder / combat unit).
function greatPersonTarget(w: WorldState, unit: WorldState['units'][string]): { x: number; y: number } | undefined {
  const safe = (t: { x: number; y: number }) =>
    !w.visibleHostiles.some((h) => isCombatHostile(h) && distance(w, h, t) <= 2)
  if (unit.type === 'UNIT_GREAT_GENERAL') {
    const troops = Object.values(w.units).filter(
      (u) => u.id !== unit.id && !/BUILDER|SETTLER|TRADER|GREAT_|SCOUT/.test(u.type) && safe(u) && distance(w, unit, u) > 1,
    )
    return troops.sort((a, b) => distance(w, unit, a) - distance(w, unit, b))[0]
  }
  const byType: Record<string, string[]> = {
    UNIT_GREAT_SCIENTIST: ['DISTRICT_CAMPUS'],
    UNIT_GREAT_WRITER: ['DISTRICT_THEATER'],
    UNIT_GREAT_ARTIST: ['DISTRICT_THEATER'],
    UNIT_GREAT_MUSICIAN: ['DISTRICT_THEATER'],
    UNIT_GREAT_ENGINEER: ['DISTRICT_INDUSTRIAL_ZONE'],
    UNIT_GREAT_MERCHANT: ['DISTRICT_COMMERCIAL_HUB'],
    UNIT_GREAT_PROPHET: ['DISTRICT_HOLY_SITE'],
    UNIT_GREAT_ADMIRAL: ['DISTRICT_HARBOR'],
  }
  const wanted = byType[unit.type]
  if (!wanted) return undefined
  const sites: { x: number; y: number }[] = (w.completedDistrictSites ?? []).filter(
    (d) => wanted.includes(d.item) && safe(d),
  )
  if (unit.type === 'UNIT_GREAT_ENGINEER') {
    for (const site of w.activeWonderSites ?? []) if (safe(site)) sites.push(site)
  }
  if (sites.some((s) => tile(s) === tile(unit))) return undefined
  return sites.sort((a, b) => distance(w, unit, a) - distance(w, unit, b))[0]
}

// Preserve a complete assignment when a wildcard slot and a restricted slot compete for a card.
function slotCoverage(slots: [string, string[]][], used: string[], slot?: string, item?: string) {
  const owner = new Map<string, string>()
  const bySlot = new Map(slots)
  function assign(key: string, seen: Set<string>): boolean {
    for (const card of bySlot.get(key) ?? []) {
      if (used.includes(card) || card === item || seen.has(card)) continue
      seen.add(card)
      const prior = owner.get(card)
      if (prior == null || assign(prior, seen)) {
        owner.set(card, key)
        return true
      }
    }
    return false
  }
  for (const [key] of slots) if (key !== slot) assign(key, new Set())
  return owner.size
}
