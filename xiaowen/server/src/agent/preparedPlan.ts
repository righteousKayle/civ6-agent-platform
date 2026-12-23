import { createHash } from 'node:crypto'
import type { TurnPlanningInput, TurnActionStep } from './turnAdvisor.js'
import { needsFullReview } from './planningEffort.js'

export interface PreparedFollowUp {
  action_code: 'found_city' | 'build_improvement'
  unit_id: number
  x: number
  y: number
  item?: string
}

export interface PreparedTurnPlan {
  fromTurn: number
  untilTurn: number
  guard: string
  quiet: boolean
  followUp?: PreparedFollowUp
}

// Ignore ordinary resource accumulation and AI path movement. Compare the
// decisions they expose, as well as all material changes to the empire.
export function preparedDecisionGuard(params: TurnPlanningInput, followUp?: PreparedFollowUp): string {
  const i = params.inspect
  const e = i.economy
  const units = Object.entries(i.units).map(([id, u]) => [id, u.type, u.damage,
    ...(Number(id) === followUp?.unit_id ? [] : [u.activity])])
  const cities = Object.entries(i.cities).map(([id, c]) => [id, c.population, c.production_type,
    c.production_hash, c.housing, c.amenities, c.amenities_needed, c.under_siege,
    c.loyalty != null && c.loyalty < 75, c.turns_to_rebel != null && c.turns_to_rebel > 0,
    c.turns_until_starvation != null && c.turns_until_starvation > 0])
  const data = {
    session: i.session, ruleset: i.ruleset, config: params.config, strategy: params.strategicPlan?.version,
    milestones: params.strategicPlan?.milestones.map(m => [m.id, m.status, m.overdue, m.temporarily_deferred_by_crisis]),
    reservations: params.strategicPlan?.resource_reservations.map(r => [r.id, r.expired, (r.shortfall ?? 0) > 0]),
    commitments: params.learning?.commitments?.active.map(c => [c.id, c.status, c.due_turn, c.stale_reason]),
    overdue: params.learning?.commitments?.recently_overdue.map(c => c.id),
    lessons: params.learning?.lessons.map(l => [l.rule, l.advice]),
    strategies: params.strategies.map(s => [s.id, s.trigger_condition, s.steps]),
    research: i.research, civic: i.civic, techCount: i.tech_count, civicCount: i.civic_count,
    policies: i.policies, availableResearch: i.available_research, availableCivics: i.available_civics,
    availablePolicies: i.available_policies, availableGovernments: i.available_governments,
    production: i.available_production, cities, units, buildings: i.city_buildings, districts: i.city_districts,
    strategicContext: i.strategic_context, wonders: i.built_wonders, naturalWonders: i.natural_wonders,
    governors: i.governors, religion: i.religion && { ...i.religion, faith: undefined },
    trade: i.trade, dedications: i.dedications, greatPeople: i.great_people?.filter(g => g.can_recruit || g.can_patronize_faith || g.can_patronize_gold),
    affordable: Object.entries(i.purchase_options || {}).map(([id, items]) => [id, items.filter(item => item.cost <= (e?.[item.currency] ?? 0))]),
    upgrades: i.unit_upgrades, promotions: i.unit_promotions, luxuries: i.extra_luxuries, ownedLuxuries: i.luxury_resources,
    civs: i.met_civs?.map(c => [c.player_id, c.at_war, c.relationship]), cityStates: i.city_states,
    diplomacy: i.diplomacy_details?.map(d => [d.player_id, d.available_actions, d.incoming_deal, d.is_friend, d.has_delegation, d.has_embassy, d.luxury_resources, d.pending_deal, d.tradeable_resources, d.our_tradeable_resources]),
    economy: e && [e.government, e.envoys_available, e.gold_per_turn, e.faith_per_turn, e.gold >= 25, e.gold >= 50, e.faith >= 25],
    builders: i.builder_tasks?.filter(b => b.unit_id !== followUp?.unit_id),
    settlerSites: i.settler_sites?.filter(site => site.unit_id !== followUp?.unit_id),
    placement: i.placement_candidates, activeWonderSites: i.active_wonder_sites, activeDistrictSites: i.active_district_sites,
  }
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export function allowsPreparedPlanning(params: TurnPlanningInput): boolean {
  return Boolean(params.enablePreparedPlanning && params.config.thinking_intensity === 'adaptive' &&
    params.config.action_mode === 'auto' && params.inspect.active && !params.inspect.finished &&
    !params.userInstruction && !params.forceFullReview && !params.riskFeedback?.length && !params.advisoryReview &&
    !params.sameTurnContext?.turnUserInstruction && !params.sameTurnContext?.unconfirmedSteps?.length && !params.blockedActions?.length && !params.unsuccessfulExploreUnits?.length &&
    !needsFullReview(params.inspect) && !params.learning?.memory.recentlyThreatened && !params.learning?.memory.atRisk.length &&
    !params.learning?.commitments?.recently_overdue.some(c => !c.stale_reason) &&
    !params.learning?.commitments?.active.some(c => c.due_turn <= params.inspect.turn && !c.stale_reason) &&
    !params.strategicPlan?.milestones.some(m => m.status === 'active' && m.overdue))
}

/** Only authorize actions whose precise target the model selected in a verified batch. */
export function buildPreparedPlan(params: TurnPlanningInput, raw: unknown, steps: TurnActionStep[], deferred: boolean): PreparedTurnPlan | undefined {
  if (!allowsPreparedPlanning(params) || !raw || typeof raw !== 'object') return undefined
  const proposal = raw as Record<string, unknown>
  const horizon = Number(proposal.turns)
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 4) return undefined
  let followUp: PreparedFollowUp | undefined
  const next = proposal.follow_up as Partial<PreparedFollowUp> | undefined
  if (next && deferred && ['found_city', 'build_improvement'].includes(next.action_code || '') &&
      Number.isInteger(next.unit_id) && Number.isInteger(next.x) && Number.isInteger(next.y) &&
      (next.action_code !== 'build_improvement' || typeof next.item === 'string') &&
      steps.some(s => s.action_code === 'move_unit' && s.parameters.unit_id === next.unit_id &&
        s.parameters.x === next.x && s.parameters.y === next.y)) {
    followUp = next as PreparedFollowUp
  }
  const quiet = proposal.quiet_when_unchanged === true &&
    (steps.every(s => s.action_code === 'end_turn') || Boolean(followUp))
  if (!quiet && !followUp) return undefined
  return { fromTurn: params.inspect.turn, untilTurn: params.inspect.turn + horizon,
    guard: preparedDecisionGuard(params, followUp), quiet, followUp }
}

export function preparedFollowUpIsLegal(params: TurnPlanningInput, followUp: PreparedFollowUp): boolean {
  const i = params.inspect
  const unit = i.units[String(followUp.unit_id)]
  const actions = i.unit_actions?.[String(followUp.unit_id)] ??
    (i.ready_unit === followUp.unit_id ? i.ready_unit_actions : undefined)
  if (!unit || unit.moves <= 0 || unit.x !== followUp.x || unit.y !== followUp.y || !actions?.includes(followUp.action_code)) return false
  if (followUp.action_code === 'found_city') return unit.type === 'UNIT_SETTLER'
  return Boolean(unit.type === 'UNIT_BUILDER' && i.builder_tasks?.some(b => b.unit_id === followUp.unit_id &&
    b.charges > 0 && followUp.item && b.can_build_here.includes(followUp.item)))
}
