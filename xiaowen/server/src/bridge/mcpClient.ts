import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'
import { CONFIG } from '../config.js'

export interface LiveInspectDialogue {
  id: number
  other: number
  type: string
  phase: string
  serial: number
  choices: string[]
}

export interface TradeableResource {
  item: string
  kind: 'LUXURY' | 'STRATEGIC'
  max_amount: number
  duration?: number
}

export interface LiveGameMode {
  id: string
  name: string
}

export interface LiveMatchMeta {
  ruleset?: string | null
  civilization_type?: string | null
  civilization_name?: string | null
  leader_type?: string | null
  leader_name?: string | null
  difficulty_type?: string | null
  difficulty_name?: string | null
  game_speed_type?: string | null
  game_speed_name?: string | null
  map_script?: string | null
  map_name?: string | null
  map_size_type?: string | null
  map_size_name?: string | null
  game_modes?: LiveGameMode[]
}

export interface LiveInspectResult {
  error?: string
  transition?: boolean
  active: boolean
  blocker: string
  can_end: boolean
  finished: boolean
  research: string | null
  civic: string | null
  available_research?: string[]
  available_civics?: string[]
  policies?: string[]
  dialogue?: LiveInspectDialogue
  units: Record<
    string,
    {
      x: number
      y: number
      moves: number
      damage: number
      activity?: number
      auto_explore?: boolean
      type?: string
    }
  >
  terminal?: import("../domain/cityHealth.js").TerminalResult
  tech_count?: number
  civic_count?: number
  military_strength?: number
  victory_progress?: import("../domain/cityHealth.js").VictoryProgress
  cities: Record<
    string,
    import("../domain/cityHealth.js").CityTelemetry & {
      name?: string
      x?: number
      y?: number
      population?: number
      production?: string
      production_type?: string
      production_hash?: number
      turns_left?: number
      food?: number
      production_yield?: number
      science?: number
      gold?: number
      defense?: number
      loyalty?: number | null
    }
  >
  production_options?: Record<string,Array<{item:string;turns?:number;cost?:number;progress?:number}>>
  research_details?: Record<string,{progress?:number;cost?:number;boosted?:boolean}>
  strategic_context?: { current_era?: number; climate_level?: number; war_weariness?: number }
  purchase_options?: Record<string, Array<{ item: string; currency: 'gold' | 'faith'; cost: number }>>
  city_buildings?: Record<string, string[]>
  economy?: {
    gold: number
    gold_per_turn: number
    science_per_turn: number
    culture_per_turn: number
    faith: number
    faith_per_turn: number
    iron: number
    iron_per_turn: number
    horses: number
    horses_per_turn: number
    envoys_available: number
    government: string
    era_score: number | null
    golden_age_threshold?: number | null
  }
  city_states?: Array<{
    player_id: number
    name: string
    category: string
    envoys_sent: number
    is_suzerain: boolean
    at_war: boolean
    civ_type?: string
  }>
  met_civs?: Array<{
    player_id: number
    name: string
    leader: string
    at_war: boolean
    relationship: number
    civ_type?: string
    leader_type?: string
  }>
  ready_unit?: number | null
  ready_unit_actions?: string[]
  unit_actions?: Record<string, string[]>
  unit_move_options?: Record<string, Array<{ x: number; y: number }>>
  settler_sites?: Array<{
    unit_id: number
    x: number
    y: number
    distance: number
    fresh_water: boolean
    coastal?: boolean
    plains_hill?: boolean
    ring1_food?: number
    ring1_prod?: number
    natural_wonder_tiles?: number
    natural_wonder_ring1_tiles?: number
    natural_wonder_ring2_tiles?: number
    natural_wonder_ring3_tiles?: number
    adjacency_tiles?: number
    chop_tiles?: number
    luxuries?: string[]
    strategics?: string[]
    bonuses?: string[]
    natural_wonders?: string[]
  }>
  revealed_map_resources?: Array<{
    x: number
    y: number
    kind: 'LUXURY' | 'STRATEGIC' | string
    code: string
    owner: number
  }>
  combat_observed?: boolean
  combat_error?: string
  visible_hostiles?: Array<{
    id?: number
    owner?: number
    type?: string
    x: number
    y: number
    damage?: number
    wall_damage?: number
    distance_to_own_city?: number
  }>
  attack_options?: Array<{
    action: string
    parameters: Record<string, unknown>
  }>
  available_production?: Record<string, string[]>
  available_policies?: Record<string, string[]>
  available_governments?: string[]
  builder_tasks?: Array<{
    unit_id: number
    x: number
    y: number
    charges: number
    can_build_here: string[]
    can_remove_feature?: boolean
    can_harvest_resource?: boolean
    feature?: string | null
    resource?: string | null
    nearby_chops?: Array<{
      x: number
      y: number
      kind: 'FEATURE' | 'RESOURCE' | string
      code: string
      distance: number
      owner_city_id: number
    }>
    nearby_targets: Array<{
      x: number
      y: number
      improvement: string
      resource: string | null
      resource_name: string | null
      terrain: string | null
      feature: string | null
      distance: number
    }>
  }>
  builder_chops?: Array<{
    unit_id: number
    can_remove_feature: boolean
    can_harvest_resource: boolean
    feature: string | null
    resource: string | null
    nearby_chops: Array<{
      x: number
      y: number
      kind: 'FEATURE' | 'RESOURCE' | string
      code: string
      distance: number
      owner_city_id: number
    }>
  }>
  city_tiles?: Record<
    string,
    {
      worked_tiles: Array<{ x: number; y: number; locked: boolean }>
      purchasable_plots: Array<{ x: number; y: number; cost: number }>
      swappable_plots: Array<{ x: number; y: number; owner_city_id: number }>
    }
  >
  placement_candidates?: Array<{
    city_id: number
    items: Array<{
      item: string
      kind: 'WONDER' | 'DISTRICT' | string
      turns: number
      valid_tiles: Array<{ x: number; y: number; adjacency?: number }>
    }>
  }>
  city_districts?: Record<string, string[]>
  built_wonders?: Array<{ wonder: string; owner_player: number }>
  active_wonder_sites?: Array<{ city_id: number; item: string; x: number; y: number }>
  active_district_sites?: Array<{ city_id: number; item: string; x: number; y: number }>
  completed_district_sites?: Array<{ city_id: number; item: string; x: number; y: number }>
  map_info?: { width: number; height: number; wrap_x: boolean }
  natural_wonders?: Array<{ feature: string; x: number; y: number }>
  diplomacy_details?: Array<{
    player_id: number
    civ_type: string
    leader_type: string
    available_actions: string[]
    is_friend: boolean
    has_delegation: boolean
    has_embassy: boolean
    gold: number
    gold_per_turn: number
    incoming_deal: string | null
    luxury_resources?: Record<string, number>
    pending_deal?: boolean
    tradeable_resources?: TradeableResource[]
    our_tradeable_resources?: TradeableResource[]
  }>
  extra_luxuries?: Record<string, number>
  luxury_resources?: Record<string, number>
  strategic_resources?: Record<string, { amount: number; per_turn: number }>
  governors?: {
    points_available: number
    available_to_appoint: string[]
    appointed: Array<{
      governor_type: string
      city_id: number
      established: boolean
      owned_promotions: string[]
      available_promotions: string[]
    }>
  }
  great_people?: Array<{
    individual_id: number
    individual_type: string
    class_type: string
    can_recruit: boolean
    can_reject: boolean
    can_patronize_gold: boolean
    gold_cost: number
    can_patronize_faith: boolean
    faith_cost: number
  }>
  dedications?: {
    remaining: number
    choices: { item: string; name: string }[]
    active: string[]
  }
  religion?: {
    can_choose_pantheon: boolean
    available_pantheons: string[]
    can_found_religion?: boolean
    available_religions?: string[]
    available_beliefs?: string[]
    spread_targets?: Array<{
      unit_id: number
      x: number
      y: number
      city_id: number
      owner: number
      name: string
      charges: number
    }>
  }
  spy_tasks?: Array<{
    unit_id: number
    x: number
    y: number
    missions: string[]
    travel_targets: Array<{ city_id: number; x: number; y: number; owner: number; name: string }>
  }>
  world_congress?: {
    voting_open: boolean
    favor: number
    resolutions: Array<{ hash: number; type: string; name: string; options: number }>
  }
  unit_upgrades?: Array<{ unit_id: number; to_type: string; gold_cost: number }>
  unit_experience?: Record<string, { xp?: number; next_level_xp?: number; level?: number }>
  tech_prerequisites?: Record<string, string[]>
  unit_promotions?: Array<{ unit_id: number; available_promotions: string[] }>
  trade?: {
    used: number
    capacity: number
    targets: Array<{
      city_id: number
      x: number
      y: number
      owner: number
      unit_id?: number
      name?: string
      distance?: number
      kind?: 'domestic' | 'foreign' | string
      legal?: boolean
      yields?: Record<string, number>
      dest_yields?: Record<string, number>
      path_length?: number
      trips?: number
      turns?: number
    }>
  }
  ruleset?: string | null
  game_modes?: LiveGameMode[]
  match_meta?: LiveMatchMeta
  session: string
  turn: number
}

export interface LiveGameStateResult {
  host: string
  connection: string
  sync?: {
    needs_snapshot?: boolean
    reason?: string
    [key: string]: unknown
  }
  game: {
    session: string
    save_identity?: string
    ruleset: string
    game_modes?: LiveGameMode[]
    match_meta?: LiveMatchMeta
    turn: number
    player: number
    state_version?: number | string
    observed?: Record<string, unknown>
    units: Record<string, { id: number; x: number; y: number }>
    cities: Array<{ id: number; name?: string; production?: { name?: string } }>
    latest?: {
      tech?: { completed?: string[] }
      unit_upgrades?: Record<string, {
        to_type: string
        tech?: string
        in_territory?: boolean
        can_upgrade_now?: boolean
        strategic?: Record<string, number>
      }>
    }
    control_token?: string
  }
}

function resolveMcpEndpoint(baseUrl: string, reqPath: string): URL {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith(reqPath)) {
    return new URL(trimmed)
  }
  return new URL(`${trimmed}${reqPath.startsWith('/') ? reqPath : `/${reqPath}`}`)
}

function postJson<T>(
  baseUrl: string,
  reqPath: string,
  payload: unknown,
  timeoutMs = 20000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = resolveMcpEndpoint(baseUrl, reqPath)
    const transport = url.protocol === 'https:' ? https : http
    const body = Buffer.from(JSON.stringify(payload), 'utf-8')
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Accept: 'application/json, text/event-stream',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`))
            return
          }
          try {
            resolve(JSON.parse(text) as T)
          } catch (err) {
            reject(new Error(`响应 JSON 解析失败: ${text.slice(0, 240)} (${String(err)})`))
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error(`请求 ${url.toString()} 超时 (${timeoutMs}ms)`))
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

export async function callGameSession(payload: object) {
  const base = CONFIG.mcpBaseUrl.replace(/\/mcp\/?$/, '')
  return postJson<{ status: string }>(base, '/autonomy/session', payload, 145000)
}

export async function callMcpTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const resp = await postJson<{
    result?: {
      structuredContent?: T
      content?: Array<{ text?: string }>
      isError?: boolean
    }
    error?: { message?: string }
  }>(
    CONFIG.mcpBaseUrl,
    '/mcp',
    {
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    },
    20000
  )

  if (resp.error?.message) {
    throw new Error(`MCP ${name} 报错: ${resp.error.message}`)
  }
  if (resp.result?.isError) {
    const errText = resp.result.content?.[0]?.text || `${name} 执行失败`
    throw new Error(errText)
  }
  if (resp.result?.structuredContent !== undefined) {
    return resp.result.structuredContent
  }
  const text = resp.result?.content?.[0]?.text
  if (text) {
    return JSON.parse(text) as T
  }
  throw new Error(`MCP ${name} 未返回有效结果`)
}

export interface LiveMapPlayer {
  id: number
  kind: 'me' | 'major' | 'city_state' | 'barbarian' | 'free_city' | string
  relation: 'me' | 'war' | 'friend' | 'suzerain' | 'neutral' | 'barbarian' | string
  category?: string | null
  name: string
  leader?: string | null
  primary_color?: string | null
  secondary_color?: string | null
}

export interface LiveMapTile {
  x: number
  y: number
  v: 1 | 2 | number
  t: string
  f?: string
  rv?: number
  ow?: number
  rs?: string
  rc?: 'B' | 'L' | 'S' | string
  im?: string
  ip?: boolean
  di?: string
  wo?: string
  rd?: number
  fw?: boolean
  ylds?: number[]
}

export interface LiveMapCity {
  owner: number
  id: number
  name: string
  x: number
  y: number
  population: number
  is_capital: boolean
  defense: number
  hp_pct: number
  walls_pct: number
}

export interface LiveMapUnit {
  owner: number
  id: number
  type: string
  name: string
  x: number
  y: number
  hp: number
  moves: number
  formation: string
}

export interface LiveMapSnapshot {
  error?: string
  transition?: boolean
  width: number
  height: number
  wrap_x: boolean
  player: number
  session?: string
  turn?: number
  players: LiveMapPlayer[]
  tiles: LiveMapTile[]
  cities: LiveMapCity[]
  units: LiveMapUnit[]
}

export async function fetchLiveMapSnapshot(): Promise<LiveMapSnapshot | null> {
  try {
    const res = await callMcpTool<LiveMapSnapshot>('inspect_map', {})
    if (!res || res.error || !Array.isArray(res.tiles) || res.tiles.length === 0) {
      return null
    }
    return res
  } catch {
    return null
  }
}

export async function fetchLiveSnapshot(): Promise<{
  state: LiveGameStateResult
  inspect: LiveInspectResult | null
}> {
  const state = await callMcpTool<LiveGameStateResult>('get_game_state', {})
  // FireTuner is shared with snapshot recovery. Wait for the collector before probing it again.
  if (state.connection !== 'connected' || !state.game || state.sync?.needs_snapshot) {
    return { state, inspect: null }
  }
  const inspect = await callMcpTool<LiveInspectResult>('inspect_game', {})
  return { state, inspect }
}

export interface GameEventRecord {
  cursor: string
  event_type?: string
  type?: string
  session?: string
  turn?: number
  payload?: Record<string, unknown>
  [key: string]: unknown
}

export async function listGameEvents(
  after?: string,
  limit = 20
): Promise<{ events: GameEventRecord[]; next_cursor: string }> {
  const args: Record<string, unknown> = { limit }
  if (after) args.after = after
  return callMcpTool<{ events: GameEventRecord[]; next_cursor: string }>('list_game_events', args)
}

const ACTION_ALLOWED_PARAMS: Record<string, string[]> = {
  resolve_mandatory: ['blocker'],
  move_unit: ['unit_id', 'x', 'y'],
  melee_attack: ['unit_id', 'x', 'y'],
  ranged_attack: ['unit_id', 'x', 'y'],
  air_attack: ['unit_id', 'x', 'y'],
  fortify_unit: ['unit_id'],
  heal_unit: ['unit_id'],
  skip_unit: ['unit_id'],
  sleep_unit: ['unit_id'],
  alert_unit: ['unit_id'],
  explore: ['unit_id'],
  found_city: ['unit_id'],
  build_improvement: ['unit_id', 'item'],
  repair_improvement: ['unit_id'],
  rush_wonder: ['unit_id'],
  rush_district: ['unit_id'],
  remove_feature: ['unit_id'],
  harvest_resource: ['unit_id'],
  remove_improvement: ['unit_id'],
  pillage: ['unit_id'],
  upgrade_unit: ['unit_id'],
  promote_unit: ['unit_id', 'item'],
  trade_route: ['unit_id', 'x', 'y'],
  spread_religion: ['unit_id', 'x', 'y'],
  activate_great_person: ['unit_id'],
  spy_travel: ['unit_id', 'x', 'y'],
  spy_mission: ['unit_id', 'item', 'x', 'y'],
  set_production: ['city_id', 'item', 'x', 'y', 'append'],
  purchase_item: ['city_id', 'item', 'currency'],
  purchase_plot: ['city_id', 'x', 'y'],
  swap_tile: ['city_id', 'x', 'y'],
  manage_citizen: ['city_id', 'x', 'y', 'locked'],
  city_ranged_attack: ['city_id', 'x', 'y'],
  research: ['item'],
  civic: ['item'],
  send_envoy: ['target_player'],
  appoint_governor: ['item'],
  assign_governor: ['city_id', 'item'],
  promote_governor: ['item', 'promotion'],
  change_government: ['item'],
  set_policy_slot: ['slot', 'item'],
  choose_pantheon: ['item'],
  found_religion: ['item'],
  add_belief: ['item'],
  recruit_great_person: ['individual_id'],
  reject_great_person: ['individual_id'],
  patronize_great_person: ['individual_id', 'currency'],
  open_diplomacy: ['target_player', 'interaction'],
  respond_to_deal: ['target_player', 'accept'],
  respond_to_dialogue: ['dialogue_id', 'statement_serial', 'choice'],
  propose_exchange: [
    'target_player',
    'offer',
    'offer_amount',
    'request',
    'request_amount',
    'offer_duration',
    'request_duration',
  ],
  congress_vote: ['resolution', 'option', 'target_index', 'votes'],
  choose_dedication: ["item"],
  congress_submit: [],
  end_turn: [],
}

/**
 * Strip keys that are not declared in the MCP action schema (`additionalProperties: false`).
 */
export function sanitizeActionParameters(
  actionCode: string,
  rawParams: Record<string, unknown> = {}
): Record<string, unknown> {
  const allowed = ACTION_ALLOWED_PARAMS[actionCode]
  if (!allowed) return { ...rawParams }
  const clean: Record<string, unknown> = {}
  for (const key of allowed) {
    if (key in rawParams && rawParams[key] !== undefined) {
      clean[key] = rawParams[key]
    }
  }
  return clean
}
