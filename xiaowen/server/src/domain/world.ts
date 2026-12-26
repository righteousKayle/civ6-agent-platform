import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pool } from '../db.js'
import { CONFIG } from '../config.js'
import {
  fetchLiveSnapshot,
  type LiveGameMode,
  type LiveGameStateResult,
  type LiveInspectDialogue,
  type LiveInspectResult,
  type LiveMatchMeta,
} from '../bridge/mcpClient.js'

export interface WorldUnit {
  id: number
  type: string
  x: number
  y: number
  moves: number
  damage: number
  activity: number
  autoExplore?: boolean
}

import { cityTelemetry, knownNumber, type CityTelemetry, type VictoryProgress, type TerminalResult } from "./cityHealth.js"

export interface WorldCity extends CityTelemetry {
  id: number
  name: string
  x: number
  y: number
  population: number
  productionType: string
  productionHash: number
  turnsLeft: number
  food: number
  productionYield: number
  productionObserved?: boolean
  science: number
  gold: number
  defense: number
  loyalty: number | null
}

export type ObservationQuality = 'trusted' | 'degraded'

export interface WorldState {
  observationId: string
  host: string
  session: string
  player: number
  turn: number
  ruleset: string
  gameModes?: LiveGameMode[]
  matchMeta?: LiveMatchMeta | null
  stateVersion: string
  observedAt: string
  quality: ObservationQuality
  warnings: string[]
  active: boolean
  blocker: string
  canEnd: boolean
  finished: boolean
  dialogue: LiveInspectDialogue | null
  research: string | null
  civic: string | null
  policies: string[]
  availableResearch: string[]
  availableCivics: string[]
  availableProduction: Record<string, string[]>
  productionOptions?: LiveInspectResult["production_options"]
  researchDetails?: LiveInspectResult["research_details"]
  techPrerequisites?: LiveInspectResult["tech_prerequisites"]
  strategicContext?: LiveInspectResult["strategic_context"]
  settlerSites?: LiveInspectResult["settler_sites"]
  revealedMapResources?: LiveInspectResult['revealed_map_resources']
  purchaseOptions?: LiveInspectResult['purchase_options']
  terminal?: TerminalResult
  techCount?: number
  civicCount?: number
  militaryStrength?: number
  victoryProgress?: VictoryProgress
  cityBuildings?: LiveInspectResult['city_buildings']
  availablePolicies: Record<string, string[]>
  availableGovernments: string[]
  readyUnit: number | null
  readyUnitActions: string[]
  unitActions?: Record<string, string[]>
  unitMoveOptions?: LiveInspectResult['unit_move_options']
  unitExperience?: LiveInspectResult['unit_experience']
  combatObserved: boolean
  combatError: string | null
  units: Record<string, WorldUnit>
  cities: Record<string, WorldCity>
  economy: NonNullable<LiveInspectResult['economy']> | null
  cityStates: NonNullable<LiveInspectResult['city_states']>
  metCivs: NonNullable<LiveInspectResult['met_civs']>
  visibleHostiles: NonNullable<LiveInspectResult['visible_hostiles']>
  attackOptions: NonNullable<LiveInspectResult['attack_options']>
  builderTasks: NonNullable<LiveInspectResult['builder_tasks']>
  builderChops?: NonNullable<LiveInspectResult['builder_chops']>
  cityTiles?: LiveInspectResult['city_tiles']
  placementCandidates?: NonNullable<LiveInspectResult['placement_candidates']>
  cityDistricts?: Record<string, string[]>
  builtWonders?: NonNullable<LiveInspectResult['built_wonders']>
  activeWonderSites?: NonNullable<LiveInspectResult['active_wonder_sites']>
  activeDistrictSites?: NonNullable<LiveInspectResult['active_district_sites']>
  completedDistrictSites?: NonNullable<LiveInspectResult['completed_district_sites']>
  mapInfo?: LiveInspectResult['map_info']
  naturalWonders?: NonNullable<LiveInspectResult['natural_wonders']>
  diplomacyDetails?: NonNullable<LiveInspectResult['diplomacy_details']>
  extraLuxuries?: Record<string, number>
  luxuryResources?: Record<string, number>
  strategicResources?: Record<string, { amount: number; per_turn: number }>
  governors?: LiveInspectResult['governors']
  greatPeople?: NonNullable<LiveInspectResult['great_people']>
  dedications?: LiveInspectResult['dedications']
  religion?: LiveInspectResult['religion']
  spyTasks?: LiveInspectResult['spy_tasks']
  worldCongress?: LiveInspectResult['world_congress']
  unitUpgrades?: NonNullable<LiveInspectResult['unit_upgrades']>
  unitPromotions?: NonNullable<LiveInspectResult['unit_promotions']>
  trade?: LiveInspectResult['trade']
}

export function sameGame(a: WorldState, b: WorldState): boolean {
  return a.session === b.session && a.player === b.player && a.host === b.host
}

export type ObservationBuildResult =
  | {
      ok: true
      world: WorldState
      rawState: LiveGameStateResult
      rawInspect: LiveInspectResult
    }
  | {
      ok: false
      code:
        | 'disconnected'
        | 'empty_game'
        | 'inspect_error'
        | 'transition'
        | 'session_mismatch'
        | 'turn_mismatch'
        | 'needs_snapshot'
      transition: boolean
      detail: string
    }

function sanitizeGameState(state: LiveGameStateResult): LiveGameStateResult {
  if (!state?.game) return state
  const { control_token: _ignored, ...safeGame } = state.game
  return {
    ...state,
    game: safeGame,
  }
}

export function buildWorldStateFromBridge(
  state: LiveGameStateResult | null | undefined,
  inspect: LiveInspectResult | null | undefined,
  options: { observationId?: string; observedAt?: string } = {}
): ObservationBuildResult {
  if (!state || state.connection !== 'connected') {
    return {
      ok: false,
      code: 'disconnected',
      transition: false,
      detail: `游戏采集桥接未连接（connection=${state?.connection || 'unknown'}）`,
    }
  }

  if (state.sync?.needs_snapshot) {
    return {
      ok: false,
      code: 'needs_snapshot',
      transition: true,
      detail: `采集层等待同步恢复快照（${String(state.sync.reason || 'needs_snapshot')}）`,
    }
  }

  if (!state.game || !state.game.session || typeof state.game.turn !== 'number' || state.game.turn <= 0) {
    return {
      ok: false,
      code: 'empty_game',
      transition: false,
      detail: '尚未同步到有效的已加载对局快照（session 或 turn 缺失）',
    }
  }

  if (!inspect || typeof inspect !== 'object') {
    return {
      ok: false,
      code: 'inspect_error',
      transition: false,
      detail: 'inspect_game 未返回有效观测结果',
    }
  }

  if (inspect.error) {
    return {
      ok: false,
      code: inspect.transition ? 'transition' : 'inspect_error',
      transition: Boolean(inspect.transition),
      detail: `实机探针返回异常：${inspect.error}`,
    }
  }

  if (!inspect.session || inspect.session !== state.game.session) {
    return {
      ok: false,
      code: 'session_mismatch',
      transition: true,
      detail: `两路观测会话不一致：state=${state.game.session}，inspect=${inspect.session || '空'}`,
    }
  }

  if (typeof inspect.turn !== 'number' || inspect.turn !== state.game.turn) {
    return {
      ok: false,
      code: 'turn_mismatch',
      transition: true,
      detail: `两路观测回合不一致：state=T${state.game.turn}，inspect=T${String(inspect.turn)}`,
    }
  }

  const warnings: string[] = []
  if (inspect.combat_observed === false) {
    warnings.push(`战斗视野探针未观测：${inspect.combat_error || 'combat_observed=false'}`)
  }

  const stateCitiesById = new Map((state.game.cities || []).map((c) => [c.id, c]))
  const units: Record<string, WorldUnit> = {}
  for (const [idStr, u] of Object.entries(inspect.units || {})) {
    const id = Number(idStr)
    if (!Number.isFinite(id)) continue
    units[String(id)] = {
      id,
      type: String(u.type || 'UNIT_UNKNOWN'),
      x: Number(u.x ?? 0),
      y: Number(u.y ?? 0),
      moves: Number(u.moves ?? 0),
      damage: Number(u.damage ?? 0),
      activity: Number(u.activity ?? -1),
      ...(typeof u.auto_explore === 'boolean'
        ? { autoExplore: u.auto_explore }
        : typeof (u as { autoExplore?: boolean }).autoExplore === 'boolean'
        ? { autoExplore: (u as { autoExplore?: boolean }).autoExplore }
        : {}),
    }
  }

  const cities: Record<string, WorldCity> = {}
  for (const [idStr, c] of Object.entries(inspect.cities || {})) {
    const id = Number(idStr)
    if (!Number.isFinite(id)) continue
    const rawC = c as Record<string, unknown>
    const stateCity = stateCitiesById.get(id)
    const prodType =
      c.production_type && c.production_type !== '-'
        ? c.production_type
        : typeof c.production === 'string' && c.production !== '-'
        ? c.production
        : ''
    cities[String(id)] = {
      id,
      name: c.name || stateCity?.name || `City#${id}`,
      x: Number(c.x ?? 0),
      y: Number(c.y ?? 0),
      population: Number(c.population ?? 1),
      productionType: prodType,
      productionHash: Number(c.production_hash ?? 0),
      turnsLeft: Number(c.turns_left ?? 0),
      food: Number(rawC.food ?? 0),
      productionObserved: Number.isFinite(rawC.production) || Number.isFinite(c.production_yield),
      productionYield: typeof rawC.production === 'number' ? rawC.production : Number(c.production_yield ?? 0),
      science: Number(rawC.science ?? 0),
      gold: Number(rawC.gold ?? 0),
      defense: Number(c.defense ?? 0),
      loyalty: knownNumber(c.loyalty),
      ...cityTelemetry(c),
    }
  }

  const observationId = options.observationId || `obs-${randomUUID()}`
  const observedAt = options.observedAt || new Date().toISOString()

  const matchMeta = inspect.match_meta ?? state.game.match_meta ?? null
  const gameModes = Array.isArray(inspect.game_modes)
    ? inspect.game_modes
    : Array.isArray(matchMeta?.game_modes)
    ? matchMeta.game_modes
    : Array.isArray(state.game.game_modes)
    ? state.game.game_modes
    : []

  const world: WorldState = {
    observationId,
    host: state.host || CONFIG.defaultGameHost,
    session: inspect.session,
    player: Number(state.game.player ?? 0),
    turn: inspect.turn,
    ruleset: inspect.ruleset || matchMeta?.ruleset || state.game.ruleset || 'RULESET_EXPANSION_2',
    gameModes,
    matchMeta,
    stateVersion: state.game.state_version != null ? String(state.game.state_version) : '',
    observedAt,
    quality: warnings.length > 0 ? 'degraded' : 'trusted',
    warnings,
    active: Boolean(inspect.active),
    blocker: String(inspect.blocker || 'UNKNOWN'),
    canEnd: Boolean(inspect.can_end),
    finished: Boolean(inspect.finished),
    dialogue: inspect.dialogue ?? null,
    research: inspect.research ?? null,
    civic: inspect.civic ?? null,
    policies: Array.isArray(inspect.policies) ? [...inspect.policies] : [],
    availableResearch: Array.isArray(inspect.available_research) ? [...inspect.available_research] : [],
    availableCivics: Array.isArray(inspect.available_civics) ? [...inspect.available_civics] : [],
    availableProduction: inspect.available_production || {},
    purchaseOptions: inspect.purchase_options,
    productionOptions:inspect.production_options,
    researchDetails:inspect.research_details,
    techPrerequisites: inspect.tech_prerequisites,
    strategicContext:inspect.strategic_context,
    settlerSites:inspect.settler_sites,
    revealedMapResources: Array.isArray(inspect.revealed_map_resources) ? [...inspect.revealed_map_resources] : [],
    cityBuildings: inspect.city_buildings,
    victoryProgress: inspect.victory_progress,
    militaryStrength: inspect.military_strength,
    terminal:inspect.terminal,
    techCount:inspect.tech_count,
    civicCount:inspect.civic_count,
    availablePolicies: inspect.available_policies || {},
    availableGovernments: Array.isArray(inspect.available_governments) ? [...inspect.available_governments] : [],
    readyUnit: inspect.ready_unit ?? null,
    readyUnitActions: Array.isArray(inspect.ready_unit_actions) ? [...inspect.ready_unit_actions] : [],
    unitActions: inspect.unit_actions || {},
    unitMoveOptions: inspect.unit_move_options,
    unitExperience: inspect.unit_experience,
    combatObserved: inspect.combat_observed !== false,
    combatError: inspect.combat_observed === false ? String(inspect.combat_error || 'unknown') : null,
    units,
    cities,
    economy: inspect.economy ?? null,
    cityStates: Array.isArray(inspect.city_states) ? [...inspect.city_states] : [],
    metCivs: Array.isArray(inspect.met_civs) ? [...inspect.met_civs] : [],
    visibleHostiles: Array.isArray(inspect.visible_hostiles) ? [...inspect.visible_hostiles] : [],
    attackOptions: Array.isArray(inspect.attack_options) ? [...inspect.attack_options] : [],
    builderTasks: Array.isArray(inspect.builder_tasks) ? [...inspect.builder_tasks] : [],
    builderChops: Array.isArray(inspect.builder_chops) ? [...inspect.builder_chops] : undefined,
    cityTiles: inspect.city_tiles || undefined,
    placementCandidates: Array.isArray(inspect.placement_candidates) ? [...inspect.placement_candidates] : [],
    cityDistricts: inspect.city_districts || {},
    builtWonders: Array.isArray(inspect.built_wonders) ? [...inspect.built_wonders] : [],
    activeWonderSites: Array.isArray(inspect.active_wonder_sites) ? [...inspect.active_wonder_sites] : [],
    activeDistrictSites: Array.isArray(inspect.active_district_sites) ? [...inspect.active_district_sites] : [],
    completedDistrictSites: Array.isArray(inspect.completed_district_sites) ? [...inspect.completed_district_sites] : [],
    mapInfo: inspect.map_info,
    naturalWonders: Array.isArray(inspect.natural_wonders) ? [...inspect.natural_wonders] : [],
    diplomacyDetails: Array.isArray(inspect.diplomacy_details) ? [...inspect.diplomacy_details] : [],
    extraLuxuries: inspect.extra_luxuries || {},
    luxuryResources: inspect.luxury_resources,
    strategicResources: inspect.strategic_resources || {},
    governors: inspect.governors,
    greatPeople: Array.isArray(inspect.great_people) ? [...inspect.great_people] : [],
    dedications: inspect.dedications,
    religion: inspect.religion,
    spyTasks: Array.isArray(inspect.spy_tasks) ? [...inspect.spy_tasks] : undefined,
    worldCongress: inspect.world_congress,
    unitUpgrades: Array.isArray(inspect.unit_upgrades) ? [...inspect.unit_upgrades] : [],
    unitPromotions: Array.isArray(inspect.unit_promotions) ? [...inspect.unit_promotions] : [],
    trade: inspect.trade,
  }

  return {
    ok: true,
    world,
    rawState: sanitizeGameState(state),
    rawInspect: inspect,
  }
}

export async function captureTrustedWorldState(
  options: {
    fetcher?: typeof fetchLiveSnapshot
    maxAttempts?: number
    retryDelayMs?: number
    snapshotRecoveryWaitMs?: number
  } = {}
): Promise<ObservationBuildResult> {
  const fetcher = options.fetcher || fetchLiveSnapshot
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 350)
  const snapshotRecoveryWaitMs = Math.max(0, options.snapshotRecoveryWaitMs ?? 12000)
  let recoveryDeadline: number | undefined

  let lastResult: ObservationBuildResult = {
    ok: false,
    code: 'inspect_error',
    transition: false,
    detail: '未获取到观测快照',
  }

  let attempt = 0
  while (attempt < maxAttempts) {
    try {
      const { state, inspect } = await fetcher()
      const built = buildWorldStateFromBridge(state, inspect)
      if (built.ok) return built
      lastResult = built
      if (built.code === 'needs_snapshot' && snapshotRecoveryWaitMs > 0) {
        recoveryDeadline ??= performance.now() + snapshotRecoveryWaitMs
        const remainingMs = recoveryDeadline - performance.now()
        if (remainingMs <= 0) return built
        await sleep(Math.min(retryDelayMs || 750, remainingMs))
        continue
      }
      if (!built.transition) return built
    } catch (err) {
      lastResult = {
        ok: false,
        code: 'inspect_error',
        transition: false,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
    attempt++
    if (attempt < maxAttempts && retryDelayMs > 0) await sleep(retryDelayMs)
  }

  return lastResult
}

export async function persistObservation(world: WorldState, matchId?: string): Promise<void> {
  await pool.query(
    `INSERT INTO observations (
       id, match_id, host, session, player, turn_number, ruleset, state_version, quality, world_json, observed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     ON CONFLICT (id) DO NOTHING`,
    [
      world.observationId,
      matchId ?? null,
      world.host,
      world.session,
      world.player,
      world.turn,
      world.ruleset,
      world.stateVersion,
      world.quality,
      JSON.stringify(world),
      world.observedAt,
    ]
  )
}

export function restoreInspect(w: WorldState): LiveInspectResult {
  return {
    session: w.session,
    turn: w.turn,
    active: w.active,
    blocker: w.blocker,
    can_end: w.canEnd,
    finished: w.finished,
    research: w.research,
    civic: w.civic,
    available_research: w.availableResearch,
    available_civics: w.availableCivics,
    policies: w.policies,
    dialogue: w.dialogue ?? undefined,
    units: w.units,
    victory_progress: w.victoryProgress,
    military_strength: w.militaryStrength,
    terminal:w.terminal,
    tech_count:w.techCount,
    civic_count:w.civicCount,
    cities: Object.fromEntries(
      Object.entries(w.cities).map(([id, c]) => [
        id,
        {
          ...c,
          production_type: c.productionType,
          production_hash: c.productionHash,
          turns_left: c.turnsLeft,
          production_yield: c.productionYield,
        },
      ]),
    ),
    economy: w.economy ?? undefined,
    city_states: w.cityStates,
    met_civs: w.metCivs,
    ready_unit: w.readyUnit,
    ready_unit_actions: w.readyUnitActions,
    unit_actions: w.unitActions,
    unit_move_options: w.unitMoveOptions,
    combat_observed: w.combatObserved,
    visible_hostiles: w.visibleHostiles,
    attack_options: w.attackOptions,
    available_production: w.availableProduction,
    purchase_options: w.purchaseOptions,
    production_options:w.productionOptions,
    research_details:w.researchDetails,
    tech_prerequisites: w.techPrerequisites,
    strategic_context:w.strategicContext,
    settler_sites:w.settlerSites,
    revealed_map_resources: w.revealedMapResources,
    city_buildings: w.cityBuildings,
    available_policies: w.availablePolicies,
    available_governments: w.availableGovernments,
    builder_tasks: w.builderTasks,
    builder_chops: w.builderChops,
    city_tiles: w.cityTiles,
    placement_candidates: w.placementCandidates,
    city_districts: w.cityDistricts,
    built_wonders: w.builtWonders,
    active_wonder_sites: w.activeWonderSites,
    active_district_sites: w.activeDistrictSites,
    completed_district_sites: w.completedDistrictSites,
    map_info: w.mapInfo,
    natural_wonders: w.naturalWonders,
    diplomacy_details: w.diplomacyDetails,
    extra_luxuries: w.extraLuxuries,
    luxury_resources: w.luxuryResources,
    strategic_resources: w.strategicResources,
    governors: w.governors,
    great_people: w.greatPeople,
    dedications: w.dedications,
    religion: w.religion,
    spy_tasks: w.spyTasks,
    world_congress: w.worldCongress,
    unit_upgrades: w.unitUpgrades,
    unit_promotions: w.unitPromotions,
    trade: w.trade,
    match_meta: w.matchMeta ?? undefined,
    game_modes: w.gameModes,
  }
}
