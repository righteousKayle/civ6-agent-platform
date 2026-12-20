export type NavSection = 'matches' | 'strategies' | 'wiki' | 'learning'

export interface WikiEntry {
  id: number
  slug: string
  category: string
  entity_type?: string
  entity_code?: string
  title: string
  summary: string
  content_md: string
  tags: string[]
  data_json?: Record<string, unknown>
  source_kind?: string
  source_url: string
  ruleset: string
  created_at: string
  updated_at: string
}

export interface StrategyItem {
  id: string
  title: string
  category: string
  scope: string
  ruleset: string
  enabled: boolean
  priority: number
  trigger_condition: string
  steps: string[]
  abandon_condition: string
  description: string
  tags: string[]
  confidence: number
  source_kind: string
  created_at: string
  updated_at: string
}

export interface MatchConfig {
  match_id: string
  load_all_strategies: boolean
  disabled_strategy_ids: string[]
  victory_goal: string
  intent_style: string
  style_tags: string[]
  hard_constraints: string[]
  thinking_intensity: 'fast' | 'standard' | 'deep' | 'adaptive'
  thinking_scope: string[]
  action_mode: 'auto' | 'manual' | 'advise_only'
  enable_long_term_plan?: boolean
  updated_at?: string
}

export interface GameModeItem {
  id: string
  name: string
}

export interface MatchSummary {
  id: string
  title: string
  leader: string
  civilization: string
  ruleset: string
  game_modes?: GameModeItem[]
  difficulty: string
  game_speed: string
  map_type: string
  status: 'ongoing' | 'completed'
  result: string
  current_turn: number
  host_name: string
  external_match_id: string
  started_at: string
  updated_at: string
  ended_at: string | null
  recorded_turns?: number
  latest_turn_summary?: string
  latest_resources?: TurnResources
  load_all_strategies?: boolean
  victory_goal?: string
  intent_style?: string
  thinking_intensity?: MatchConfig['thinking_intensity']
  action_mode?: 'auto' | 'manual' | 'advise_only'
  experiment_group?: string
  run_index?: number
  spawn_fingerprint?: string
  save_identity?: string
  group_run_count?: number
}

export interface TurnResources {
  victory_progress?: Record<string,Record<string,number>>
  victory_player?: number
  gold: number
  gold_per_turn: number
  science_per_turn: number
  culture_per_turn: number
  faith?: number
  faith_per_turn: number
  strategic: {
    iron: number
    iron_per_turn: number
    horses: number
    horses_per_turn: number
  }
  strategic_all?: Array<{
    code: string
    name: string
    amount: number
    per_turn: number
  }>
  extra_luxuries?: Array<{
    code: string
    name: string
    amount: number
  }>
  trade?: {
    used: number
    capacity: number
    targets?: Array<{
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
  wonders?: {
    buildable: Array<{
      city: string
      code: string
      name: string
      turns: number
      tiles: string[]
    }>
    built: Array<{
      code: string
      name: string
      owner: string
      is_mine: boolean
    }>
    natural: Array<{
      code: string
      name: string
      x: number
      y: number
    }>
  }
  governors?: {
    points_available: number
    available_to_appoint: string[]
    appointed: Array<{
      code: string
      name: string
      city_name: string
      established: boolean
      owned_count: number
      promotable_count: number
    }>
  }
  great_people?: Array<{
    id: number
    code: string
    name: string
    class_name: string
    can_recruit: boolean
    can_patronize_gold: boolean
    gold_cost: number
    can_patronize_faith: boolean
    faith_cost: number
  }>
  religion?: {
    can_choose_pantheon: boolean
    available_pantheons: string[]
  }
  dialogue?: {
    id: number
    other: string
    type: string
    choices: string[]
  } | null
  current_tech: string
  current_civic: string
  government: string
  era_score: string
  era_score_value?: number | null
  golden_age_threshold?: number | null
}

export interface TurnUnit {
  id: number
  name: string
  type: string
  category: string
  x: number
  y: number
  hp: number
  max_hp: number
  mp: number
  max_mp: number
  status: string
  territory: string
  can_upgrade_to?: string
  upgrade_gold?: number
  available_promotions?: string[]
}

export interface TurnCity {
  id: number
  name: string
  x?: number
  y?: number
  is_capital: boolean
  population: number
  production_item: string
  turns_left: number
  food: number
  production: number
  science: number
  gold: number
  loyalty: number | null
  housing?: number | null
  amenities?: number | null
  amenities_needed?: number | null
  food_surplus?: number | null
  turns_until_growth?: number | null
  loyalty_per_turn?: number | null
  production_cost?:number|null
  production_progress?:number|null
  power_required?:number|null
  power_supplied?:number|null
  occupied?:number|null
  under_siege?:number|null
  turns_to_rebel?:number|null
  defense: number
  districts?: string[]
  wonder_candidates?: Array<{
    code: string
    name: string
    turns: number
    tiles: string[]
  }>
  district_candidates?: Array<{
    code: string
    name: string
    turns: number
    tiles: string[]
  }>
}

export interface TurnFactionHostile {
  name: string
  kind: string
  relation: string
  threat: string
  distance: string
  units_spotted: string[]
  note: string
}

export interface TurnFactionNeutral {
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
}

export interface TurnPlan {
  id: string
  title: string
  status: string
  progress: string
  reservation: string
  next_step: string
}

export interface ModelRequestProfile {
  callSite?: string
  maxTokens: number
  reasoningEffort?: 'off' | 'low' | 'high' | 'xhigh'
  reasoningBudgetTokens?: number
  thinkingIntensity?: string
  adaptiveTier?: 'quiet' | 'routine' | 'continuation' | 'review' | 'important' | 'deep'
  queueWaitMs?: number
  elapsedMs?: number
  firstTokenMs?: number
  promptTokens?: number
  completionTokens?: number
  reasoningTokens?: number
  finishReason?: string
  budgetReached?: boolean
  outputTruncated?: boolean
  runawayOutput?: boolean
  incompleteStream?: boolean
  parseFailed?: boolean
}

export interface ThinkingStep {
  id: string
  role: 'system' | 'thought' | 'tool_call' | 'strategy_match' | 'decision' | 'user' | 'assistant'
  title?: string
  timestamp?: string
  duration_ms?: number
  content?: string
  tool_name?: string
  status?: string
  summary?: string
  payload?: Record<string, unknown>
  model_requests?: ModelRequestProfile[]
  strategy_id?: string
  strategy_title?: string
  verdict?: string
  reason?: string
}

export interface UnitFinalAction {
  step_id?: string
  plan_id?: string
  phase_index?: number
  request_id?: string
  expected_session?: string
  expected_turn?: number
  unit_id: number
  unit_name: string
  unit_type: string
  coords: string
  action_code: string
  action_label: string
  parameters?: Record<string, unknown>
  target: string
  execution_status:
    | 'confirmed'
    | 'waiting'
    | 'awaiting_confirm'
    | 'advised_only'
    | 'submitting'
    | 'submitted'
    | 'blocked'
    | 'overridden_by_player'
    | 'unverified'
    | 'unresolved'
    | 'failed'
    | 'executed'
  submit_status?: string
  verification_status?: string
  verification_summary?: string
  verification_evidence?: Record<string, unknown>
  player_override_detected?: boolean
  urgency: 'critical' | 'high' | 'medium' | 'low'
  reason: string
}

export interface StrategicMapPlayer {
  id: number
  kind: 'me' | 'major' | 'city_state' | 'barbarian' | 'free_city' | string
  relation: 'me' | 'war' | 'friend' | 'suzerain' | 'neutral' | 'barbarian' | string
  category?: string | null
  name: string
  leader?: string | null
  primary_color?: string | null
  secondary_color?: string | null
}

export interface StrategicMapTile {
  x: number
  y: number
  v: number // 2 = currently visible, 1 = explored fog of war, 0 = synthetic/unknown
  t: string // g, gh, gm, p, ph, pm, d, dh, dm, t, th, tm, s, sh, sm, c, o, unk
  f?: string // for, jun, mar, fp, oas, ree, ice, geo, vol, vso, nw:...
  nw_name?: string
  rv?: number // bitmask: 1=E, 2=SE, 4=SW
  ow?: number
  rs?: string
  rc?: 'B' | 'L' | 'S' | string
  rs_name?: string
  im?: string
  im_name?: string
  ip?: boolean
  di?: string
  di_name?: string
  wo?: string
  wo_name?: string
  rd?: number
  fw?: boolean
  ylds?: number[] // [food, prod, gold, sci, cul, faith]
}

export interface StrategicMapCity {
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

export interface StrategicMapUnit {
  owner: number
  id: number
  type: string
  type_name?: string
  name: string
  x: number
  y: number
  hp: number
  moves: number
  formation: string
}

export interface StrategicMapSnapshot {
  width: number
  height: number
  wrap_x: boolean
  player: number
  captured_at?: string
  synthetic?: boolean
  players: StrategicMapPlayer[]
  tiles: StrategicMapTile[]
  cities: StrategicMapCity[]
  units: StrategicMapUnit[]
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

export interface LlmTruncationEvent {
  event_kind?: string
  id: number
  call_site: string
  provider: string
  model: string
  match_id: string | null
  turn_number: number | null
  max_tokens: number
  reasoning_effort: string
  reasoning_budget_tokens: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  reasoning_tokens: number | null
  content_length: number
  finish_reason: string
  parse_failed: boolean
  detail: string
  created_at: string
}

export interface MatchLlmTruncationSummary {
  matchId: string
  total: number
  budgetHits: number
  recent: LlmTruncationEvent[]
}

export interface TurnContextUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  last_prompt_tokens: number
  last_total_tokens: number
  context_window: number
  calls: number
  truncated_calls?: number
  last_finish_reason?: string
  model?: string
}

export interface MatchTurn {
  id: number
  match_id: string
  turn_number: number
  status: string
  summary: string
  action_mode_used: 'auto' | 'manual' | 'advise_only' | string
  thinking_duration_ms: number
  turn_total_duration_ms?: number
  plan_revision_count?: number
  truncation_count?: number
  budget_hit_count?: number
  unit_action_count: number
  hostile_alert_level: string
  resources_json: TurnResources
  units_json: TurnUnit[]
  cities_json: TurnCity[]
  factions_json: {
    hostile: TurnFactionHostile[]
    neutral: TurnFactionNeutral[]
  }
  plans_json: TurnPlan[]
  thinking_chain_json: ThinkingStep[]
  unit_final_actions_json: UnitFinalAction[]
  map_json?: StrategicMapSnapshot | Record<string, never>
  context_usage_json?: TurnContextUsage | Record<string, never>
  unit_count?: number
  city_count?: number
  strategy_loaded_count?: number
  strategy_candidate_count?: number
  lesson_loaded_count?: number
  lesson_applied_count?: number
  knowledge_loaded_count?: number
  strategic_plan_version?: number | null
  strategic_phase_name?: string | null
  strategic_grand_thesis?: string | null
  created_at: string
}

export interface OverviewResponse {
  model_preset: string
  model_name?: string
  default_game_host?: string
  counts: {
    ongoing_matches: number
    completed_matches: number
    total_turns: number
    enabled_strategies: number
    total_strategies: number
    wiki_entries: number
  }
  recent_turns: Array<{
    match_id: string
    match_title: string
    turn_number: number
    summary: string
    hostile_alert_level: string
    thinking_duration_ms: number
    unit_action_count: number
    action_mode_used: string
    created_at: string
  }>
}

export interface DisplaySettings {
  animateCharts: boolean
  showToolPayloadsByDefault: boolean
  compactRows: boolean
}

export interface AgentRuntimeStatus {
  matchId: string
  running: boolean
  phase: 'idle' | 'observing' | 'thinking' | 'waiting_human' | 'executing' | 'paused' | 'finished' | 'error'
  phaseDetail: string
  turnNumber: number
  actionMode: 'auto' | 'manual' | 'advise_only'
  waitingForHuman: boolean
  paused: boolean
  lastError: string
  updatedAt: string
}

export interface LiveStreamSnapshot {
  active: boolean
  kind: 'plan' | 'qa'
  turnNumber: number
  reasoning: string
  content: string
  elapsedMs: number
  totalElapsedMs?: number
  modelRequest?: ModelRequestProfile
}

export interface StrategicMilestone {
  id: string
  title: string
  due_turn: number
  status: 'active' | 'paused' | 'completed' | 'abandoned'
  metric_check?: { kind: string; target: number | string }
  achieved_turn?: number
  pause_reason?: string
  resume_condition?: string
  abandon_reason?: string
}

export interface StrategicMilestoneProgress {
  id: string
  title: string
  status: 'active' | 'paused' | 'completed' | 'abandoned'
  due_turn: number
  turns_remaining: number
  current_value: number | string | null
  target_value: number | string | null
  met: boolean
  overdue: boolean
  temporarily_deferred_by_crisis: boolean
  pause_reason?: string
  resume_condition?: string
  achieved_turn?: number
}

export interface StrategicReservationStatus {
  id: string
  resource: 'gold' | 'faith' | 'iron' | 'horses' | 'builder_charge'
  amount: number
  purpose: string
  until_turn: number
  current_balance: number | null
  free_balance: number | null
  shortfall: number | null
  expired: boolean
}

export interface StrategicPlanDoc {
  phase_name: string
  horizon_turns: [number, number]
  grand_thesis: string
  milestones: StrategicMilestone[]
  tech_focus: Array<{ code: string; reason: string; eureka_plan?: string }>
  civic_focus: Array<{ code: string; reason: string; inspiration_plan?: string }>
  city_roles: Array<{ city_id: number; city_name: string; role: string; next_projects: string[] }>
  diplomacy_stance: Array<{
    target_player?: number
    civ_name: string
    stance: 'ally' | 'peace_trade' | 'cautious' | 'prepare_war' | 'at_war'
    note: string
  }>
  resource_reservations: Array<{
    id: string
    resource: 'gold' | 'faith' | 'iron' | 'horses' | 'builder_charge'
    amount: number
    purpose: string
    until_turn: number
  }>
  revision_reason: string
}

export interface StrategicProgressSnapshot {
  evaluated_turn: number
  city_count: number
  era: number | null
  war_civ_ids: number[]
  crisis: boolean
  milestones: StrategicMilestoneProgress[]
  reservations: StrategicReservationStatus[]
  resumable_after_crisis: Array<{ id: string; title: string; reason?: string; resume_condition?: string }>
  counts: {
    active: number
    paused: number
    completed: number
    abandoned: number
    overdue_active: number
  }
}

export interface StrategicPlanRecord {
  id: string
  match_id: string
  session: string
  player: number
  ruleset: string
  turn_number: number
  version: number
  trigger_reason: string
  victory_goal: string
  locked_by_user: boolean
  plan_json: StrategicPlanDoc
  progress_json: Partial<StrategicProgressSnapshot>
  created_at: string
}

export interface ReconciledCommitmentItem {
  id: string
  action_code: string
  parameters: Record<string, string | number>
  due_turn: number
  created_turn: number
  turns_remaining: number
  status: 'pending' | 'paused'
  pause_reason?: string
  resume_condition?: string
  stale_reason?: string
}

export interface StrategicPlanResponse {
  enabled: boolean
  turn_scoped?: number | null
  latest_version?: number | null
  current: StrategicPlanRecord | null
  history: StrategicPlanRecord[]
  commitments?: {
    active: ReconciledCommitmentItem[]
    recently_overdue: Array<{
      id: string
      action_code: string
      parameters: Record<string, string | number>
      due_turn: number
      created_turn: number
      turns_overdue: number
      stale_reason?: string
    }>
    recently_fulfilled_count: number
  } | null
  elapsed_ms?: number
}
