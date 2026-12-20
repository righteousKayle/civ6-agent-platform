type CityFlag = { count:number|null; known:number; total:number }
export type CityHealth = { housingLimited:CityFlag; amenityDeficit:CityFlag; starving:CityFlag; loyaltyRisk:CityFlag; total:number }
export type LessonEvidence = {lessonId:string;horizon:number;opportunities:number;confirmed:number;independentMatches:number}
export type Stats = {
  cityHealth?: CityHealth
  turn: number
  cities: number
  population: number
  military: number
  builders: number
  science: number | null
  culture: number | null
  gold: number | null
  threats: number | null
  production: number
  contacts: number
  settlers: number
}

export type Step = {
  action_code: string
  parameters: Record<string, unknown>
  reason?: string
  result?: string
  status?: string
}

export type Deduction = {
  dim: 'execution' | 'tactical' | 'economy' | 'tempo'
  code: string
  penalty: number
  severity: 'info' | 'medium' | 'severe'
  detail: string
  unitId?: number
}

export type TurnEvaluation = {
  planId: string
  version?: string
  decisionQuality?: { cityManagement:number|null; opportunity:number|null; strategy:number|null }
  matchId: string
  turn: number
  session: string
  ruleset: string
  overallScore: number
  executionScore: number
  tacticalScore: number
  economyScore: number
  tempoScore: number | null
  horizonSettled: number
  severeIncident: boolean
  deductions: Deduction[]
}

export type TurnRecord = {
  id: string
  turn: number
  session: string
  version: string
  model: string
  summary: string
  goal?: string
  reviewBy?: number
  applied: string[]
  duration: number | null
  metrics: Stats
  submitted: Step[]
  windows: { offset: number; after: Stats | null }[]
  evaluation: TurnEvaluation | null
}

export type LessonStage = 'active_global' | 'verifying' | 'inactive'

export type LessonSourceRef = {
  matchId: string
  matchTitle: string
  experimentGroup: string
  runIndex: number
  turns: number[]
}

export type DynamicLesson = {
  id: string
  ruleset: string
  origin: 'builtin' | 'auto_reflect' | 'user_feedback'
  category: string
  title: string
  condition: Record<string, unknown>
  advice: string
  antiPattern: string
  expectedOutcome?: string
  failureCondition?: string
  counterExamples?: Array<{
    matchId?: string
    turn?: number
    source: 'auto_gate' | 'controlled_experiment' | 'manual'
    reason: string
    recordedAt: string
  }>
  parentId?: string | null
  status: 'candidate' | 'gating' | 'trial' | 'active' | 'retired' | 'locked_disabled' | 'locked_active'
  stage: LessonStage
  confidence: number
  stats: {
    hits: number
    settled: number
    wins: number
    regressions: number
    avgDelta: number
    gateRuns: number
    gatePasses: number
    lastAppliedTurn?: number
    controlledWins?: number
    controlledRegressions?: number
  }
  sourcePlanIds: string[]
  sources?: LessonSourceRef[]
  createdAt?: string
  updatedAt?: string
}

export type GateRun = {
  id: number
  lesson_id: string
  lesson_title: string
  lesson_status?: string
  lesson_origin?: string
  ruleset?: string
  verdict: 'pass' | 'fail' | 'inconclusive'
  summary: string
  pain_tested: number
  pain_improved: number
  anchor_tested: number
  anchor_regressed: number
  details_json: {
    planId: string
    turn: number
    kind: 'pain' | 'anchor'
    baselineSummary: string
    proposedSummary: string
    baselineHighRisks: number
    proposedHighRisks: number
    judgeWinner: 'proposed' | 'baseline' | 'tie'
    judgeReason: string
    passed: boolean
  }[]
  created_at: string
}

export type ReflectionLog = {
  id: number
  match_id?: string
  match_title?: string
  experiment_group?: string
  run_index?: number
  ruleset?: string
  trigger_kind: string
  turn_range: string
  plan_id: string | null
  summary: string
  lesson_ids: string[]
  created_at: string
}

export type WorkerStatus = {
  enabled: boolean
  running: boolean
  currentTask: string
  lastRunAt: string | null
  lastSummary: string
  lastError: string
  coachProvider: string
}

export type RunTurnPoint = {
  evaluatorVersion?:string
  horizonSettled?:number|null
  powerCoverage?:number
  cityHealth?:CityHealth
  cityManagementScore?:number|null
  opportunityScore?:number|null
  victory?:{type:string|null;own:number|null;unit?:string;leadingRival:{player:number;score:number|null}|null;observedRivals:number}
  militaryStrength?:number|null
  diplomaticInfluence?:number|null
  faithPerTurn?:number|null
  turn: number
  overallScore: number | null
  executionScore: number | null
  tacticalScore: number | null
  economyScore: number | null
  tempoScore: number | null
  severe: boolean
  cities: number
  population: number
  units: number
  science: number | null
  culture: number | null
  production: number
  gold: number | null
  powerScore: number | null
  eraScore: number | null
  goldenAgeGap: number | null
  goldPerTurn: number | null
}

export type ExperimentRun = {
  matchId: string
  title: string
  runIndex: number
  status: string
  startedAt: string
  currentTurn: number
  victoryGoal: string
  actionMode: string
  spawnFingerprint: string
  sameSpawnAsBaseline: boolean
  evaluatedTurns: number
  avgOverallScore: number | null
  scoreVsBaseline?: { delta: number | null; comparedTurns: number }
  avgExecutionScore: number | null
  avgTacticalScore: number | null
  avgEconomyScore: number | null
  severeIncidents: number
  blockedActions: number
  lessonsApplied: number
  milestones: Record<string, RunTurnPoint | null>
  series: RunTurnPoint[]
}

export type ExperimentRelatedLesson = {
  id: string
  title: string
  category: string
  origin: 'builtin' | 'auto_reflect' | 'user_feedback'
  status: DynamicLesson['status']
  stage: LessonStage
  ruleset: string
  confidence: number
  producedInRuns: number[]
  appliedInGroup: number
}

export type ExperimentComparison = {
  group: string
  groups: { group: string; runCount: number; latestAt: string }[]
  powerProfile: {
    goal: string
    weights: Record<'science' | 'growth' | 'production' | 'culture' | 'military' | 'economy' | 'era' | 'cityHealth' | 'diplomacy' | 'religion', number>
  }
  commonMaxTurn: number
  runs: ExperimentRun[]
  relatedLessons?: ExperimentRelatedLesson[]
  deltaLatestVsBaseline: {
    baselineRun: number
    latestRun: number
    commonTurn: number
    powerScoreDelta: number | null
    overallScoreDelta: number | null
    severeIncidentsDelta: number
    blockedActionsDelta: number
    citiesDelta: number | null
    populationDelta: number | null
    scienceDelta: number | null
    cultureDelta: number | null
    productionDelta: number | null
    eraScoreDelta: number | null
    goldenAgeGapDelta: number | null
    comparedTurns: number
    goldPerTurnDelta: number | null
  } | null
}

export type LlmTruncationEvent = {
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

export type GlobalLearningPayload = {
  evidence?:LessonEvidence[]
  evaluatorVersion?:string
  version: string
  ruleset: string
  rulesets: string[]
  dynamicLessons: DynamicLesson[]
  gateRuns: GateRun[]
  reflections: ReflectionLog[]
  truncations?: {
    last24h: number
    last7d: number
    total: number
    budgetHits7d?: number
    recent: LlmTruncationEvent[]
  }
  worker: WorkerStatus
}

export type ControlledRun = {
  matchId:string;runIndex:number;pair:string;arm:'control'|'candidate';candidateId:string;title:string;checkpoint:number
  state:'pending'|'invalid'|'complete';metric:{name:string;value:number|null}|null;incidents:number|null;coverage:number;applied:number
}
export type ControlledPair = {
  pair:string;candidateId:string;title:string;checkpoint:number;control:ControlledRun|null;candidate:ControlledRun|null
  result:'pending'|'improved'|'neutral'|'regressed';delta:number|null;incidentDelta:number|null
  pareto?:boolean
  differences?:Record<string,number|null>|null
}
export type LessonLineage = {
  current: DynamicLesson
  ancestors: DynamicLesson[]
  descendants: DynamicLesson[]
  siblings: DynamicLesson[]
}

export type ExperimentsLearningPayload = {
  evaluatorVersion?:string
  controlled?:{
    runs:ControlledRun[]
    pairs:ControlledPair[]
    paretoSummary?:Array<{
      pair:string;candidateId:string;title:string;save:string;checkpoint:number
      delta:number|null;incidentDelta:number|null;differences:Record<string,number|null>|null
    }>
  }
  predictionReadiness?:{verifiedGames:number;independentSaves:number;wins:number;losses:number;ready:boolean}
  testable?:Array<{id:string;title:string;ruleset:string}>
  version: string
  experiment: ExperimentComparison
  worker: WorkerStatus
}

export type MatchAppliedLessonItem = {
  id: string
  title: string
  status: DynamicLesson['status']
  stage: LessonStage
  origin: DynamicLesson['origin']
  count: number
}

export type MatchLearningPayload = {
  version: string
  match?: {
    id: string
    title: string
    leader: string
    civilization: string
    ruleset: string
    currentTurn: number
    status: string
    experimentGroup: string
    runIndex: number
  }
  limit: number | null
  turns: TurnRecord[]
  rollups?:TurnEvaluation[]
  monitoring?: {
    domains: Array<{ domain: string; available: number; reported: number }>
    commitments: Array<{
      id?: string
      action_code: string
      parameters: Record<string, unknown>
      turn: number
      due_turn: number
      status: string
      cancel_reason?: string
    }>
    fulfilled: number
    cancelled?: number
    overdue: number
    pending: number
    fulfillmentRate: number | null
    strictFulfillmentRate?: number | null
    productionChurn?: {
      count: number
      events: Array<{ turn: number; city_id: number; from_item: string; to_item: string; detail: string }>
    }
  }
  strategicMilestones?: {
    version: number
    turn_number: number
    phase_name: string
    grand_thesis: string
    locked_by_user: boolean
    counts: { active: number; paused: number; completed: number; abandoned: number; overdue_active: number }
  } | null
  evaluatorVersion?:string
  appliedSummary?: {
    totalApplications: number
    uniqueLessons: number
    lessons: MatchAppliedLessonItem[]
  }
  dynamicLessons: DynamicLesson[]
  gateRuns: GateRun[]
  reflections: ReflectionLog[]
  experiment: ExperimentComparison
  worker: WorkerStatus
}

export const panelCls = 'rounded-xl border border-line bg-panel p-4'
export const buttonCls =
  'rounded-lg border border-line-strong bg-raised px-3 py-2 text-xs hover:border-lime hover:text-lime disabled:opacity-50'

export const statusBadge: Record<DynamicLesson['status'], { label: string; short: string; cls: string }> = {
  active: { label: '正式生效', short: '正式', cls: 'text-lime border-lime/40 bg-lime/10' },
  locked_active: { label: '人工锁定生效', short: '锁定生效', cls: 'text-lime border-lime/40 bg-lime/10' },
  trial: { label: '灰度试用', short: '灰度', cls: 'text-sky-300 border-sky-400/40 bg-sky-400/10' },
  gating: { label: '门禁验证中', short: '验证中', cls: 'text-amber border-amber/40 bg-amber/10' },
  candidate: { label: '待门禁（未生效）', short: '待门禁', cls: 'text-amber border-amber/40 bg-amber/10' },
  retired: { label: '自动淘汰', short: '已淘汰', cls: 'text-muted border-line bg-ink' },
  locked_disabled: { label: '人工停用', short: '已停用', cls: 'text-muted border-line bg-ink' },
}

export const originBadge: Record<DynamicLesson['origin'], { label: string; cls: string }> = {
  builtin: { label: '内置护栏', cls: 'bg-ink text-muted border border-line' },
  auto_reflect: { label: '自动复盘提炼', cls: 'bg-ink text-muted border border-line' },
  user_feedback: { label: '玩家纠偏归纳', cls: 'border border-purple-400/40 bg-purple-400/10 text-purple-300' },
}

export const categoryLabel: Record<string, string> = {
  tactical: '战术止损',
  economy: '经济效率',
  expansion: '扩张节奏',
  production: '城市生产',
  diplomacy: '外交交易',
  execution: '执行可靠',
}

export const dimLabel: Record<Deduction['dim'], string> = {
  execution: '执行',
  tactical: '战术',
  economy: '经济',
  tempo: '节奏',
}

export const triggerLabel: Record<string, string> = {
  user_feedback: '玩家意见归纳',
  severe_incident: '严重事故复盘',
  low_score: '低分自动复盘',
  periodic_milestone: '10回合节奏复盘',
  macro_audit: '阶段宏观审计',
  manual_trigger: '手动触发复盘',
}

export function rulesetLabel(ruleset?: string): string {
  if (!ruleset || ruleset === 'ALL') return '全规则集'
  if (ruleset === 'RULESET_EXPANSION_2') return '风云变幻'
  if (ruleset === 'RULESET_EXPANSION_1') return '迭起兴衰'
  if (ruleset === 'RULESET_STANDARD') return '标准规则'
  return ruleset
}

export function getStage(lesson: Pick<DynamicLesson, 'status' | 'stage'>): LessonStage {
  if (lesson.stage) return lesson.stage
  if (lesson.status === 'active' || lesson.status === 'locked_active') return 'active_global'
  if (lesson.status === 'trial' || lesson.status === 'gating' || lesson.status === 'candidate') return 'verifying'
  return 'inactive'
}

export function scoreColor(score: number | null) {
  if (score === null) return 'text-muted'
  if (score >= 82) return 'text-lime'
  if (score >= 65) return 'text-text'
  return 'text-amber'
}

export function formatDelta(v: number | null, invertGood = false) {
  if (v === null) return { text: '—', cls: 'text-muted' }
  if (v === 0) return { text: '0', cls: 'text-muted' }
  const good = invertGood ? v < 0 : v > 0
  return { text: (v > 0 ? '+' : '') + v, cls: good ? 'text-lime' : 'text-amber' }
}

export function statsText(s: Stats) {
  return `城市 ${s.cities} · 人口 ${s.population} · 守军 ${s.military} · 建造者 ${s.builders} · 科技 ${s.science ?? '—'} · 文化 ${s.culture ?? '—'} · 金币 ${s.gold ?? '—'}`
}

export function formatScopeChips(lesson: Pick<DynamicLesson, 'ruleset' | 'condition'>): Array<{ text: string; accent?: boolean }> {
  const chips: Array<{ text: string; accent?: boolean }> = [{ text: rulesetLabel(lesson.ruleset) }]
  const cond = lesson.condition || {}
  const leaders = Array.isArray(cond.leaders) ? cond.leaders.map(String).filter(Boolean) : []
  const civs = Array.isArray(cond.civilizations) ? cond.civilizations.map(String).filter(Boolean) : []
  const goals = Array.isArray(cond.victory_goals) ? cond.victory_goals.map(String).filter(Boolean) : []

  if (leaders.length) chips.push({ text: `仅领袖：${leaders.join('/')}`, accent: true })
  if (civs.length) chips.push({ text: `仅文明：${civs.join('/')}`, accent: true })
  if (goals.length) chips.push({ text: `仅目标：${goals.join('/')}`, accent: true })
  if (!leaders.length && !civs.length) {
    chips.push({ text: '全文明通用' })
  }
  return chips
}

const BOOL_COND_LABELS: Record<string, [string, string]> = {
  has_threats: ['有敌对威胁', '无敌对威胁'],
  recently_threatened: ['近期受威胁', '近期无威胁'],
  has_low_hp_defender: ['守军低血量', '无低血守军'],
  has_exposed_builder: ['建造者暴露', '建造者安全'],
  has_exposed_settler: ['开拓者暴露', '开拓者安全'],
  has_builder: ['有建造者', '无建造者'],
  has_settler: ['有开拓者', '无开拓者'],
  has_idle_builder: ['建造者待命', '无待命建造者'],
  needs_production: ['城市待选生产', '已有生产'],
  needs_research: ['待选科技', '已有在研科技'],
  needs_civic: ['待选市政', '已有在研市政'],
  has_surplus_luxury: ['有多余奢侈品', '无多余奢侈品'],
  has_met_civs: ['已遇其他文明', '未遇其他文明'],
  has_diplomacy_dialogue: ['外交弹窗待处理', '无外交弹窗'],
  has_ranged_attack_option: ['可远程/城防射击', '无远程射击'],
  needs_pantheon_faith: ['缺万神殿信仰来源', '已有信仰/万神殿'],
  has_district_placement: ['有专业区域可拍', '无专业区域可拍'],
  has_unused_trade_route: ['有空闲商路槽', '商路槽已满'],
  can_upgrade_government: ['可切高级政体', '无政体可升'],
}

function rangeText(min: unknown, max: unknown, unit: string, prefix = ''): string | null {
  const hasMin = typeof min === 'number' && Number.isFinite(min)
  const hasMax = typeof max === 'number' && Number.isFinite(max)
  if (hasMin && hasMax) return `${prefix}${min}–${max}${unit}`
  if (hasMin) return `${prefix}≥${min}${unit}`
  if (hasMax) return `${prefix}≤${max}${unit}`
  return null
}

export function formatConditionTags(cond: Record<string, unknown>): string[] {
  if (!cond || typeof cond !== 'object') return []
  const tags: string[] = []
  const turnTag = rangeText(cond.min_turn, cond.max_turn, '', '回合 ')
  if (turnTag) tags.push(turnTag)
  const cityTag = rangeText(cond.min_cities, cond.max_cities, ' 城')
  if (cityTag) tags.push(cityTag)
  const defTag = rangeText(cond.min_defenders, cond.max_defenders, ' 守军')
  if (defTag) tags.push(defTag)
  const campusTag = rangeText(undefined, cond.max_campuses, ' 学院')
  if (campusTag) tags.push(campusTag)
  const holyTag = rangeText(undefined, cond.max_holy_sites, ' 圣地')
  if (holyTag) tags.push(holyTag)
  const commTag = rangeText(undefined, cond.max_commercials, ' 商/港')
  if (commTag) tags.push(commTag)
  const distTag = rangeText(undefined, cond.max_specialty_districts, ' 专业区域')
  if (distTag) tags.push(distTag)

  for (const [key, [yesLabel, noLabel]] of Object.entries(BOOL_COND_LABELS)) {
    if (typeof cond[key] === 'boolean') {
      tags.push(cond[key] ? yesLabel : noLabel)
    }
  }
  return tags
}
