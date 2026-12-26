/** Actual city measurements. Missing fields remain unknown on older saves or failed probes. */
export interface CityTelemetry {
  housing?: number | null
  amenities?: number | null
  amenities_needed?: number | null
  food_surplus?: number | null
  food_stored?: number | null
  food_threshold?: number | null
  turns_until_growth?: number | null
  turns_until_starvation?: number | null
  happiness?: number | null
  loyalty_per_turn?: number | null
  production_cost?:number|null
  production_progress?:number|null
  power_required?:number|null
  power_supplied?:number|null
  culture?:number|null
  faith?:number|null
  occupied?:number|null
  under_siege?:number|null
  turns_to_rebel?:number|null
}

export interface TerminalResult {own_team:number;winner_team:number;victory_type:string;eliminated:boolean}

export function gameOutcome(result: TerminalResult | undefined): 'won' | 'lost' | null {
  if (!result) return null
  if (result.eliminated === true) return 'lost'
  const validTeam = (id: number) => Number.isSafeInteger(id) && id >= 0
  if (!validTeam(result.own_team) || !validTeam(result.winner_team)) return null
  return result.winner_team === result.own_team ? 'won' : 'lost'
}

export type VictoryProgress = Record<string, Record<string, number>>

export function knownNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const telemetryKeys = [
  'housing', 'amenities', 'amenities_needed', 'food_surplus', 'food_stored', 'food_threshold',
  'turns_until_growth', 'turns_until_starvation', 'happiness', 'loyalty_per_turn',
  'production_cost','production_progress','power_required','power_supplied','culture','faith',
  'occupied', 'under_siege', 'turns_to_rebel',
] as const

export function cityTelemetry(input: CityTelemetry): CityTelemetry {
  return Object.fromEntries(telemetryKeys.map(key => [key, knownNumber(input[key])]))
}

export function housingGrowthFactor(housingRoom: number): number {
  return housingRoom <= -5 ? 0 : housingRoom <= 0 ? 0.25 : housingRoom < 2 ? 0.5 : 1
}

export interface AmenityTierInfo {
  tier: 'ecstatic' | 'happy' | 'content' | 'displeased' | 'unhappy' | 'unrest' | 'revolt'
  labelZh: string
  nonFoodModifier: number
}

/** Gathering Storm Aug/Dec 2020 patch amenity tiers. Returns null when balance is unknown. */
export function amenityTier(balance: number | null): AmenityTierInfo | null {
  if (balance == null || !Number.isFinite(balance)) return null
  if (balance >= 5) return { tier: 'ecstatic', labelZh: '欣喜若狂', nonFoodModifier: 0.2 }
  if (balance >= 3) return { tier: 'happy', labelZh: '快乐', nonFoodModifier: 0.1 }
  if (balance >= 0) return { tier: 'content', labelZh: '满足', nonFoodModifier: 0 }
  if (balance >= -2) return { tier: 'displeased', labelZh: '不满', nonFoodModifier: -0.1 }
  if (balance >= -4) return { tier: 'unhappy', labelZh: '不快乐', nonFoodModifier: -0.2 }
  if (balance >= -6) return { tier: 'unrest', labelZh: '动荡', nonFoodModifier: -0.3 }
  return { tier: 'revolt', labelZh: '叛乱', nonFoodModifier: -0.4 }
}

const HOUSING_ITEM_BONUS: Record<string, { housing: number; food: number }> = {
  BUILDING_GRANARY: { housing: 2, food: 1 },
  BUILDING_SEWER: { housing: 2, food: 0 },
  DISTRICT_AQUEDUCT: { housing: 2, food: 0 },
}

function simulateTurnsToGrow(args: {
  foodStored: number
  foodThreshold: number
  netFood: number
  housingRoom: number
  extraHousing: number
  extraFood: number
  buildTurns: number
  maxTurns?: number
}): number | null {
  const maxTurns = args.maxTurns ?? 60
  let food = args.foodStored
  for (let t = 1; t <= maxTurns; t++) {
    const active = t > args.buildTurns
    const room = args.housingRoom + (active ? args.extraHousing : 0)
    const net = args.netFood + (active ? args.extraFood : 0)
    if (net <= 0) {
      if (!active) {
        food += net
        continue
      }
      return null
    }
    food += net * housingGrowthFactor(room)
    if (food >= args.foodThreshold) return t
  }
  return null
}

export interface HousingOptionComparison {
  keepCurrentTurns: number | null
  nextDistrictPopulation: number
  unlocksDistrictOnGrow: boolean
  options: Array<{
    item: string
    mode: 'produce' | 'buy_gold'
    buildTurns: number
    cost: number | null
    turnsToGrow: number | null
    turnsSaved: number | null
    unlocksDistrictSlot: boolean
  }>
  bestOption: HousingOptionComparison['options'][number] | null
  horizon5FoodDelta: number | null
  horizon15FoodDelta: number | null
  horizon30FoodDelta: number | null
}

/**
 * Deterministic growth simulator comparing keeping current production vs building/buying housing.
 * Returns null if any required telemetry field is missing.
 */
export function compareHousingOptions(
  city: CityTelemetry & { population?: number },
  productionOptions?: Array<{ item: string; turns?: number; cost?: number; progress?: number }>,
  purchaseOptions?: Array<{ item: string; currency: string; cost: number }>,
  gold?: number | null,
): HousingOptionComparison | null {
  const pop = knownNumber(city.population)
  const housing = knownNumber(city.housing)
  const netFood = knownNumber(city.food_surplus)
  const stored = knownNumber(city.food_stored)
  const threshold = knownNumber(city.food_threshold)
  if (pop == null || housing == null || netFood == null || stored == null || threshold == null) return null

  const housingRoom = housing - pop
  const nextDistrictPopulation = pop < 1 ? 1 : 1 + (Math.floor((pop - 1) / 3) + 1) * 3
  const unlocksDistrictOnGrow = pop + 1 === nextDistrictPopulation
  const keepCurrentTurns = simulateTurnsToGrow({
    foodStored: stored,
    foodThreshold: threshold,
    netFood,
    housingRoom,
    extraHousing: 0,
    extraFood: 0,
    buildTurns: 0,
  })

  const options: HousingOptionComparison['options'] = []
  for (const opt of productionOptions ?? []) {
    const bonus = HOUSING_ITEM_BONUS[opt.item]
    if (!bonus || opt.turns == null || !Number.isFinite(opt.turns) || opt.turns < 0) continue
    const buildTurns = Math.ceil(opt.turns)
    const turnsToGrow = simulateTurnsToGrow({
      foodStored: stored,
      foodThreshold: threshold,
      netFood,
      housingRoom,
      extraHousing: bonus.housing,
      extraFood: bonus.food,
      buildTurns,
    })
    const turnsSaved = keepCurrentTurns != null && turnsToGrow != null ? keepCurrentTurns - turnsToGrow : null
    options.push({
      item: opt.item,
      mode: 'produce',
      buildTurns,
      cost: knownNumber(opt.cost),
      turnsToGrow,
      turnsSaved,
      unlocksDistrictSlot: unlocksDistrictOnGrow && (turnsSaved ?? 0) > 0,
    })
  }
  const availableGold = knownNumber(gold)
  if (availableGold != null) {
    for (const opt of purchaseOptions ?? []) {
      const bonus = HOUSING_ITEM_BONUS[opt.item]
      if (!bonus || opt.currency !== 'gold' || !Number.isFinite(opt.cost) || opt.cost > availableGold) continue
      const turnsToGrow = simulateTurnsToGrow({
        foodStored: stored,
        foodThreshold: threshold,
        netFood,
        housingRoom,
        extraHousing: bonus.housing,
        extraFood: bonus.food,
        buildTurns: 0,
      })
      const turnsSaved = keepCurrentTurns != null && turnsToGrow != null ? keepCurrentTurns - turnsToGrow : null
      options.push({
        item: opt.item,
        mode: 'buy_gold',
        buildTurns: 0,
        cost: opt.cost,
        turnsToGrow,
        turnsSaved,
        unlocksDistrictSlot: unlocksDistrictOnGrow && (turnsSaved ?? 0) > 0,
      })
    }
  }

  options.sort((a, b) => {
    const at = a.turnsToGrow ?? 999
    const bt = b.turnsToGrow ?? 999
    if (at !== bt) return at - bt
    return a.buildTurns - b.buildTurns
  })
  const bestOption = options[0] ?? null
  const foodGainOver = (horizon: number) => {
    if (!bestOption) return null
    const bonus = HOUSING_ITEM_BONUS[bestOption.item]
    if (!bonus) return null
    const sumFood = (extraHousing: number, extraFood: number, buildTurns: number) => {
      let total = 0
      for (let t = 1; t <= horizon; t++) {
        const active = t > buildTurns
        const net = netFood + (active ? extraFood : 0)
        if (net <= 0) continue
        total += net * housingGrowthFactor(housingRoom + (active ? extraHousing : 0))
      }
      return total
    }
    const base = sumFood(0, 0, 0)
    const cand = sumFood(bonus.housing, bonus.food, bestOption.buildTurns)
    return Math.round((cand - base) * 10) / 10
  }

  return {
    keepCurrentTurns,
    nextDistrictPopulation,
    unlocksDistrictOnGrow,
    options,
    bestOption,
    horizon5FoodDelta: foodGainOver(5),
    horizon15FoodDelta: foodGainOver(15),
    horizon30FoodDelta: foodGainOver(30),
  }
}

export interface CityAmenityDelta {
  cityId: number
  name: string
  before: AmenityTierInfo
  after: AmenityTierInfo
  crossed: boolean
  modifierDelta: number
  estimatedYieldDelta: {
    science: number | null
    culture: number | null
    production: number | null
    gold: number | null
    faith: number | null
  }
}

/**
 * Estimates which cities cross Gathering Storm amenity tiers for a uniform delta (e.g. +1 from buying
 * a luxury, -1 from selling a copy). Uses city yields as an approximation of affected non-food output.
 */
export function estimateEmpireAmenityDelta(
  cities: Array<CityTelemetry & {
    id?: number
    name?: string
    science?: number | null
    culture?: number | null
    production?: number | null
    productionYield?: number | null
    gold?: number | null
    faith?: number | null
  }>,
  deltaPerCity = 1,
) {
  const crossedCities: CityAmenityDelta[] = []
  let observedCities = 0
  const totalYieldDelta = { science: 0, culture: 0, production: 0, gold: 0, faith: 0 }
  for (const city of cities) {
    const supply = knownNumber(city.amenities)
    const need = knownNumber(city.amenities_needed)
    if (supply == null || need == null) continue
    observedCities++
    const before = amenityTier(supply - need)!
    const after = amenityTier(supply - need + deltaPerCity)!
    const modifierDelta = Math.round((after.nonFoodModifier - before.nonFoodModifier) * 100) / 100
    if (before.tier === after.tier) continue
    const scale = (v: unknown) => {
      const n = knownNumber(v)
      return n == null ? null : Math.round(n * modifierDelta * 100) / 100
    }
    const prod = city.productionYield ?? city.production
    const estimatedYieldDelta = {
      science: scale(city.science),
      culture: scale(city.culture),
      production: scale(prod),
      gold: scale(city.gold),
      faith: scale(city.faith),
    }
    totalYieldDelta.science += estimatedYieldDelta.science ?? 0
    totalYieldDelta.culture += estimatedYieldDelta.culture ?? 0
    totalYieldDelta.production += estimatedYieldDelta.production ?? 0
    totalYieldDelta.gold += estimatedYieldDelta.gold ?? 0
    totalYieldDelta.faith += estimatedYieldDelta.faith ?? 0
    crossedCities.push({
      cityId: city.id ?? 0,
      name: city.name ?? '',
      before,
      after,
      crossed: true,
      modifierDelta,
      estimatedYieldDelta,
    })
  }
  const round2 = (n: number) => Math.round(n * 100) / 100
  return {
    deltaPerCity,
    observedCities,
    totalCities: cities.length,
    crossedCities,
    totalYieldDelta: observedCities > 0 ? {
      science: round2(totalYieldDelta.science),
      culture: round2(totalYieldDelta.culture),
      production: round2(totalYieldDelta.production),
      gold: round2(totalYieldDelta.gold),
      faith: round2(totalYieldDelta.faith),
    } : null,
  }
}

export function cityHealth(city: CityTelemetry & { population?: number; loyalty?: number | null }) {
  const pop = knownNumber(city.population)
  const housing = knownNumber(city.housing)
  const supply = knownNumber(city.amenities)
  const need = knownNumber(city.amenities_needed)
  const housingRoom = housing == null || pop == null ? null : housing - pop
  const amenityBalance = supply == null || need == null ? null : supply - need
  const netFood = knownNumber(city.food_surplus)
  const growthFactor = housingRoom == null ? null : housingGrowthFactor(housingRoom)
  const stored = knownNumber(city.food_stored)
  const threshold = knownNumber(city.food_threshold)
  const foodRemaining = stored == null || threshold == null ? null : Math.max(0,threshold-stored)
  const loyalty = knownNumber(city.loyalty)
  const loyaltyChange = knownNumber(city.loyalty_per_turn)
  const turnsToRebel = knownNumber(city.turns_to_rebel)
  return {
    housingRoom, amenityBalance, amenityTier: amenityTier(amenityBalance),
    netFood, growthFactor, foodRemaining,
    observedTurnsToGrowth:knownNumber(city.turns_until_growth),
    hypotheticalTurnsWithoutHousingPenalty:foodRemaining!=null&&netFood!=null&&netFood>0&&growthFactor!=null&&growthFactor<1
      ? Math.ceil(foodRemaining/netFood):null,
    nextDistrictPopulation: pop == null ? null : pop < 1 ? 1 : 1 + (Math.floor((pop - 1) / 3) + 1) * 3,
    growthLimited: growthFactor == null || netFood == null ? null : netFood > 0 && growthFactor < 1,
    occupied: city.occupied == null ? null : city.occupied > 0,
    underSiege: city.under_siege == null ? null : city.under_siege > 0,
    turnsToRebel,
    loyaltyRisk: loyalty == null || loyaltyChange == null
      ? (turnsToRebel != null && turnsToRebel > 0 ? turnsToRebel <= 10 : null)
      : loyaltyChange < 0 && loyalty / -loyaltyChange <= 10,
  }
}

export function cityHealthSummary(cities: Array<CityTelemetry & { population?: number; loyalty?: number | null }>) {
  const rows = cities.map(cityHealth)
  const countFlag = (values: Array<boolean | null>) => {
    const known = values.filter(v => v != null)
    return { count: known.length ? known.filter(Boolean).length : null, known: known.length, total: rows.length }
  }
  return {
    housingLimited: countFlag(rows.map(r => r.growthLimited)),
    amenityDeficit: countFlag(rows.map(r => r.amenityBalance == null ? null : r.amenityBalance < 0)),
    starving: countFlag(rows.map(r => r.netFood == null ? null : r.netFood < 0)),
    loyaltyRisk: countFlag(rows.map(r => r.loyaltyRisk)),
    total: rows.length,
  }
}

export const victoryTypeByGoal: Record<string, string> = {
  科技胜利: 'VICTORY_TECHNOLOGY', 文化胜利: 'VICTORY_CULTURE',
  征服胜利: 'VICTORY_CONQUEST', 宗教胜利: 'VICTORY_RELIGIOUS',
  外交胜利: 'VICTORY_DIPLOMATIC', 分数胜利: 'VICTORY_SCORE',
}

const victoryComponents:Record<string,[string,string]> = {
  VICTORY_TECHNOLOGY:['science_points','science_needed'],
  VICTORY_CULTURE:['visiting_tourists','tourists_needed'],
  VICTORY_CONQUEST:['original_capitals','capitals_needed'],
  VICTORY_RELIGIOUS:['converted_civs','religion_needed'],
  VICTORY_DIPLOMATIC:['diplomatic_points','diplomatic_needed'],
}
export function victorySummary(progress: VictoryProgress | undefined, player: number, goal: string) {
  const type = victoryTypeByGoal[goal]
  const ownData=progress?.[String(player)]
  const disabled=type && ownData?.["enabled_"+type]===0
  const ratio=(data:Record<string,number>|undefined) => {
    const keys=type?victoryComponents[type]:undefined
    if (!keys) return null
    const a=knownNumber(data?.[keys[0]]), b=knownNumber(data?.[keys[1]])
    return a==null||b==null||b<=0?null:Math.round(Math.min(1,a/b)*1000)/10
  }
  const ownPercent=disabled?null:ratio(ownData)
  const value=(data:Record<string,number>|undefined) => disabled?null:ownPercent!=null ? ratio(data) :
    type ? knownNumber(data?.[type] ?? (type==='VICTORY_SCORE'?data?.score:undefined)) : null
  const own=value(ownData)
  const rivals=Object.entries(progress||{}).filter(([id])=>id!==String(player))
    .map(([id,scores])=>({player:Number(id),score:value(scores)})).filter(r=>r.score!=null)
    .sort((a,b)=>b.score!-a.score!)
  return {type:type||null,own,ownPercent,unit:ownPercent!=null?'percent':'game',leadingRival:rivals[0]??null,
    observedRivals:rivals.length,details:ownData??null}
}
