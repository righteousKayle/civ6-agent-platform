import { translateCode } from '../domain/i18n.js'
import type { LiveInspectResult, LiveMatchMeta } from '../bridge/mcpClient.js'
import type { WorldState } from '../domain/world.js'

export const STANDARD_MACRO_CHECKPOINTS = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150] as const

export const CAMPUS_DISTRICTS = new Set([
  'DISTRICT_CAMPUS',
  'DISTRICT_SEOWON',
  'DISTRICT_OBSERVATORY',
])

export const HOLY_SITE_DISTRICTS = new Set([
  'DISTRICT_HOLY_SITE',
  'DISTRICT_LAVRA',
])

export const COMMERCIAL_DISTRICTS = new Set([
  'DISTRICT_COMMERCIAL_HUB',
  'DISTRICT_HARBOR',
  'DISTRICT_SUGUBA',
  'DISTRICT_ROYAL_NAVY_DOCKYARD',
  'DISTRICT_COTHON',
])

export const THEATER_DISTRICTS = new Set([
  'DISTRICT_THEATER',
  'DISTRICT_ACROPOLIS',
])

export const INDUSTRIAL_DISTRICTS = new Set([
  'DISTRICT_INDUSTRIAL_ZONE',
  'DISTRICT_HANSA',
  'DISTRICT_OPPIDUM',
])

export const ENCAMPMENT_DISTRICTS = new Set([
  'DISTRICT_ENCAMPMENT',
  'DISTRICT_IKANDA',
  'DISTRICT_THANH',
])

export const GOVERNMENT_DISTRICTS = new Set(['DISTRICT_GOVERNMENT'])

export const NON_SPECIALTY_DISTRICTS = new Set([
  'DISTRICT_CITY_CENTER',
  'DISTRICT_AQUEDUCT',
  'DISTRICT_BATH',
  'DISTRICT_DAM',
  'DISTRICT_CANAL',
  'DISTRICT_NEIGHBORHOOD',
  'DISTRICT_MBANZA',
  'DISTRICT_SPACEPORT',
])

export const LOW_PRIORITY_FILLER_BUILDINGS = new Set([
  'BUILDING_GRANARY',
  'BUILDING_WATER_MILL',
  'BUILDING_SEWER',
])

export function gameSpeedFactor(meta?: Pick<LiveMatchMeta, 'game_speed_type' | 'game_speed_name'> | null): number {
  const code = (meta?.game_speed_type || '').toUpperCase()
  const name = (meta?.game_speed_name || '').trim()
  if (code.includes('ONLINE') || name.includes('联机')) return 0.5
  if (code.includes('QUICK') || name.includes('快速')) return 0.67
  if (code.includes('EPIC') || name.includes('史诗')) return 1.5
  if (code.includes('MARATHON') || name.includes('马拉松')) return 3.0
  return 1.0
}

export function scaledTurn(standardTurn: number, speedFactor: number): number {
  return Math.max(1, Math.round(standardTurn * speedFactor))
}

export function macroCheckpointTurns(speedFactor = 1.0): number[] {
  return STANDARD_MACRO_CHECKPOINTS.map((t) => scaledTurn(t, speedFactor))
}

export function isSpecialtyDistrict(code: string): boolean {
  return code.startsWith('DISTRICT_') && !NON_SPECIALTY_DISTRICTS.has(code)
}

export function districtSlotCapacity(population: number): number {
  if (!Number.isFinite(population) || population < 1) return 1
  return Math.floor((population - 1) / 3) + 1
}

export type DistrictGoalPriority = 'core' | 'economy' | 'support'

export function classifyDistrictPriority(districtCode: string, victoryGoal = ''): DistrictGoalPriority {
  const goal = victoryGoal || ''
  if (goal.includes('科技')) {
    if (CAMPUS_DISTRICTS.has(districtCode) || GOVERNMENT_DISTRICTS.has(districtCode)) return 'core'
    if (COMMERCIAL_DISTRICTS.has(districtCode) || INDUSTRIAL_DISTRICTS.has(districtCode)) return 'economy'
    return 'support'
  }
  if (goal.includes('宗教')) {
    if (HOLY_SITE_DISTRICTS.has(districtCode) || GOVERNMENT_DISTRICTS.has(districtCode)) return 'core'
    if (COMMERCIAL_DISTRICTS.has(districtCode) || CAMPUS_DISTRICTS.has(districtCode)) return 'economy'
    return 'support'
  }
  if (goal.includes('文化')) {
    if (
      THEATER_DISTRICTS.has(districtCode) ||
      HOLY_SITE_DISTRICTS.has(districtCode) ||
      GOVERNMENT_DISTRICTS.has(districtCode)
    ) {
      return 'core'
    }
    if (COMMERCIAL_DISTRICTS.has(districtCode)) return 'economy'
    return 'support'
  }
  if (goal.includes('征服')) {
    if (
      ENCAMPMENT_DISTRICTS.has(districtCode) ||
      CAMPUS_DISTRICTS.has(districtCode) ||
      GOVERNMENT_DISTRICTS.has(districtCode)
    ) {
      return 'core'
    }
    if (COMMERCIAL_DISTRICTS.has(districtCode) || INDUSTRIAL_DISTRICTS.has(districtCode)) return 'economy'
    return 'support'
  }
  // Balanced / Diplomacy / default
  if (
    CAMPUS_DISTRICTS.has(districtCode) ||
    COMMERCIAL_DISTRICTS.has(districtCode) ||
    GOVERNMENT_DISTRICTS.has(districtCode)
  ) {
    return 'core'
  }
  if (HOLY_SITE_DISTRICTS.has(districtCode) || THEATER_DISTRICTS.has(districtCode)) return 'economy'
  return 'support'
}

export interface MacroOpportunityDistrict {
  city_id: number
  city_name: string
  item: string
  item_name: string
  turns: number
  priority: DistrictGoalPriority
  sample_tiles: Array<{ x: number; y: number }>
}

export interface MacroPacingGap {
  code:
    | 'delayed_pantheon'
    | 'delayed_campus'
    | 'delayed_holy_site'
    | 'delayed_commercial'
    | 'delayed_core_districts'
    | 'unused_trade_route'
    | 'delayed_government'
    | 'slow_expansion_mid'
  severity: 'info' | 'medium'
  summary: string
}

export interface MacroStateAnalysis {
  turn: number
  speedFactor: number
  citiesCount: number
  totalPopulation: number
  settlersCount: number
  tradersCount: number
  buildingTrader: boolean
  districts: {
    campus: number
    holySite: number
    commercial: number
    theater: number
    industrial: number
    encampment: number
    governmentPlaza: number
    specialtyTotal: number
    underConstruction: string[]
  }
  citiesWithOpenDistrictSlot: number[]
  districtOpportunities: MacroOpportunityDistrict[]
  pantheon: {
    status: 'founded' | 'ready_to_choose' | 'no_faith_source' | 'accumulating' | 'unknown'
    faith: number | null
    faithPerTurn: number | null
    canSlotGodKing: boolean
    godKingSlotted: boolean
    needsFaithAttention: boolean
    hint: string
  }
  trade: {
    used: number
    capacity: number
    unused: number
    needsTrader: boolean
  }
  government: {
    current: string
    isChiefdom: boolean
    canUpgrade: boolean
  }
  gaps: MacroPacingGap[]
}

export interface MacroInput {
  turn: number
  matchMeta?: LiveMatchMeta | null
  cities: Array<{
    id: number
    name: string
    population: number
    productionType: string
  }>
  units: Array<{ type: string }>
  policies: string[]
  availablePolicies: Record<string, string[]>
  availableGovernments: string[]
  availableProduction: Record<string, string[]>
  cityDistricts: Record<string, string[]>
  placementCandidates: NonNullable<LiveInspectResult['placement_candidates']>
  economy: LiveInspectResult['economy'] | null
  religion: LiveInspectResult['religion'] | null
  trade: LiveInspectResult['trade'] | null
}

export function macroInputFromWorld(w: WorldState): MacroInput {
  return {
    turn: w.turn,
    matchMeta: w.matchMeta,
    cities: Object.values(w.cities || {}).map((c) => ({
      id: c.id,
      name: c.name || `城市#${c.id}`,
      population: c.population || 1,
      productionType: c.productionType || '',
    })),
    units: Object.values(w.units || {}).map((u) => ({ type: u.type })),
    policies: w.policies || [],
    availablePolicies: w.availablePolicies || {},
    availableGovernments: w.availableGovernments || [],
    availableProduction: w.availableProduction || {},
    cityDistricts: w.cityDistricts || {},
    placementCandidates: w.placementCandidates || [],
    economy: w.economy || null,
    religion: w.religion || null,
    trade: w.trade || null,
  }
}

export function macroInputFromInspect(inspect: LiveInspectResult): MacroInput {
  return {
    turn: inspect.turn,
    matchMeta: inspect.match_meta,
    cities: Object.entries(inspect.cities || {}).map(([cid, c]) => ({
      id: Number(cid),
      name: c.name || `城市#${cid}`,
      population: Number(c.population ?? 1),
      productionType:
        c.production_type && c.production_type !== '-'
          ? c.production_type
          : typeof c.production === 'string' && c.production !== '-'
            ? c.production
            : '',
    })),
    units: Object.values(inspect.units || {}).map((u) => ({ type: u.type || '' })),
    policies: inspect.policies || [],
    availablePolicies: inspect.available_policies || {},
    availableGovernments: inspect.available_governments || [],
    availableProduction: inspect.available_production || {},
    cityDistricts: inspect.city_districts || {},
    placementCandidates: inspect.placement_candidates || [],
    economy: inspect.economy || null,
    religion: inspect.religion || null,
    trade: inspect.trade || null,
  }
}

export function analyzeMacroState(
  input: MacroInput,
  options: { victoryGoal?: string; pantheonChosenInHistory?: boolean } = {},
): MacroStateAnalysis {
  const victoryGoal = options.victoryGoal || ''
  const sf = gameSpeedFactor(input.matchMeta)
  const citiesById = new Map(input.cities.map((c) => [c.id, c]))

  let campus = 0
  let holySite = 0
  let commercial = 0
  let theater = 0
  let industrial = 0
  let encampment = 0
  let governmentPlaza = 0
  let specialtyTotal = 0
  const underConstruction: string[] = []
  const citiesWithOpenDistrictSlot: number[] = []

  const countDistrict = (code: string) => {
    if (!isSpecialtyDistrict(code)) return
    specialtyTotal++
    if (CAMPUS_DISTRICTS.has(code)) campus++
    if (HOLY_SITE_DISTRICTS.has(code)) holySite++
    if (COMMERCIAL_DISTRICTS.has(code)) commercial++
    if (THEATER_DISTRICTS.has(code)) theater++
    if (INDUSTRIAL_DISTRICTS.has(code)) industrial++
    if (ENCAMPMENT_DISTRICTS.has(code)) encampment++
    if (GOVERNMENT_DISTRICTS.has(code)) governmentPlaza++
  }

  for (const city of input.cities) {
    const built = (input.cityDistricts[String(city.id)] || []).filter(Boolean)
    const builtSet = new Set(built)
    for (const d of built) countDistrict(d)

    let buildingSpecialty = 0
    if (city.productionType && isSpecialtyDistrict(city.productionType) && !builtSet.has(city.productionType)) {
      underConstruction.push(city.productionType)
      countDistrict(city.productionType)
      buildingSpecialty = 1
    }
    const builtSpecialtyCount = built.filter(isSpecialtyDistrict).length
    if (builtSpecialtyCount + buildingSpecialty < districtSlotCapacity(city.population)) {
      citiesWithOpenDistrictSlot.push(city.id)
    }
  }

  // Extract valid district placement opportunities from placementCandidates
  const districtOpportunities: MacroOpportunityDistrict[] = []
  for (const pc of input.placementCandidates || []) {
    const city = citiesById.get(pc.city_id)
    const cityName = city?.name || `城市#${pc.city_id}`
    for (const item of pc.items || []) {
      const isDistrict = item.kind === 'DISTRICT' || item.item.startsWith('DISTRICT_')
      if (!isDistrict || !isSpecialtyDistrict(item.item)) continue
      if (!Array.isArray(item.valid_tiles) || item.valid_tiles.length === 0) continue
      // Skip if this city is already building this exact district
      if (city?.productionType === item.item) continue
      districtOpportunities.push({
        city_id: pc.city_id,
        city_name: cityName,
        item: item.item,
        item_name: translateCode(item.item),
        turns: Number(item.turns ?? 0),
        priority: classifyDistrictPriority(item.item, victoryGoal),
        sample_tiles: item.valid_tiles.slice(0, 3),
      })
    }
  }

  const priorityRank: Record<DistrictGoalPriority, number> = { core: 0, economy: 1, support: 2 }
  districtOpportunities.sort((a, b) => {
    const pr = priorityRank[a.priority] - priorityRank[b.priority]
    if (pr !== 0) return pr
    return a.turns - b.turns
  })

  // Pantheon & faith status
  const hasFaithTelemetry =
    input.economy != null &&
    typeof input.economy.faith === 'number' &&
    typeof input.economy.faith_per_turn === 'number'
  const faith = hasFaithTelemetry ? input.economy!.faith : null
  const faithPerTurn = hasFaithTelemetry ? input.economy!.faith_per_turn : null
  const godKingSlotted = input.policies.includes('POLICY_GOD_KING')
  const canSlotGodKing = Object.values(input.availablePolicies || {}).some(
    (cands) => Array.isArray(cands) && cands.includes('POLICY_GOD_KING'),
  )
  const canChoosePantheon = Boolean(input.religion?.can_choose_pantheon)

  let pantheonStatus: MacroStateAnalysis['pantheon']['status'] = 'unknown'
  let pantheonHint = ''
  if (options.pantheonChosenInHistory) {
    pantheonStatus = 'founded'
  } else if (canChoosePantheon) {
    pantheonStatus = 'ready_to_choose'
    pantheonHint = '当前已达万神殿条件，请立即执行 choose_pantheon 选择信条'
  } else if (hasFaithTelemetry && faith! >= 25) {
    // Likely already founded or accumulated past threshold
    pantheonStatus = 'founded'
  } else if (hasFaithTelemetry && faith! < 25) {
    if (faithPerTurn! > 0) {
      pantheonStatus = 'accumulating'
    } else if (input.turn >= scaledTurn(12, sf) && input.turn <= scaledTurn(50, sf)) {
      pantheonStatus = 'no_faith_source'
      pantheonHint = canSlotGodKing
        ? '当前无信仰产出且未获万神殿，可在政策槽挂载神王（POLICY_GOD_KING）尽快攒满 25 信仰抢强力万神殿'
        : '当前回信为 0 且未获万神殿，留意解锁法典后挂神王卡、开发信仰地块或早拍圣地开启万神殿'
    }
  }
  const needsFaithAttention = pantheonStatus === 'ready_to_choose' || pantheonStatus === 'no_faith_source'

  // Trade capacity
  const tradeUsed = Number(input.trade?.used ?? 0)
  const tradeCapacity = Number(input.trade?.capacity ?? 0)
  const tradeUnused = Math.max(0, tradeCapacity - tradeUsed)
  const tradersCount = input.units.filter((u) => u.type === 'UNIT_TRADER').length
  const buildingTrader = input.cities.some((c) => c.productionType === 'UNIT_TRADER')
  const needsTrader = tradeUnused > 0 && tradersCount === 0 && !buildingTrader

  // Government upgrade
  const currentGov = input.economy?.government || ''
  const isChiefdom = currentGov.includes('酋邦') || currentGov.toUpperCase().includes('CHIEFDOM')
  const canUpgradeGov = input.availableGovernments.length > 0 && isChiefdom

  // Milestone / opportunity-cost gaps
  const gaps: MacroPacingGap[] = []
  const citiesCount = input.cities.length
  const totalPopulation = input.cities.reduce((acc, c) => acc + c.population, 0)
  const settlersCount = input.units.filter((u) => u.type === 'UNIT_SETTLER').length
  const buildingSettler = input.cities.some((c) => c.productionType === 'UNIT_SETTLER')
  const hasDistrictTelemetry =
    citiesCount > 0 &&
    (Object.keys(input.cityDistricts || {}).length > 0 ||
      input.placementCandidates.length > 0 ||
      Object.keys(input.availableProduction || {}).length > 0)

  if (pantheonStatus === 'no_faith_source' && input.turn >= scaledTurn(18, sf)) {
    gaps.push({
      code: 'delayed_pantheon',
      severity: 'medium',
      summary: `至 T${input.turn} 仍无信仰来源（信仰 ${faith ?? 0}/25，+0/回合），万神殿节奏落后`,
    })
  }

  if (hasDistrictTelemetry) {
    const wantsScience = !victoryGoal || victoryGoal.includes('科技') || victoryGoal.includes('征服') || victoryGoal.includes('均衡')
    const wantsHoly = victoryGoal.includes('宗教') || victoryGoal.includes('文化')

    if (wantsScience && campus === 0 && input.turn >= scaledTurn(45, sf)) {
      gaps.push({
        code: 'delayed_campus',
        severity: 'medium',
        summary: `至 T${input.turn} 仍未动工或建成学院（当前 0 座），科技发育明显偏晚`,
      })
    }
    if (wantsHoly && holySite === 0 && input.turn >= scaledTurn(40, sf)) {
      gaps.push({
        code: 'delayed_holy_site',
        severity: 'medium',
        summary: `至 T${input.turn} 仍未动工或建成圣地（当前 0 座），易错失大先知与信仰节奏`,
      })
    }
    if (commercial === 0 && input.turn >= scaledTurn(65, sf)) {
      gaps.push({
        code: 'delayed_commercial',
        severity: 'medium',
        summary: `至 T${input.turn} 仍无商业中心/港口（当前 0 座），回合金与商路容量不足`,
      })
    }
    if (specialtyTotal === 0 && input.turn >= scaledTurn(48, sf)) {
      gaps.push({
        code: 'delayed_core_districts',
        severity: 'medium',
        summary: `至 T${input.turn} 尚无任何专业区域落地或动工，应尽早拍地锁造价`,
      })
    }
  }

  if (needsTrader && input.turn >= scaledTurn(25, sf)) {
    gaps.push({
      code: 'unused_trade_route',
      severity: 'info',
      summary: `存在 ${tradeUnused} 条空闲商路槽（${tradeUsed}/${tradeCapacity}）且无商人在场或在建`,
    })
  }

  if (canUpgradeGov && input.turn >= scaledTurn(45, sf)) {
    gaps.push({
      code: 'delayed_government',
      severity: 'medium',
      summary: `至 T${input.turn} 仍停留在酋邦政体且已有高级政体可切换`,
    })
  }

  if (citiesCount > 0 && citiesCount <= 2 && settlersCount === 0 && !buildingSettler && input.turn >= scaledTurn(55, sf)) {
    gaps.push({
      code: 'slow_expansion_mid',
      severity: 'medium',
      summary: `至 T${input.turn} 仅有 ${citiesCount} 座城市且未在训练开拓者，中期铺城节奏落后`,
    })
  }

  return {
    turn: input.turn,
    speedFactor: sf,
    citiesCount,
    totalPopulation,
    settlersCount,
    tradersCount,
    buildingTrader,
    districts: {
      campus,
      holySite,
      commercial,
      theater,
      industrial,
      encampment,
      governmentPlaza,
      specialtyTotal,
      underConstruction,
    },
    citiesWithOpenDistrictSlot,
    districtOpportunities,
    pantheon: {
      status: pantheonStatus,
      faith,
      faithPerTurn,
      canSlotGodKing,
      godKingSlotted,
      needsFaithAttention,
      hint: pantheonHint,
    },
    trade: {
      used: tradeUsed,
      capacity: tradeCapacity,
      unused: tradeUnused,
      needsTrader,
    },
    government: {
      current: currentGov,
      isChiefdom,
      canUpgrade: canUpgradeGov,
    },
    gaps,
  }
}

export function buildMacroDecisionHints(
  inspect: LiveInspectResult,
  victoryGoal = '',
  pantheonChosenInHistory = false,
) {
  const macro = analyzeMacroState(macroInputFromInspect(inspect), {
    victoryGoal,
    pantheonChosenInHistory,
  })
  return {
    pantheon_window: macro.pantheon.needsFaithAttention
      ? {
          status: macro.pantheon.status,
          faith: macro.pantheon.faith,
          faith_per_turn: macro.pantheon.faithPerTurn,
          can_slot_god_king: macro.pantheon.canSlotGodKing,
          hint: macro.pantheon.hint,
        }
      : null,
    district_opportunities: macro.districtOpportunities.slice(0, 4).map((d) => ({
      city_id: d.city_id,
      city_name: d.city_name,
      item: d.item,
      name: d.item_name,
      priority: d.priority,
      turns: d.turns,
      sample_tiles: d.sample_tiles,
    })),
    unused_trade_routes: macro.trade.needsTrader ? macro.trade.unused : 0,
    pacing_gaps: macro.gaps.slice(0, 3).map((g) => g.summary),
    macro,
  }
}
