import { unitActivityLabel } from '../domain/unitActivity.js'
import { cityTelemetry, knownNumber } from "../domain/cityHealth.js"
import {
  ACTION_LABEL_ZH,
  UNIT_TYPE_ZH,
  translateCode,
  translateDifficulty,
  translateGameMode,
  translateGameSpeed,
  translateMapScript,
  translateMapSize,
  translateRuleset,
} from '../domain/i18n.js'
import type { LiveGameMode, LiveGameStateResult, LiveInspectResult, LiveMapSnapshot } from './mcpClient.js'

const CS_CAT_ZH: Record<string, string> = {
  scientific: '科技城邦',
  cultural: '文化城邦',
  industrial: '工业城邦',
  militaristic: '军事城邦',
  religious: '宗教城邦',
  trade: '商业城邦',
  minor: '城邦',
}

const DIP_ACTION_ZH: Record<string, string> = {
  DIPLOMATIC_DELEGATION: '派代表团',
  DECLARE_FRIEND: '宣布友谊',
  RESIDENT_EMBASSY: '建大使馆',
  DENOUNCE: '谴责',
  DECLARE_SURPRISE_WAR: '突袭宣战',
  DECLARE_FORMAL_WAR: '正式宣战',
  MAKE_DEAL: '交易',
  MAKE_PEACE: '议和',
}

const GP_CLASS_ZH: Record<string, string> = {
  GREAT_PERSON_CLASS_GENERAL: '大将军',
  GREAT_PERSON_CLASS_ADMIRAL: '海军统帅',
  GREAT_PERSON_CLASS_ENGINEER: '大工程师',
  GREAT_PERSON_CLASS_MERCHANT: '大商人',
  GREAT_PERSON_CLASS_PROPHET: '大预言家',
  GREAT_PERSON_CLASS_SCIENTIST: '大科学家',
  GREAT_PERSON_CLASS_WRITER: '大作家',
  GREAT_PERSON_CLASS_ARTIST: '大艺术家',
  GREAT_PERSON_CLASS_MUSICIAN: '大音乐家',
}

export function buildTurnPayloadFromLive(
  state: LiveGameStateResult,
  inspect: LiveInspectResult
) {
  const builderTaskById = new Map((inspect.builder_tasks || []).map((b) => [b.unit_id, b]))
  const upgradeById = new Map((inspect.unit_upgrades || []).map((u) => [u.unit_id, u]))
  const promoById = new Map((inspect.unit_promotions || []).map((p) => [p.unit_id, p]))

  const units = Object.entries(inspect.units || {}).map(([idStr, u], idx) => {
    const numId = Number(idStr)
    const meta = UNIT_TYPE_ZH[u.type || ''] || {
      name: translateCode(u.type) || `单位 ${idStr}`,
      category: 'melee',
    }
    const hp = Math.max(0, 100 - Number(u.damage || 0))
    const mp = Number(u.moves ?? 0)
    const isReady = inspect.ready_unit === numId
    const bt = builderTaskById.get(numId)
    const upg = upgradeById.get(numId)
    const promo = promoById.get(numId)

    const suffixes: string[] = []
    if (bt) {
      suffixes.push(
        bt.can_build_here.length > 0
          ? `剩${bt.charges}次 · 原地可建${translateCode(bt.can_build_here[0])}`
          : bt.nearby_targets.length > 0
          ? `剩${bt.charges}次 · 附近有${bt.nearby_targets.length}处可改良地块`
          : `剩${bt.charges}次改良`
      )
    }
    if (upg) {
      suffixes.push(`可升级 ${translateCode(upg.to_type)}（${upg.gold_cost}金）`)
    }
    if (promo && promo.available_promotions.length > 0) {
      suffixes.push(`可晋升（${promo.available_promotions.map(translateCode).join(' / ')}）`)
    }

    return {
      id: numId,
      name: `第 ${idx + 1} ${meta.name}`,
      type: meta.name,
      raw_type: u.type || 'UNIT_UNKNOWN',
      category: meta.category,
      x: u.x,
      y: u.y,
      hp,
      max_hp: 100,
      mp,
      max_mp: Math.max(2, mp),
      status:
        (isReady
          ? `当前待命（${(inspect.ready_unit_actions || []).filter((a) => a !== 'explore').map((a) => ACTION_LABEL_ZH[a] || a).join(' / ') || '可操作'}）`
          : unitActivityLabel(u.activity, u.auto_explore)
            || (mp > 0 ? '可移动' : '移动力已耗尽')) + (suffixes.length > 0 ? ` · ${suffixes.join(' · ')}` : ''),
      territory: Object.keys(inspect.cities || {}).length > 0 ? '帝国周边' : '初始落点',
      can_upgrade_to: upg ? translateCode(upg.to_type) : undefined,
      upgrade_gold: upg?.gold_cost,
      available_promotions: promo?.available_promotions.map(translateCode),
    }
  })

  const stateCitiesMap = new Map((state.game.cities || []).map((c) => [c.id, c]))
  const placementsByCity = new Map((inspect.placement_candidates || []).map((p) => [p.city_id, p.items]))
  const cityNameById = new Map<number, string>()

  const citiesEntries = Object.entries(inspect.cities || {})
  const cities = citiesEntries.map(([idStr, c], idx) => {
    const cid = Number(idStr)
    const stateCity = stateCitiesMap.get(cid)
    const rawC = c as Record<string, unknown>
    const name = c.name || stateCity?.name || (idx === 0 ? '首都' : `城市 ${idx + 1}`)
    cityNameById.set(cid, name)

    const builtDistricts = (inspect.city_districts?.[idStr] || []).map(translateCode)
    const placementItems = placementsByCity.get(cid) || []
    const wonderCandidates = placementItems
      .filter((it) => it.kind === 'WONDER')
      .map((it) => ({
        code: it.item,
        name: translateCode(it.item),
        turns: it.turns,
        tiles: it.valid_tiles.map((t) => `(${t.x},${t.y})`),
      }))
    const districtCandidates = placementItems
      .filter((it) => it.kind === 'DISTRICT')
      .map((it) => ({
        code: it.item,
        name: translateCode(it.item),
        turns: it.turns,
        tiles: it.valid_tiles.map((t) => `(${t.x},${t.y})`),
      }))

    const hasActiveProduction =
      (c.production_hash == null || Number(c.production_hash) !== 0) &&
      (c.turns_left == null || Number(c.turns_left) >= 0)

    const activeWonderSite = (inspect.active_wonder_sites || []).find(
      (s) => s.city_id === cid || (c.production_type && s.item === c.production_type)
    )
    const liveProdCode =
      c.production_type && c.production_type !== '-'
        ? c.production_type
        : typeof c.production === 'string' && c.production !== '-'
        ? c.production
        : ''

    return {
      id: cid,
      name,
      x: c.x, y: c.y,
      is_capital: idx === 0,
      population: Number(c.population ?? 1),
      production_item: hasActiveProduction
        ? translateCode(liveProdCode) || stateCity?.production?.name || '待选择生产'
        : '待选择生产',
      turns_left: hasActiveProduction ? Number(c.turns_left ?? 0) : -1,
      food: Number(rawC.food ?? 0),
      production: typeof rawC.production === 'number' ? rawC.production : Number(c.production_yield ?? 0),
      science: Number(rawC.science ?? 0),
      gold: Number(rawC.gold ?? 0),
      loyalty: knownNumber(c.loyalty),
      ...cityTelemetry(c),
      defense: Number(c.defense ?? 15),
      districts: builtDistricts,
      ...(activeWonderSite
        ? {
            active_wonder_site: {
              code: activeWonderSite.item,
              name: translateCode(activeWonderSite.item),
              x: activeWonderSite.x,
              y: activeWonderSite.y,
            },
          }
        : {}),
      wonder_candidates: wonderCandidates,
      district_candidates: districtCandidates,
    }
  })

  const hostilesRaw = inspect.visible_hostiles || []
  const hostile: Array<{
    name: string
    kind: string
    relation: string
    threat: string
    distance: string
    units_spotted: string[]
    note: string
  }> = []

  if (hostilesRaw.length > 0) {
    hostile.push({
      name: '视野内敌对单位',
      kind: '敌对力量',
      relation: '敌对',
      threat: hostilesRaw.some((h) => (h.distance_to_own_city ?? 99) <= 2) ? '高' : '中',
      distance: `${Math.min(...hostilesRaw.map((h) => h.distance_to_own_city ?? 9))} 格`,
      units_spotted: hostilesRaw.map((h) => `${translateCode(h.type)} (${h.x},${h.y})`),
      note: `实机观测到 ${hostilesRaw.length} 支敌对单位`,
    })
  }

  const neutral: Array<{
    name: string
    kind: string
    relation: string
    attitude?: string
    suzerain?: string
    bonus?: string
    distance?: string
    note?: string
    diplomacy_flags?: string[]
    available_actions?: string[]
    gold?: number
    gold_per_turn?: number
    incoming_deal?: string | null
  }> = []

  for (const cs of inspect.city_states || []) {
    if (cs.player_id === 62 || cs.name === '自由城市') continue
    const catLabel = CS_CAT_ZH[cs.category] || '城邦'
    if (cs.at_war) {
      hostile.push({
        name: cs.name,
        kind: catLabel,
        relation: '交战中',
        threat: '中',
        distance: '已结识',
        units_spotted: [],
        note: `${catLabel} · 已派使者 ${cs.envoys_sent}`,
      })
    } else {
      neutral.push({
        name: cs.name,
        kind: catLabel,
        relation: cs.is_suzerain ? `宗主国（${cs.envoys_sent} 使）` : `${cs.envoys_sent} 使者`,
        attitude: catLabel,
        suzerain: cs.is_suzerain ? '我方' : '未成为宗主国',
        bonus: cs.envoys_sent >= 1 ? `${catLabel}首发/使者加成生效中` : '尚未派遣使者',
      })
    }
  }

  const dipDetailById = new Map((inspect.diplomacy_details || []).map((d) => [d.player_id, d]))
  const civNameById = new Map<number, string>([[state.game.player ?? 0, '我方']])

  for (const civ of inspect.met_civs || []) {
    const displayName = civ.leader ? `${civ.name} · ${civ.leader}` : civ.name
    civNameById.set(civ.player_id, civ.name)
    const detail = dipDetailById.get(civ.player_id)
    const flags: string[] = []
    if (detail?.is_friend) flags.push('已宣友')
    if (detail?.has_delegation) flags.push('已派代表团')
    if (detail?.has_embassy) flags.push('已建大使馆')

    const availActsZh = (detail?.available_actions || []).map((a) => DIP_ACTION_ZH[a] || a)
    if (civ.at_war) {
      hostile.push({
        name: displayName,
        kind: '主要文明',
        relation: '交战中',
        threat: '高',
        distance: '已结识',
        units_spotted: [],
        note:
          detail && detail.available_actions.includes('MAKE_PEACE')
            ? '当前处于战争状态（可尝试议和）'
            : '当前处于战争状态',
      })
    } else {
      neutral.push({
        name: displayName,
        kind: '主要文明',
        relation: detail?.is_friend ? '宣布友谊' : detail?.incoming_deal ? '有待回应报价' : '和平已结识',
        attitude: `关系值 ${civ.relationship}${flags.length ? ` · ${flags.join(' / ')}` : ''}`,
        diplomacy_flags: flags,
        available_actions: availActsZh,
        gold: detail?.gold,
        gold_per_turn: detail?.gold_per_turn,
        incoming_deal: detail?.incoming_deal || null,
        note: detail?.incoming_deal
          ? `待回应交易报价：${detail.incoming_deal}`
          : detail
          ? `对方国库 ${detail.gold} 金（${detail.gold_per_turn >= 0 ? '+' : ''}${detail.gold_per_turn}/T）`
          : undefined,
      })
    }
  }

  const eco = inspect.economy
  const allStrategic = Object.entries(inspect.strategic_resources || {}).map(([code, val]) => ({
    code,
    name: translateCode(code),
    amount: val.amount,
    per_turn: val.per_turn,
  }))
  const extraLuxuries = Object.entries(inspect.extra_luxuries || {}).map(([code, amount]) => ({
    code,
    name: translateCode(code),
    amount,
  }))

  const buildableWondersFlat = cities.flatMap((c) =>
    (c.wonder_candidates || []).map((w) => ({
      city: c.name,
      code: w.code,
      name: w.name,
      turns: w.turns,
      tiles: w.tiles,
    }))
  )

  const builtWonders = (inspect.built_wonders || []).map((w) => ({
    code: w.wonder,
    name: translateCode(w.wonder),
    owner: civNameById.get(w.owner_player) || `文明 #${w.owner_player}`,
    is_mine: w.owner_player === (state.game.player ?? 0),
  }))

  const naturalWonders = (inspect.natural_wonders || []).map((nw) => ({
    code: nw.feature,
    name: translateCode(nw.feature),
    x: nw.x,
    y: nw.y,
  }))

  const governorsSummary = inspect.governors
    ? {
        points_available: inspect.governors.points_available,
        available_to_appoint: inspect.governors.available_to_appoint.map(translateCode),
        appointed: inspect.governors.appointed.map((g) => ({
          code: g.governor_type,
          name: translateCode(g.governor_type),
          city_name: g.city_id >= 0 ? cityNameById.get(g.city_id) || `城市 #${g.city_id}` : '未派驻',
          established: g.established,
          owned_count: g.owned_promotions.length,
          promotable_count: g.available_promotions.length,
        })),
      }
    : undefined

  const greatPeopleSummary = (inspect.great_people || [])
    .filter((gp) => gp.can_recruit || gp.can_patronize_gold || gp.can_patronize_faith)
    .map((gp) => ({
      id: gp.individual_id,
      code: gp.individual_type,
      name: translateCode(gp.individual_type),
      class_name: GP_CLASS_ZH[gp.class_type] || gp.class_type,
      can_recruit: gp.can_recruit,
      can_patronize_gold: gp.can_patronize_gold,
      gold_cost: gp.gold_cost,
      can_patronize_faith: gp.can_patronize_faith,
      faith_cost: gp.faith_cost,
    }))

  const religionSummary = inspect.religion
    ? {
        can_choose_pantheon: inspect.religion.can_choose_pantheon,
        available_pantheons: inspect.religion.available_pantheons.map(translateCode),
      }
    : undefined

  const resources = {
    victory_progress: inspect.victory_progress,
    strategic_context: inspect.strategic_context,
    terminal:inspect.terminal,
    tech_count:inspect.tech_count,
    civic_count:inspect.civic_count,
    military_strength: inspect.military_strength,
    diplomatic_influence: inspect.city_states?.reduce((n, cs) => n + cs.envoys_sent + (cs.is_suzerain ? 3 : 0), 0),
    victory_player: state.game.player,
    gold: eco?.gold ?? 0,
    gold_per_turn: eco?.gold_per_turn ?? 0,
    science_per_turn: eco?.science_per_turn ?? 0,
    culture_per_turn: eco?.culture_per_turn ?? 0,
    faith: eco?.faith ?? 0,
    faith_per_turn: eco?.faith_per_turn ?? 0,
    strategic: {
      iron: eco?.iron ?? 0,
      iron_per_turn: eco?.iron_per_turn ?? 0,
      horses: eco?.horses ?? 0,
      horses_per_turn: eco?.horses_per_turn ?? 0,
    },
    strategic_all: allStrategic,
    extra_luxuries: extraLuxuries,
    trade: inspect.trade
      ? {
          used: inspect.trade.used,
          capacity: inspect.trade.capacity,
          ...(inspect.trade.targets?.length ? { targets: inspect.trade.targets } : {}),
        }
      : undefined,
    wonders: {
      buildable: buildableWondersFlat,
      built: builtWonders,
      natural: naturalWonders,
    },
    governors: governorsSummary,
    great_people: greatPeopleSummary,
    religion: religionSummary,
    dialogue: inspect.dialogue
      ? {
          id: inspect.dialogue.id,
          other: civNameById.get(inspect.dialogue.other) || `玩家 #${inspect.dialogue.other}`,
          type: inspect.dialogue.type,
          choices: inspect.dialogue.choices,
        }
      : null,
    current_tech: inspect.research
      ? translateCode(inspect.research)
      : `待选（可选：${(inspect.available_research || []).slice(0, 3).map(translateCode).join(' / ')}）`,
    current_civic: translateCode(inspect.civic),
    government: (() => {
      const gov = eco?.government || '酋邦'
      const activePols = (inspect.policies || [])
        .filter((p) => p && p !== '-')
        .map((p) => translateCode(p).replace(/（.*?）/g, ''))
      return activePols.length > 0 ? `${gov}（${activePols.join(' / ')}）` : `${gov}（政策槽空）`
    })(),
    era_score_value: eco?.era_score ?? null,
    golden_age_threshold: eco?.golden_age_threshold ?? null,
    era_score:
      eco?.era_score != null
        ? `时代分 ${eco.era_score} · 使者可用 ${eco.envoys_available}`
        : `T${inspect.turn} · 可用使者 ${eco?.envoys_available ?? 0}`,
  }

  const plans: Array<{
    id: string
    title: string
    status: string
    progress: string
    reservation: string
    next_step: string
  }> = []

  if (inspect.dialogue && inspect.dialogue.choices.length > 0) {
    plans.push({
      id: 'plan-dialogue',
      title: `处理外交对话（${inspect.dialogue.type}）`,
      status: 'in_progress',
      progress: '待回应',
      reservation: `可选项：${inspect.dialogue.choices.join(' / ')}`,
      next_step: '优先回应外交弹窗以解除回合阻塞',
    })
  }
  if (religionSummary?.can_choose_pantheon) {
    plans.push({
      id: 'plan-pantheon',
      title: '创立帝国万神殿',
      status: 'in_progress',
      progress: '就绪',
      reservation: `可选 ${religionSummary.available_pantheons.length} 项信条`,
      next_step: `优先评估：${religionSummary.available_pantheons.slice(0, 3).join(' / ')}`,
    })
  }
  if (governorsSummary && governorsSummary.points_available > 0) {
    plans.push({
      id: 'plan-governor',
      title: `分配总督头衔（可用 ${governorsSummary.points_available}）`,
      status: 'in_progress',
      progress: '待分配',
      reservation: `可任命 ${governorsSummary.available_to_appoint.length} 位`,
      next_step: '任命关键总督（如马格努斯/平伽拉）或点出核心晋升',
    })
  }
  if (greatPeopleSummary.some((g) => g.can_recruit)) {
    const rec = greatPeopleSummary.find((g) => g.can_recruit)!
    plans.push({
      id: 'plan-great-person',
      title: `招募伟人 · ${rec.name}`,
      status: 'in_progress',
      progress: '可招募',
      reservation: rec.class_name,
      next_step: `决定直接招募或放弃跳过 ${rec.name}`,
    })
  }
  if (buildableWondersFlat.length > 0) {
    plans.push({
      id: 'plan-wonders',
      title: `世界奇观窗口（${buildableWondersFlat.length} 处合法选址）`,
      status: 'in_progress',
      progress: '可选',
      reservation: buildableWondersFlat.slice(0, 2).map((w) => `${w.name}@${w.city}`).join(' / '),
      next_step: '评估是否抢建高收益奇观或优先拍专业区域',
    })
  }

  if (plans.length === 0) {
    if (cities.length === 0) {
      plans.push({
        id: 'plan-found-capital',
        title: '建立首都并开启探索与科技',
        status: 'in_progress',
        progress: '0/2',
        reservation: '初始开拓者与勇士',
        next_step: '落城后立刻选定首个科技与城市生产',
      })
    } else {
      plans.push({
        id: 'plan-early-tempo',
        title: '帝国发育、探索与外交推进',
        status: 'in_progress',
        progress: '进行中',
        reservation: '当前阻塞：' + (inspect.blocker || '无'),
        next_step: !inspect.research
          ? '选定研发科技并推进城市建设'
          : '持续探图、完善改良与区域布局',
      })
    }
  }

  const hostileAlert =
    hostilesRaw.length === 0
      ? 'none'
      : hostilesRaw.some((h) => (h.distance_to_own_city ?? 99) <= 2)
      ? 'high'
      : 'watch'

  const rawMeta = inspect.match_meta || state.game.match_meta || null
  const rawModes: LiveGameMode[] = Array.isArray(inspect.game_modes)
    ? inspect.game_modes
    : Array.isArray(rawMeta?.game_modes)
    ? rawMeta.game_modes
    : Array.isArray(state.game.game_modes)
    ? state.game.game_modes
    : []
  const resolvedRuleset = inspect.ruleset || rawMeta?.ruleset || state.game.ruleset || 'RULESET_EXPANSION_2'
  const mapBase = rawMeta?.map_name || rawMeta?.map_script ? translateMapScript(rawMeta?.map_script, rawMeta?.map_name) : ''
  const mapSizeLabel = rawMeta?.map_size_name || rawMeta?.map_size_type ? translateMapSize(rawMeta?.map_size_type, rawMeta?.map_size_name) : ''
  const mapDisplay = mapBase ? (mapSizeLabel ? `${mapBase}（${mapSizeLabel}）` : mapBase) : ''
  const matchMeta = {
    ruleset: resolvedRuleset,
    rulesetLabel: translateRuleset(resolvedRuleset),
    civilization:
      (rawMeta?.civilization_name || '').trim() ||
      (rawMeta?.civilization_type ? translateCode(rawMeta.civilization_type) : ''),
    leader:
      (rawMeta?.leader_name || '').trim() ||
      (rawMeta?.leader_type ? translateCode(rawMeta.leader_type) : ''),
    difficulty:
      rawMeta?.difficulty_name || rawMeta?.difficulty_type
        ? translateDifficulty(rawMeta?.difficulty_type, rawMeta?.difficulty_name)
        : '',
    gameSpeed:
      rawMeta?.game_speed_name || rawMeta?.game_speed_type
        ? translateGameSpeed(rawMeta?.game_speed_type, rawMeta?.game_speed_name)
        : '',
    mapType: mapDisplay,
    mapSize: mapSizeLabel,
    gameModes: rawModes.map((m) => ({
      id: m.id,
      name: translateGameMode(m.id, m.name),
    })),
  }

  return {
    turnNumber: inspect.turn || state.game.turn || 1,
    session: inspect.session || state.game.session,
    ruleset: resolvedRuleset,
    matchMeta,
    resources,
    units,
    cities,
    factions: { hostile, neutral },
    plans,
    hostileAlert,
  }
}

export interface StrategicMapPayload {
  width: number
  height: number
  wrap_x: boolean
  player: number
  captured_at: string
  players: LiveMapSnapshot['players']
  tiles: Array<
    LiveMapSnapshot['tiles'][number] & {
      nw_name?: string
      rs_name?: string
      im_name?: string
      di_name?: string
      wo_name?: string
    }
  >
  cities: LiveMapSnapshot['cities']
  units: Array<
    LiveMapSnapshot['units'][number] & {
      type_name?: string
    }
  >
  settler_sites?: Array<{
    unit_id: number
    x: number
    y: number
    distance: number
    score?: number
    fresh_water: boolean
  }>
  builder_targets?: Array<{
    unit_id: number
    x: number
    y: number
    improvement: string
    improvement_name: string
    resource_name?: string | null
    priority?: number
  }>
  placement_tiles?: Array<{
    city_id: number
    item: string
    name: string
    kind: string
    x: number
    y: number
  }>
}

export function buildMapPayloadFromLive(
  rawMap: LiveMapSnapshot | null | undefined,
  inspect?: LiveInspectResult | null
): StrategicMapPayload | Record<string, never> {
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) {
    return {}
  }

  const tiles = rawMap.tiles.map((tile) => {
    const out: StrategicMapPayload['tiles'][number] = { ...tile }
    if (tile.f && tile.f.startsWith('nw:')) {
      out.nw_name = translateCode(tile.f.slice(3))
    }
    if (tile.rs) {
      out.rs_name = translateCode(tile.rs)
    }
    if (tile.im) {
      out.im_name =
        tile.im === 'IMPROVEMENT_GOODY_HUT'
          ? '部落村庄'
          : tile.im === 'IMPROVEMENT_BARBARIAN_CAMP'
          ? '蛮族哨站'
          : translateCode(tile.im)
    }
    if (tile.di) {
      out.di_name =
        tile.di === 'DISTRICT_CITY_CENTER' ? '市中心' : translateCode(tile.di)
    }
    if (tile.wo) {
      out.wo_name = translateCode(tile.wo)
    }
    return out
  })

  const units = (rawMap.units || []).map((u) => {
    const meta = UNIT_TYPE_ZH[u.type]
    return {
      ...u,
      type_name: meta?.name || translateCode(u.type) || u.name || u.type,
    }
  })

  const builderTargets = (inspect?.builder_tasks || []).flatMap((bt) =>
    (bt.nearby_targets || []).slice(0, 4).map((t) => ({
      unit_id: bt.unit_id,
      x: t.x,
      y: t.y,
      improvement: t.improvement,
      improvement_name: translateCode(t.improvement),
      resource_name: t.resource_name || (t.resource ? translateCode(t.resource) : null),
    }))
  )

  const placementTiles = (inspect?.placement_candidates || []).flatMap((pc) =>
    (pc.items || []).flatMap((it) =>
      (it.valid_tiles || []).slice(0, 2).map((vt) => ({
        city_id: pc.city_id,
        item: it.item,
        name: translateCode(it.item),
        kind: it.kind,
        x: vt.x,
        y: vt.y,
      }))
    )
  )

  return {
    width: rawMap.width,
    height: rawMap.height,
    wrap_x: rawMap.wrap_x,
    player: rawMap.player,
    captured_at: new Date().toISOString(),
    players: rawMap.players || [],
    tiles,
    cities: rawMap.cities || [],
    units,
    settler_sites: inspect?.settler_sites || [],
    builder_targets: builderTargets,
    placement_tiles: placementTiles,
  }
}
