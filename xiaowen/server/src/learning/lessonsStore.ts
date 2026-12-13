import { createHash } from 'node:crypto'
import { pool, queryAll, queryOne } from '../db.js'
import { UNIT_TYPE_ZH } from '../domain/i18n.js'
import type { WorldState } from '../domain/world.js'
import { analyzeMacroState, macroInputFromWorld } from './macroPacing.js'
import { defender, exposed, lessons as builtinRules, type Memory } from './policy.js'

export type LessonCategory =
  | 'tactical'
  | 'economy'
  | 'expansion'
  | 'production'
  | 'diplomacy'
  | 'execution'

export type LessonStatus =
  | 'candidate'
  | 'gating'
  | 'trial'
  | 'active'
  | 'retired'
  | 'locked_disabled'
  | 'locked_active'

export interface LessonCondition {
  min_turn?: number
  max_turn?: number
  min_cities?: number
  max_cities?: number
  has_threats?: boolean
  recently_threatened?: boolean
  min_defenders?: number
  max_defenders?: number
  max_campuses?: number
  max_holy_sites?: number
  max_commercials?: number
  max_specialty_districts?: number
  has_low_hp_defender?: boolean
  has_exposed_builder?: boolean
  has_exposed_settler?: boolean
  has_builder?: boolean
  has_settler?: boolean
  has_idle_builder?: boolean
  needs_production?: boolean
  needs_research?: boolean
  needs_civic?: boolean
  has_surplus_luxury?: boolean
  has_met_civs?: boolean
  has_diplomacy_dialogue?: boolean
  has_ranged_attack_option?: boolean
  needs_pantheon_faith?: boolean
  has_district_placement?: boolean
  has_unused_trade_route?: boolean
  can_upgrade_government?: boolean
  victory_goals?: string[]
  leaders?: string[]
  civilizations?: string[]
}

export interface LessonStats {
  hits: number
  settled: number
  wins: number
  regressions: number
  avgDelta: number
  gateRuns: number
  gatePasses: number
  lastAppliedTurn?: number
  lastGateAt?: string
  lastGateVerdict?: 'pass' | 'fail' | 'inconclusive'
  lastGateEvalWatermark?: string
}

export type LessonOrigin = 'builtin' | 'auto_reflect' | 'user_feedback'

export type LessonStage = 'active_global' | 'verifying' | 'inactive'

export interface LessonSourceRef {
  matchId: string
  matchTitle: string
  experimentGroup: string
  runIndex: number
  turns: number[]
}

export interface LearnedLesson {
  id: string
  ruleset: string
  origin: LessonOrigin
  category: LessonCategory
  title: string
  condition: LessonCondition
  advice: string
  antiPattern: string
  status: LessonStatus
  confidence: number
  stats: LessonStats
  sourcePlanIds: string[]
  createdAt?: string
  updatedAt?: string
}

export interface EnrichedLesson extends LearnedLesson {
  stage: LessonStage
  sources: LessonSourceRef[]
}

export function getLessonStage(status: LessonStatus): LessonStage {
  if (status === 'active' || status === 'locked_active') return 'active_global'
  if (status === 'trial' || status === 'gating' || status === 'candidate') return 'verifying'
  return 'inactive'
}

const VALID_CATEGORIES = new Set<LessonCategory>([
  'tactical',
  'economy',
  'expansion',
  'production',
  'diplomacy',
  'execution',
])

const NUMBER_CONDITION_KEYS = [
  'min_turn',
  'max_turn',
  'min_cities',
  'max_cities',
  'min_defenders',
  'max_defenders',
  'max_campuses',
  'max_holy_sites',
  'max_commercials',
  'max_specialty_districts',
] as const

const BOOL_CONDITION_KEYS = [
  'has_threats',
  'recently_threatened',
  'has_low_hp_defender',
  'has_exposed_builder',
  'has_exposed_settler',
  'has_builder',
  'has_settler',
  'has_idle_builder',
  'needs_production',
  'needs_research',
  'needs_civic',
  'has_surplus_luxury',
  'has_met_civs',
  'has_diplomacy_dialogue',
  'has_ranged_attack_option',
  'needs_pantheon_faith',
  'has_district_placement',
  'has_unused_trade_route',
  'can_upgrade_government',
] as const

export function sanitizeCondition(raw: unknown): LessonCondition {
  const out: LessonCondition = {}
  if (!raw || typeof raw !== 'object') return out
  const rec = raw as Record<string, unknown>
  for (const key of NUMBER_CONDITION_KEYS) {
    const val = rec[key]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 1000) {
      out[key] = Math.floor(val)
    }
  }
  for (const key of BOOL_CONDITION_KEYS) {
    if (typeof rec[key] === 'boolean') {
      out[key] = rec[key]
    }
  }
  for (const listKey of ['victory_goals', 'leaders', 'civilizations'] as const) {
    if (Array.isArray(rec[listKey])) {
      const vals = (rec[listKey] as unknown[])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim().slice(0, 40))
        .slice(0, 8)
      if (vals.length) out[listKey] = vals
    }
  }
  return out
}

export function sanitizeCategory(raw: unknown): LessonCategory {
  if (typeof raw === 'string' && VALID_CATEGORIES.has(raw as LessonCategory)) {
    return raw as LessonCategory
  }
  return 'tactical'
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - Math.floor(a.y / 2) - b.x + Math.floor(b.y / 2)
  const dy = a.y - b.y
  return Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dx + dy))
}

export function extractWorldFeatures(w: WorldState, m: Memory, victoryGoal: string) {
  const units = Object.values(w.units)
  const cities = Object.values(w.cities)
  const defenders = units.filter(defender)
  const hostiles = w.visibleHostiles.filter((h) => UNIT_TYPE_ZH[h.type || '']?.category !== 'civilian')
  const builders = units.filter((u) => u.type === 'UNIT_BUILDER')
  const settlers = units.filter((u) => u.type === 'UNIT_SETTLER')

  const hasExposedSettler = settlers.some((s) => {
    const inCity = cities.some((c) => c.x === s.x && c.y === s.y)
    const guarded = defenders.some((g) => g.x === s.x && g.y === s.y)
    return !inCity && !guarded && hostiles.some((h) => distance(h, s) <= 2)
  })

  const macro = analyzeMacroState(macroInputFromWorld(w), {
    victoryGoal,
    pantheonChosenInHistory: m.pantheonChosen,
  })

  return {
    turn: w.turn,
    cities: cities.length,
    has_threats: hostiles.length > 0,
    recently_threatened: m.recentlyThreatened,
    defenders: defenders.length,
    campuses: macro.districts.campus,
    holy_sites: macro.districts.holySite,
    commercials: macro.districts.commercial,
    specialty_districts: macro.districts.specialtyTotal,
    has_low_hp_defender: defenders.some((d) => d.damage >= 65),
    has_exposed_builder: builders.some((b) => exposed(w, b)),
    has_exposed_settler: hasExposedSettler,
    has_builder: builders.length > 0,
    has_settler: settlers.length > 0,
    has_idle_builder: m.waiting.length > 0,
    needs_production: cities.some((c) => c.productionHash === 0 || c.turnsLeft < 0),
    needs_research: !w.research && w.availableResearch.length > 0 && cities.length > 0,
    needs_civic: !w.civic && w.availableCivics.length > 0 && cities.length > 0,
    has_surplus_luxury: Object.values(w.extraLuxuries || {}).some((n) => n >= 2),
    has_met_civs: w.metCivs.length > 0,
    has_diplomacy_dialogue: Boolean(w.dialogue?.choices && w.dialogue.choices.length > 0),
    has_ranged_attack_option: (w.attackOptions || []).some(
      (a) => a.action === 'ranged_attack' || a.action === 'city_ranged_attack',
    ),
    needs_pantheon_faith: macro.pantheon.needsFaithAttention,
    has_district_placement: macro.districtOpportunities.length > 0,
    has_unused_trade_route: macro.trade.needsTrader,
    can_upgrade_government: macro.government.canUpgrade,
    victoryGoal,
  }
}

export function matchLessonCondition(
  cond: LessonCondition,
  w: WorldState,
  m: Memory,
  victoryGoal = '',
): { matched: boolean; specificity: number } {
  const f = extractWorldFeatures(w, m, victoryGoal)
  let specificity = 0

  if (cond.min_turn !== undefined) {
    if (f.turn < cond.min_turn) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_turn !== undefined) {
    if (f.turn > cond.max_turn) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.min_cities !== undefined) {
    if (f.cities < cond.min_cities) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_cities !== undefined) {
    if (f.cities > cond.max_cities) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.min_defenders !== undefined) {
    if (f.defenders < cond.min_defenders) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_defenders !== undefined) {
    if (f.defenders > cond.max_defenders) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_campuses !== undefined) {
    if (f.campuses > cond.max_campuses) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_holy_sites !== undefined) {
    if (f.holy_sites > cond.max_holy_sites) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_commercials !== undefined) {
    if (f.commercials > cond.max_commercials) return { matched: false, specificity: 0 }
    specificity++
  }
  if (cond.max_specialty_districts !== undefined) {
    if (f.specialty_districts > cond.max_specialty_districts) return { matched: false, specificity: 0 }
    specificity++
  }

  for (const key of BOOL_CONDITION_KEYS) {
    const expected = cond[key]
    if (expected !== undefined) {
      if (f[key] !== expected) return { matched: false, specificity: 0 }
      specificity++
    }
  }

  if (cond.victory_goals && cond.victory_goals.length > 0) {
    const ok = cond.victory_goals.some((g) => victoryGoal.includes(g))
    if (!ok) return { matched: false, specificity: 0 }
    specificity++
  }

  if (cond.leaders && cond.leaders.length > 0) {
    const lName = (w.matchMeta?.leader_name || '').toLowerCase()
    const lCode = (w.matchMeta?.leader_type || '').toLowerCase()
    const ok =
      (lName || lCode) &&
      cond.leaders.some((x) => {
        const needle = x.toLowerCase()
        return (lName && lName.includes(needle)) || (lCode && lCode.includes(needle))
      })
    if (!ok) return { matched: false, specificity: 0 }
    specificity += 2
  }

  if (cond.civilizations && cond.civilizations.length > 0) {
    const cName = (w.matchMeta?.civilization_name || '').toLowerCase()
    const cCode = (w.matchMeta?.civilization_type || '').toLowerCase()
    const ok =
      (cName || cCode) &&
      cond.civilizations.some((x) => {
        const needle = x.toLowerCase()
        return (cName && cName.includes(needle)) || (cCode && cCode.includes(needle))
      })
    if (!ok) return { matched: false, specificity: 0 }
    specificity += 2
  }

  return { matched: true, specificity }
}

const DEFAULT_STATS: LessonStats = {
  hits: 0,
  settled: 0,
  wins: 0,
  regressions: 0,
  avgDelta: 0,
  gateRuns: 0,
  gatePasses: 0,
}

function rowToLesson(row: {
  id: string
  ruleset: string
  origin: LessonOrigin
  category: string
  title: string
  condition_json: LessonCondition
  advice: string
  anti_pattern: string
  status: LessonStatus
  confidence: number
  stats_json: Partial<LessonStats>
  source_plan_ids: string[]
  created_at?: string
  updated_at?: string
}): LearnedLesson {
  return {
    id: row.id,
    ruleset: row.ruleset,
    origin: row.origin,
    category: sanitizeCategory(row.category),
    title: row.title,
    condition: sanitizeCondition(row.condition_json),
    advice: row.advice,
    antiPattern: row.anti_pattern || '',
    status: row.status,
    confidence: Number(row.confidence ?? 0.5),
    stats: { ...DEFAULT_STATS, ...(row.stats_json || {}) },
    sourcePlanIds: Array.isArray(row.source_plan_ids) ? row.source_plan_ids : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const BUILTIN_LESSON_SPECS: Array<{
  key: keyof typeof builtinRules
  category: LessonCategory
  condition: LessonCondition
}> = [
  {
    key: 'fragile',
    category: 'tactical',
    condition: { max_defenders: 1, has_low_hp_defender: true },
  },
  {
    key: 'exposed',
    category: 'tactical',
    condition: { has_exposed_builder: true },
  },
  {
    key: 'abandon',
    category: 'tactical',
    condition: { recently_threatened: true, max_defenders: 1 },
  },
  {
    key: 'idle',
    category: 'economy',
    condition: { has_idle_builder: true },
  },
  {
    key: 'production',
    category: 'production',
    condition: { recently_threatened: true, max_defenders: 1, needs_production: true },
  },
]

export async function ensureBuiltinLessons(ruleset: string): Promise<void> {
  for (const spec of BUILTIN_LESSON_SPECS) {
    const [title, advice, antiPattern] = builtinRules[spec.key]
    const id = `builtin:${ruleset}:${spec.key}`
    await pool.query(
      `INSERT INTO learned_lessons (
         id, ruleset, origin, category, title, condition_json, advice, anti_pattern, status, confidence, stats_json
       ) VALUES ($1,$2,'builtin',$3,$4,$5::jsonb,$6,$7,'active',0.85,$8::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [id, ruleset, spec.category, title, JSON.stringify(spec.condition), advice, antiPattern, JSON.stringify(DEFAULT_STATS)],
    )
  }
}

const LESSON_ORDER_SQL = `ORDER BY updated_at DESC, created_at DESC, id DESC`

type LessonRow = {
  id: string
  ruleset: string
  origin: LessonOrigin
  category: string
  title: string
  condition_json: LessonCondition
  advice: string
  anti_pattern: string
  status: LessonStatus
  confidence: number
  stats_json: Partial<LessonStats>
  source_plan_ids: string[]
  created_at: string
  updated_at: string
}

export async function listLessons(ruleset: string): Promise<LearnedLesson[]> {
  await ensureBuiltinLessons(ruleset)
  const rows = await queryAll<LessonRow>(
    `SELECT * FROM learned_lessons
     WHERE ruleset IN ($1, 'ALL')
     ${LESSON_ORDER_SQL}`,
    [ruleset],
  )
  return rows.map(rowToLesson)
}

export async function listAllLessons(ruleset?: string): Promise<LearnedLesson[]> {
  const filter = (ruleset || '').trim()
  if (filter && filter !== 'ALL') {
    return listLessons(filter)
  }
  await ensureBuiltinLessons('RULESET_EXPANSION_2')
  const rows = await queryAll<LessonRow>(
    `SELECT * FROM learned_lessons
     ${LESSON_ORDER_SQL}`,
  )
  return rows.map(rowToLesson)
}

export async function listAvailableLessonRulesets(): Promise<string[]> {
  const rows = await queryAll<{ ruleset: string }>(
    `SELECT DISTINCT ruleset FROM (
       SELECT ruleset FROM learned_lessons WHERE ruleset <> 'ALL' AND ruleset <> ''
       UNION
       SELECT ruleset FROM matches WHERE ruleset <> ''
     ) r
     ORDER BY ruleset ASC`,
  )
  const set = new Set<string>(['RULESET_EXPANSION_2'])
  for (const r of rows) {
    if (r.ruleset) set.add(r.ruleset)
  }
  return Array.from(set)
}

export function parseTurnNumbers(turnRange: string): number[] {
  const matches = turnRange.match(/\d+/g)
  if (!matches) return []
  return Array.from(
    new Set(matches.map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0)),
  ).sort((a, b) => a - b)
}

export function mergeLessonSources(
  lessons: LearnedLesson[],
  planLinks: Array<{
    planId: string
    matchId: string
    matchTitle: string
    experimentGroup: string
    runIndex: number
    turn: number
  }>,
  reflectionLinks: Array<{
    lessonIds: string[]
    matchId: string
    matchTitle: string
    experimentGroup: string
    runIndex: number
    turnRange: string
  }>,
): EnrichedLesson[] {
  const planById = new Map(planLinks.map((p) => [p.planId, p]))
  const byLesson = new Map<string, Map<string, LessonSourceRef>>()

  const addRef = (
    lessonId: string,
    info: { matchId: string; matchTitle: string; experimentGroup: string; runIndex: number },
    turns: number[],
  ) => {
    let matchMap = byLesson.get(lessonId)
    if (!matchMap) {
      matchMap = new Map()
      byLesson.set(lessonId, matchMap)
    }
    const existing = matchMap.get(info.matchId)
    if (!existing) {
      matchMap.set(info.matchId, {
        matchId: info.matchId,
        matchTitle: info.matchTitle,
        experimentGroup: info.experimentGroup,
        runIndex: info.runIndex,
        turns: [...turns],
      })
    } else {
      const merged = new Set([...existing.turns, ...turns])
      existing.turns = Array.from(merged).sort((a, b) => a - b)
    }
  }

  for (const lesson of lessons) {
    for (const planId of lesson.sourcePlanIds) {
      const link = planById.get(planId)
      if (link) {
        addRef(lesson.id, link, link.turn > 0 ? [link.turn] : [])
      }
    }
  }

  const lessonIdSet = new Set(lessons.map((l) => l.id))
  for (const r of reflectionLinks) {
    const turns = parseTurnNumbers(r.turnRange)
    for (const lid of r.lessonIds) {
      if (lessonIdSet.has(lid)) {
        addRef(lid, r, turns)
      }
    }
  }

  return lessons.map((lesson) => {
    const sources = Array.from(byLesson.get(lesson.id)?.values() ?? []).sort((a, b) => {
      if (a.experimentGroup !== b.experimentGroup) return a.experimentGroup.localeCompare(b.experimentGroup)
      return a.runIndex - b.runIndex
    })
    return {
      ...lesson,
      stage: getLessonStage(lesson.status),
      sources,
    }
  })
}

export async function enrichLessonsWithProvenance(lessons: LearnedLesson[]): Promise<EnrichedLesson[]> {
  if (!lessons.length) return []
  const allPlanIds = Array.from(new Set(lessons.flatMap((l) => l.sourcePlanIds).filter(Boolean)))
  const [planRows, reflRows] = await Promise.all([
    allPlanIds.length > 0
      ? queryAll<{
          plan_id: string
          match_id: string
          turn_number: number
          match_title: string
          experiment_group: string
          run_index: number
        }>(
          `SELECT p.id AS plan_id, p.match_id, p.turn_number,
                  m.title AS match_title, m.experiment_group, m.run_index
           FROM decision_plans p
           JOIN matches m ON m.id = p.match_id
           WHERE p.id = ANY($1::text[])`,
          [allPlanIds],
        )
      : Promise.resolve([]),
    queryAll<{
      lesson_ids: string[]
      match_id: string
      turn_range: string
      match_title: string
      experiment_group: string
      run_index: number
    }>(
      `SELECT r.lesson_ids, r.match_id, r.turn_range,
              m.title AS match_title, m.experiment_group, m.run_index
       FROM reflection_logs r
       JOIN matches m ON m.id = r.match_id
       WHERE jsonb_array_length(r.lesson_ids) > 0`,
    ),
  ])

  return mergeLessonSources(
    lessons,
    planRows.map((p) => ({
      planId: p.plan_id,
      matchId: p.match_id,
      matchTitle: p.match_title,
      experimentGroup: p.experiment_group || '',
      runIndex: p.run_index || 1,
      turn: p.turn_number,
    })),
    reflRows.map((r) => ({
      lessonIds: Array.isArray(r.lesson_ids) ? r.lesson_ids : [],
      matchId: r.match_id,
      matchTitle: r.match_title,
      experimentGroup: r.experiment_group || '',
      runIndex: r.run_index || 1,
      turnRange: r.turn_range || '',
    })),
  )
}

export async function getLessonById(id: string): Promise<LearnedLesson | null> {
  const row = await queryOne<{
    id: string
    ruleset: string
    origin: LessonOrigin
    category: string
    title: string
    condition_json: LessonCondition
    advice: string
    anti_pattern: string
    status: LessonStatus
    confidence: number
    stats_json: Partial<LessonStats>
    source_plan_ids: string[]
    created_at: string
    updated_at: string
  }>(`SELECT * FROM learned_lessons WHERE id = $1`, [id])
  return row ? rowToLesson(row) : null
}

export function selectMatchingLessonsFromList(
  all: LearnedLesson[],
  w: WorldState,
  m: Memory,
  victoryGoal: string,
  limit = 20,
): LearnedLesson[] {
  const eligibleStatuses = new Set<LessonStatus>(['locked_active', 'active', 'trial'])
  const scored: Array<{ lesson: LearnedLesson; score: number }> = []

  for (const lesson of all) {
    if (!eligibleStatuses.has(lesson.status)) continue
    const match = matchLessonCondition(lesson.condition, w, m, victoryGoal)
    if (!match.matched) continue
    // Require at least 1 explicit condition for auto_reflect lessons so overly broad rules don't pollute every turn
    if (lesson.origin === 'auto_reflect' && match.specificity === 0) continue

    const statusBonus =
      lesson.status === 'locked_active' ? 1.0 : lesson.status === 'active' ? 0.35 : 0.15
    const score = lesson.confidence + statusBonus + Math.min(0.4, match.specificity * 0.08)
    scored.push({ lesson, score })
  }

  scored.sort((a, b) => b.score - a.score)
  if (scored.length <= limit || limit < 2) {
    return scored.slice(0, limit).map((x) => x.lesson)
  }

  // Reserve balanced slots between tactical/execution guardrails and macro development lessons
  // so defensive rules never completely crowd out expansion/economy/production reminders.
  const isDefenseCat = (cat: LessonCategory) => cat === 'tactical' || cat === 'execution'
  const picked: Array<{ lesson: LearnedLesson; score: number }> = []
  const pickedIds = new Set<string>()

  // 1. Always honor locked_active lessons first
  for (const item of scored) {
    if (picked.length >= limit) break
    if (item.lesson.status === 'locked_active') {
      picked.push(item)
      pickedIds.add(item.lesson.id)
    }
  }

  const remaining = limit - picked.length
  if (remaining > 0) {
    const rest = scored.filter((item) => !pickedIds.has(item.lesson.id))
    const defPool = rest.filter((item) => isDefenseCat(item.lesson.category))
    const devPool = rest.filter((item) => !isDefenseCat(item.lesson.category))

    if (defPool.length > 0 && devPool.length > 0 && remaining >= 2) {
      const devQuota = Math.floor(remaining / 2)
      const defQuota = remaining - devQuota
      for (const item of devPool.slice(0, devQuota)) {
        picked.push(item)
        pickedIds.add(item.lesson.id)
      }
      for (const item of defPool.slice(0, defQuota)) {
        picked.push(item)
        pickedIds.add(item.lesson.id)
      }
    }
    // Fill any remaining slots in global score order
    for (const item of rest) {
      if (picked.length >= limit) break
      if (!pickedIds.has(item.lesson.id)) {
        picked.push(item)
        pickedIds.add(item.lesson.id)
      }
    }
  }

  return picked
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.lesson)
}

export async function selectLessonsForTurn(
  ruleset: string,
  w: WorldState,
  m: Memory,
  victoryGoal: string,
  limit = 20,
): Promise<LearnedLesson[]> {
  const all = await listLessons(ruleset)
  return selectMatchingLessonsFromList(all, w, m, victoryGoal, limit)
}

function normalizeTitleKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 32)
}

export async function upsertAutoLesson(input: {
  ruleset: string
  origin?: 'auto_reflect' | 'user_feedback'
  category: LessonCategory
  title: string
  condition: LessonCondition
  advice: string
  antiPattern: string
  sourcePlanId: string
  mergeIntoId?: string | null
  initialStatus?: LessonStatus
  initialConfidence?: number
}): Promise<LearnedLesson> {
  const origin = input.origin ?? 'auto_reflect'
  const effectiveRuleset = origin === 'user_feedback' ? 'ALL' : input.ruleset
  const initialStatus: LessonStatus =
    input.initialStatus ?? (origin === 'user_feedback' ? 'trial' : 'candidate')
  const initialConfidence =
    input.initialConfidence ?? (origin === 'user_feedback' ? 0.72 : 0.5)
  const cond = sanitizeCondition(input.condition)
  const category = sanitizeCategory(input.category)
  const title = input.title.trim().slice(0, 60)
  const advice = input.advice.trim().slice(0, 260)
  const antiPattern = input.antiPattern.trim().slice(0, 180)

  const existing = await listLessons(input.ruleset)
  let target: LearnedLesson | undefined

  if (input.mergeIntoId) {
    target = existing.find((l) => l.id === input.mergeIntoId && l.origin !== 'builtin')
  }
  if (!target && origin !== 'user_feedback') {
    const key = normalizeTitleKey(title)
    target = existing.find(
      (l) =>
        l.origin !== 'user_feedback' &&
        l.category === category &&
        (normalizeTitleKey(l.title) === key ||
          (Object.keys(cond).length > 0 && JSON.stringify(l.condition) === JSON.stringify(cond))),
    )
  }

  if (target) {
    // Do not overwrite builtin guardrails or manually locked lessons
    if (target.origin === 'builtin' || target.status === 'locked_disabled' || target.status === 'locked_active') {
      const mergedSources = Array.from(new Set([...target.sourcePlanIds, input.sourcePlanId].filter(Boolean))).slice(-20)
      await pool.query(
        `UPDATE learned_lessons SET source_plan_ids = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [target.id, JSON.stringify(mergedSources)],
      )
      return (await getLessonById(target.id))!
    }
    const mergedSources = Array.from(new Set([...target.sourcePlanIds, input.sourcePlanId].filter(Boolean))).slice(-20)
    const nextStatus: LessonStatus =
      origin === 'user_feedback'
        ? target.status === 'active'
          ? 'active'
          : 'trial'
        : target.status === 'retired'
          ? 'candidate'
          : target.status
    const nextConfidence =
      origin === 'user_feedback' ? Math.max(target.confidence, initialConfidence) : target.confidence
    const nextRuleset = origin === 'user_feedback' ? 'ALL' : target.ruleset
    await pool.query(
      `UPDATE learned_lessons
       SET ruleset = $2,
           origin = CASE WHEN $3 = 'user_feedback' THEN 'user_feedback' ELSE origin END,
           advice = $4,
           anti_pattern = CASE WHEN $5 <> '' THEN $5 ELSE anti_pattern END,
           condition_json = CASE WHEN $6::jsonb <> '{}'::jsonb THEN $6::jsonb ELSE condition_json END,
           status = $7,
           confidence = $8,
           source_plan_ids = $9::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        target.id,
        nextRuleset,
        origin,
        advice,
        antiPattern,
        JSON.stringify(cond),
        nextStatus,
        nextConfidence,
        JSON.stringify(mergedSources),
      ],
    )
    return (await getLessonById(target.id))!
  }

  const prefix = origin === 'user_feedback' ? 'user' : 'auto'
  const hash = createHash('sha1')
    .update(`${effectiveRuleset}:${category}:${title}:${JSON.stringify(cond)}`)
    .update(origin === 'user_feedback' ? JSON.stringify([advice, antiPattern]) : '')
    .digest('hex')
    .slice(0, 10)
  const id = `${prefix}:${hash}`
  await pool.query(
    `INSERT INTO learned_lessons (
       id, ruleset, origin, category, title, condition_json, advice, anti_pattern, status, confidence, stats_json, source_plan_ids
     ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11::jsonb,$12::jsonb)
     ON CONFLICT (id) DO ${origin === 'user_feedback' ? 'NOTHING' : `UPDATE SET
       advice = EXCLUDED.advice,
       anti_pattern = EXCLUDED.anti_pattern,
       status = EXCLUDED.status,
       confidence = GREATEST(learned_lessons.confidence, EXCLUDED.confidence),
       source_plan_ids = EXCLUDED.source_plan_ids,
       updated_at = NOW()`}`,
    [
      id,
      effectiveRuleset,
      origin,
      category,
      title,
      JSON.stringify(cond),
      advice,
      antiPattern,
      initialStatus,
      initialConfidence,
      JSON.stringify(DEFAULT_STATS),
      JSON.stringify(input.sourcePlanId ? [input.sourcePlanId] : []),
    ],
  )
  return (await getLessonById(id))!
}

export async function overrideLessonStatus(
  id: string,
  status: 'locked_active' | 'locked_disabled' | 'active' | 'trial' | 'candidate' | 'retired',
): Promise<LearnedLesson | null> {
  const res = await pool.query(
    `UPDATE learned_lessons SET status = $2, updated_at = NOW() WHERE id = $1`,
    [id, status],
  )
  if (!res.rowCount) return null
  return getLessonById(id)
}

export async function updateLessonContent(
  id: string,
  patch: {
    title?: string
    advice?: string
    antiPattern?: string
    category?: LessonCategory
    condition?: LessonCondition
  },
): Promise<LearnedLesson | null> {
  const existing = await getLessonById(id)
  if (!existing) return null
  const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 60) || existing.title : existing.title
  const nextAdvice =
    patch.advice !== undefined ? patch.advice.trim().slice(0, 260) || existing.advice : existing.advice
  const nextAnti =
    patch.antiPattern !== undefined ? patch.antiPattern.trim().slice(0, 180) : existing.antiPattern
  const nextCat = patch.category !== undefined ? sanitizeCategory(patch.category) : existing.category
  const nextCond = patch.condition !== undefined ? sanitizeCondition(patch.condition) : existing.condition

  await pool.query(
    `UPDATE learned_lessons
     SET title = $2, advice = $3, anti_pattern = $4, category = $5, condition_json = $6::jsonb, updated_at = NOW()
     WHERE id = $1`,
    [id, nextTitle, nextAdvice, nextAnti, nextCat, JSON.stringify(nextCond)],
  )
  return getLessonById(id)
}

export async function deleteLessonById(id: string): Promise<boolean> {
  const res = await pool.query(`DELETE FROM learned_lessons WHERE id = $1 AND origin <> 'builtin'`, [id])
  return (res.rowCount ?? 0) > 0
}
