import { cityHealthSummary, victorySummary, type CityTelemetry, type VictoryProgress } from "../domain/cityHealth.js"
import { EVALUATOR_VERSION, aggregateTurnEvaluations, evaluateTimeline } from "./evaluator.js"
import { evaluationFrames } from "./review.js"
import { createHash } from 'node:crypto'
import { nationalPowerBreakdown, powerProfile } from './nationalPower.js'
import type { PoolClient } from 'pg'
import { pool, queryAll, queryOne } from '../db.js'
import type { WorldState } from '../domain/world.js'
import { getLessonStage, type LessonOrigin, type LessonStage, type LessonStatus } from './lessonsStore.js'

export function computeSpawnFingerprint(w: Pick<WorldState, 'turn' | 'units' | 'cities'>): string {
  // Only T1 or T2 initial spawn positions reliably identify the exact same start save.
  if (w.turn > 2) return ''
  const parts: string[] = []
  for (const c of Object.values(w.cities || {})) {
    parts.push(`C:${c.x},${c.y}`)
  }
  for (const u of Object.values(w.units || {})) {
    parts.push(`U:${u.type}@${u.x},${u.y}`)
  }
  parts.sort()
  return parts.join('|').slice(0, 240)
}

export function saveIdentityKey(value: unknown, player: number): string {
  if (typeof value !== 'string' || !/^[0-9a-f]+(?:-[0-9a-f]+){3}$/i.test(value) || value.length > 100) {
    return ''
  }
  return createHash('sha256').update(`${value}:${player}`).digest('hex')
}

async function lockExperimentGroups(client: PoolClient, groups: string[]): Promise<void> {
  const unique = Array.from(new Set(groups.map((g) => g.trim()).filter(Boolean))).sort()
  for (const group of unique) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`experiment:${group}`])
  }
}

export async function resequenceExperimentGroup(client: PoolClient, group: string): Promise<void> {
  const trimmed = group.trim()
  if (!trimmed) return
  await lockExperimentGroups(client, [trimmed])
  await client.query(
    `WITH ranked AS (
       SELECT id, ROW_NUMBER() OVER (ORDER BY started_at ASC, id ASC)::int AS new_run_index
       FROM matches
       WHERE experiment_group = $1
     )
     UPDATE matches m
     SET run_index = r.new_run_index
     FROM ranked r
     WHERE m.id = r.id AND m.run_index IS DISTINCT FROM r.new_run_index`,
    [trimmed],
  )
}

async function nextExperimentRun(client: PoolClient, group: string): Promise<number> {
  if (!group) return 1
  await lockExperimentGroups(client, [group])
  const result = await client.query<{ next_run: number }>(
    `SELECT COALESCE(MAX(run_index), 0)::int + 1 AS next_run
     FROM matches WHERE experiment_group = $1`,
    [group],
  )
  return result.rows[0]?.next_run ?? 1
}

export interface ExperimentAssignmentInput {
  saveIdentity?: string
  explicitGroup?: string
  spawnFingerprint?: string
  civilization?: string
  leader?: string
  ruleset?: string
  difficulty?: string
  gameSpeed?: string
  mapType?: string
}

export async function resolveExperimentAssignment(
  client: PoolClient,
  {
    saveIdentity = '',
    explicitGroup = '',
    spawnFingerprint = '',
    civilization = '',
    leader = '',
    ruleset = '',
    difficulty = '',
    gameSpeed = '',
    mapType = '',
  }: ExperimentAssignmentInput,
): Promise<{ experimentGroup: string; runIndex: number }> {
  let experimentGroup = explicitGroup.trim().slice(0, 120)

  if (!experimentGroup && saveIdentity) {
    const sameSave = await client.query<{ experiment_group: string }>(
      `SELECT experiment_group FROM matches
       WHERE save_identity = $1 AND experiment_group <> ''
       ORDER BY started_at ASC, id ASC LIMIT 1`,
      [saveIdentity],
    )
    if (sameSave.rows[0]?.experiment_group) {
      experimentGroup = sameSave.rows[0].experiment_group
    }
  }

  // Fallback for saves created before save_identity existed: match an earlier run with the exact
  // same T1/T2 spawn fingerprint and match setup when at least one side lacks save_identity.
  const hasMatchSetup = Boolean(spawnFingerprint && civilization && leader && ruleset && difficulty && gameSpeed && mapType)
  if (!experimentGroup && hasMatchSetup) {
    const legacyMatch = await client.query<{ id: string; experiment_group: string }>(
      `SELECT id, experiment_group FROM matches
       WHERE spawn_fingerprint = $1
         AND civilization = $2
         AND leader = $3
         AND ruleset = $4
         AND difficulty = $5
         AND game_speed = $6
         AND map_type = $7
         AND (save_identity = '' OR $8 = '')
       ORDER BY (experiment_group <> '') DESC, started_at ASC, id ASC
       LIMIT 1`,
      [spawnFingerprint, civilization, leader, ruleset, difficulty, gameSpeed, mapType, saveIdentity],
    )
    const matched = legacyMatch.rows[0]
    if (matched) {
      experimentGroup = matched.experiment_group ||
        (saveIdentity ? `存档 · ${saveIdentity.slice(0, 24)}` : `开局 · ${spawnFingerprint.slice(0, 36)}`)
      if (!matched.experiment_group) {
        await lockExperimentGroups(client, [experimentGroup])
        await client.query(
          `UPDATE matches
           SET experiment_group = $1
           WHERE experiment_group = ''
             AND spawn_fingerprint = $2
             AND civilization = $3
             AND leader = $4
             AND ruleset = $5
             AND difficulty = $6
             AND game_speed = $7
             AND map_type = $8
             AND (save_identity = '' OR $9 = '')`,
          [experimentGroup, spawnFingerprint, civilization, leader, ruleset, difficulty, gameSpeed, mapType, saveIdentity],
        )
        await resequenceExperimentGroup(client, experimentGroup)
      }
    }
  }

  if (!experimentGroup && saveIdentity) {
    experimentGroup = `存档 · ${saveIdentity.slice(0, 24)}`
  }

  return { experimentGroup, runIndex: await nextExperimentRun(client, experimentGroup) }
}

export async function updateMatchExperimentGroup(matchId: string, newGroupRaw: string): Promise<{
  experimentGroup: string
  runIndex: number
} | null> {
  const newGroup = newGroupRaw.trim().slice(0, 120)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query<{ experiment_group: string; run_index: number }>(
      'SELECT experiment_group, run_index FROM matches WHERE id = $1 FOR UPDATE',
      [matchId],
    )
    const match = existing.rows[0]
    if (!match) {
      await client.query('ROLLBACK')
      return null
    }
    const oldGroup = match.experiment_group || ''
    await lockExperimentGroups(client, [oldGroup, newGroup])
    await client.query(
      `UPDATE matches SET experiment_group = $2,
        run_index = CASE WHEN $2 = '' THEN 1 ELSE run_index END,
        title = CASE WHEN id LIKE 'match-live-%' AND save_identity = ''
          AND experiment_group <> '' AND right(title, length($3)) = $3
          THEN left(title, -length($3)) ELSE title END
       WHERE id = $1`,
      [matchId, newGroup, ` · 第 ${match.run_index} 轮`],
    )
    if (oldGroup && oldGroup !== newGroup) {
      await resequenceExperimentGroup(client, oldGroup)
    }
    if (newGroup) {
      await resequenceExperimentGroup(client, newGroup)
    }
    const updatedRow = await client.query<{ run_index: number }>(
      'SELECT run_index FROM matches WHERE id = $1',
      [matchId],
    )
    await client.query('COMMIT')
    return { experimentGroup: newGroup, runIndex: updatedRow.rows[0]?.run_index ?? 1 }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export interface RunTurnPoint {
  turn: number
  evaluatorVersion?: string
  cityHealth?: ReturnType<typeof cityHealthSummary>
  victory?: ReturnType<typeof victorySummary>
  militaryStrength?: number | null
  powerCoverage?: number
  diplomaticInfluence?: number | null
  faithStock?: number | null
  cityManagementScore?: number | null
  opportunityScore?: number | null
  hasSnapshot?: boolean
  overallScore: number | null
  executionScore: number | null
  tacticalScore: number | null
  economyScore: number | null
  tempoScore: number | null
  horizonSettled: number | null
  severe: boolean
  cities: number
  population: number
  units: number
  military: number | null
  faithPerTurn: number | null
  powerScore: number | null
  science: number | null
  culture: number | null
  production: number
  gold: number | null
  eraScore: number | null
  goldenAgeGap: number | null
  goldPerTurn: number | null
}

export interface ExperimentRunComparison {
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
  blockedTurns: number[]
  lessonsApplied: number
  milestones: Record<string, RunTurnPoint | null> // keys: "T10", "T20", "T30", "T50", "latest"
  series: RunTurnPoint[]
}

export interface ExperimentRelatedLesson {
  id: string
  title: string
  category: string
  origin: LessonOrigin
  status: LessonStatus
  stage: LessonStage
  ruleset: string
  confidence: number
  producedInRuns: number[]
  appliedInGroup: number
}

export interface ExperimentComparisonResponse {
  group: string
  groups: Array<{ group: string; runCount: number; latestAt: string }>
  powerProfile: ReturnType<typeof powerProfile>
  commonMaxTurn: number
  runs: ExperimentRunComparison[]
  relatedLessons: ExperimentRelatedLesson[]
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

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

export function readEraScore(value: number | null, display: string | null): number | null {
  if (value != null && Number.isFinite(value)) return value
  const legacy = display?.trim().match(/^(?:时代分\s*(\d+(?:\.\d+)?)(?=\s|$)|(\d+(?:\.\d+)?)\s*\/\s*\d)/)
  return legacy ? Number(legacy[1] ?? legacy[2]) : null
}

export function goldenAgeGap(score: number | null, threshold: number | null, display: string | null) {
  const legacy = display?.trim().match(/^\d+\s*\/\s*(\d+)/)
  const target = threshold ?? Number(legacy?.[1])
  return score != null && Number.isFinite(target) && target > 0 ? Math.max(0, target - score) : null
}

export function computeCommonTurnDelta(runs: ExperimentRunComparison[]) {
  if (runs.length < 2) return null
  const base = runs[0]
  const latest = runs[runs.length - 1]
  const baseMax = base.series.at(-1)?.turn ?? base.currentTurn
  const latestMax = latest.series.at(-1)?.turn ?? latest.currentTurn
  const eligible = new Set(base.series.filter(p => p.hasSnapshot !== false).map(p => p.turn))
  const commonTurn = Math.max(0, ...latest.series.filter(p => eligible.has(p.turn) && p.hasSnapshot !== false &&
    p.turn <= Math.min(baseMax, latestMax)).map(p => p.turn))
  if (commonTurn <= 0) return null

  const baselineByTurn = new Map(base.series.map((point) => [point.turn, point]))
  const differences: number[] = []
  for (const point of latest.series) {
    const baseline = baselineByTurn.get(point.turn)
    if (point.turn > commonTurn || point.overallScore == null || baseline?.overallScore == null) continue
    if (point.horizonSettled !== baseline.horizonSettled || point.evaluatorVersion !== baseline.evaluatorVersion) continue
    differences.push(point.overallScore - baseline.overallScore)
  }
  const basePt = baselineByTurn.get(commonTurn)
  const latestPt = latest.series.find((point) => point.turn === commonTurn)
  const comparableTurns = new Set(latest.series.filter(p => p.turn <= commonTurn &&
    p.overallScore != null && baselineByTurn.get(p.turn)?.overallScore != null &&
    p.horizonSettled === baselineByTurn.get(p.turn)?.horizonSettled && p.evaluatorVersion === baselineByTurn.get(p.turn)?.evaluatorVersion).map(p => p.turn))
  const baseSevere = base.series.filter(p => comparableTurns.has(p.turn) && p.severe).length
  const latestSevere = latest.series.filter(p => comparableTurns.has(p.turn) && p.severe).length
  const shared = new Set(latest.series.filter(p => p.turn <= commonTurn && eligible.has(p.turn)).map(p => p.turn))

  return {
    baselineRun: base.runIndex,
    latestRun: latest.runIndex,
    commonTurn,
    powerScoreDelta: basePt?.powerScore != null && latestPt?.powerScore != null
      ? round1(latestPt.powerScore - basePt.powerScore)
      : null,
    comparedTurns: differences.length,
    overallScoreDelta: differences.length
      ? round1(differences.reduce((sum, value) => sum + value, 0) / differences.length)
      : null,
    severeIncidentsDelta: latestSevere - baseSevere,
    blockedActionsDelta:
      latest.blockedTurns.filter(turn => shared.has(turn)).length -
      base.blockedTurns.filter(turn => shared.has(turn)).length,
    citiesDelta: basePt && latestPt ? latestPt.cities - basePt.cities : null,
    populationDelta: basePt && latestPt ? latestPt.population - basePt.population : null,
    scienceDelta:
      basePt?.science != null && latestPt?.science != null
        ? round1(latestPt.science - basePt.science)
        : null,
    cultureDelta:
      basePt?.culture != null && latestPt?.culture != null
        ? round1(latestPt.culture - basePt.culture)
        : null,
    productionDelta:
      basePt && latestPt ? round1(latestPt.production - basePt.production) : null,
    eraScoreDelta:
      basePt?.eraScore != null && latestPt?.eraScore != null
        ? latestPt.eraScore - basePt.eraScore
        : null,
    goldenAgeGapDelta:
      basePt?.goldenAgeGap != null && latestPt?.goldenAgeGap != null
        ? latestPt.goldenAgeGap - basePt.goldenAgeGap
        : null,
    goldPerTurnDelta:
      basePt?.goldPerTurn != null && latestPt?.goldPerTurn != null
        ? round1(latestPt.goldPerTurn - basePt.goldPerTurn)
        : null,
  }
}

export async function buildExperimentComparison(
  matchId?: string,
  requestedGroup?: string,
): Promise<ExperimentComparisonResponse> {
  const groups = await queryAll<{ group: string; run_count: number; latest_at: string }>(
    `SELECT experiment_group AS group, COUNT(*)::int AS run_count, MAX(updated_at) AS latest_at
     FROM matches
     WHERE experiment_group <> ''
     GROUP BY experiment_group
     ORDER BY MAX(updated_at) DESC`,
  )

  let group = (requestedGroup || '').trim()
  if (!group && matchId) {
    const cur = await queryOne<{ experiment_group: string }>(
      `SELECT experiment_group FROM matches WHERE id = $1`,
      [matchId],
    )
    group = cur?.experiment_group || ''
  }
  if (!group && !matchId && groups.length > 0) {
    group = groups[0].group
  }

  if (!group) {
    return {
      group: '',
      groups: groups.map((g) => ({ group: g.group, runCount: g.run_count, latestAt: g.latest_at })),
      powerProfile: powerProfile([]),
      commonMaxTurn: 0,
      runs: [],
      relatedLessons: [],
      deltaLatestVsBaseline: null,
    }
  }

  const matchRows = await queryAll<{
    id: string
    title: string
    run_index: number
    status: string
    started_at: string
    current_turn: number
    spawn_fingerprint: string
    save_identity: string
    victory_goal: string | null
    action_mode: string | null
  }>(
    `SELECT m.id, m.title, m.run_index, m.status, m.started_at, m.current_turn,
            m.spawn_fingerprint, m.save_identity, c.victory_goal, c.action_mode
     FROM matches m
     LEFT JOIN match_configs c ON c.match_id = m.id
     WHERE m.experiment_group = $1
     ORDER BY m.run_index ASC, m.started_at ASC`,
    [group],
  )

  const profile = powerProfile([matchRows[0]?.victory_goal || ''])
  const baselineByTurn = new Map<number, RunTurnPoint>()
  const baselineSave = matchRows[0]?.save_identity || ''
  const baselineFp = matchRows[0]?.spawn_fingerprint || ''
  const runs: ExperimentRunComparison[] = []

  for (const m of matchRows) {
    const [turnRows, evalRows, execStats, appStats] = await Promise.all([
      queryAll<{
        turn_number: number
        city_data: Array<CityTelemetry & { population?: number; loyalty?: number | null }>
        victory_progress: VictoryProgress | null
        victory_player: number | null
        faith_stock: number | null
        military_strength: number | null
        diplomatic_influence: number | null
        cities_count: number
        population: number
        units_count: number
        military: number | null
        faith: number | null
        production: number
        science: number | null
        culture: number | null
        gold: number | null
        golden_age_threshold: number | null
        era_score_value: number | null
        era_score: string | null
        gold_per_turn: number | null
      }>(
        `SELECT t.turn_number, t.cities_json AS city_data,
                t.resources_json->'victory_progress' AS victory_progress,
                (t.resources_json->>'victory_player')::int AS victory_player,
                (t.resources_json->>'faith')::real AS faith_stock,
                (t.resources_json->>'military_strength')::real AS military_strength,
                (t.resources_json->>'diplomatic_influence')::real AS diplomatic_influence,
                jsonb_array_length(t.cities_json)::int AS cities_count,
                COALESCE((SELECT sum((c->>'population')::int) FROM jsonb_array_elements(t.cities_json) c), 0)::int AS population,
                jsonb_array_length(t.units_json)::int AS units_count,
                (SELECT CASE WHEN count(*) = count(u->>'category')
                         THEN count(*) FILTER (WHERE u->>'category' NOT IN ('civilian', 'support'))::int END
                 FROM jsonb_array_elements(t.units_json) u) AS military,
                (t.resources_json->>'faith_per_turn')::real AS faith,
                COALESCE((SELECT sum(COALESCE((c->>'production_yield')::real,
                         CASE WHEN jsonb_typeof(c->'production') = 'number' THEN (c->>'production')::real END))
                         FROM jsonb_array_elements(t.cities_json) c), 0)::real AS production,
                (t.resources_json->>'science_per_turn')::real AS science,
                (t.resources_json->>'culture_per_turn')::real AS culture,
                (t.resources_json->>'gold')::real AS gold,
                (t.resources_json->>'golden_age_threshold')::real AS golden_age_threshold,
                (t.resources_json->>'era_score_value')::real AS era_score_value,
                t.resources_json->>'era_score' AS era_score,
                (t.resources_json->>'gold_per_turn')::real AS gold_per_turn
         FROM match_turns t
         WHERE t.match_id = $1
         ORDER BY t.turn_number ASC`,
        [m.id],
      ),
      evaluationFrames(m.id).then(rows => {
        const rolls = aggregateTurnEvaluations(evaluateTimeline(rows))
        return rolls.map(e => ({
          turn_number: e.turn, version: EVALUATOR_VERSION, overall_score: e.overallScore,
          execution_score: e.executionScore, tactical_score: e.tacticalScore,
          economy_score: e.economyScore, tempo_score: e.tempoScore, horizon_settled: e.horizonSettled,
          severe_incident: e.severeIncident, metrics_json: e.metrics,
        }))
      }),
      queryAll<{ turn_number: number }>(
        `SELECT turn_number FROM action_executions
         WHERE match_id = $1 AND status IN ('blocked', 'failed')`,
        [m.id],
      ),
      queryOne<{ applied: number }>(
        `SELECT COUNT(*)::int AS applied FROM lesson_applications WHERE match_id = $1`,
        [m.id],
      ),
    ])

    const evalByTurn = new Map(evalRows.map((e) => [e.turn_number, e]))
    const turnByNum = new Map(turnRows.map((t) => [t.turn_number, t]))
    const allTurns = Array.from(new Set([...turnByNum.keys(), ...evalByTurn.keys()])).sort((a, b) => a - b)

    const series: RunTurnPoint[] = allTurns.map((tn) => {
      const t = turnByNum.get(tn)
      const e = evalByTurn.get(tn)
      const em = e?.metrics_json?.now
      const eraScore = readEraScore(t?.era_score_value ?? null, t?.era_score ?? null)
      const point: RunTurnPoint = {
        turn: tn,
        evaluatorVersion: e?.version,
        hasSnapshot: Boolean(t),
        cityHealth: t ? cityHealthSummary(t.city_data) : undefined,
        victory: t?.victory_player != null ? victorySummary(t.victory_progress ?? undefined, t.victory_player, m.victory_goal || '') : undefined,
        faithStock: t?.faith_stock ?? null,
        militaryStrength: t?.military_strength ?? null,
        diplomaticInfluence: t?.diplomatic_influence ?? null,
        cityManagementScore: e?.metrics_json.decisionQuality?.cityManagement ?? null,
        opportunityScore: e?.metrics_json.decisionQuality?.opportunity ?? null,
        overallScore: e ? Number(e.overall_score) : null,
        executionScore: e ? Number(e.execution_score) : null,
        tacticalScore: e ? Number(e.tactical_score) : null,
        economyScore: e ? Number(e.economy_score) : null,
        tempoScore: e?.tempo_score == null ? null : Number(e.tempo_score),
        severe: Boolean(e?.severe_incident),
        cities: t?.cities_count ?? em?.cities ?? 0,
        population: t?.population ?? em?.population ?? 0,
        units: t?.units_count ?? 0,
        military: t?.military ?? null,
        faithPerTurn: t?.faith ?? null,
        powerScore: null,
        science: t?.science ?? em?.science ?? null,
        culture: t?.culture ?? em?.culture ?? null,
        production: Number(t?.production ?? em?.production ?? 0),
        gold: t?.gold ?? em?.gold ?? null,
        eraScore,
        goldenAgeGap: goldenAgeGap(eraScore, t?.golden_age_threshold ?? null, t?.era_score ?? null),
        horizonSettled: e?.horizon_settled ?? null,
        goldPerTurn: t?.gold_per_turn ?? em?.income ?? null,
      }
      if (t) {
        if (runs.length === 0) baselineByTurn.set(tn, point)
        const baseline = baselineByTurn.get(tn)
        if (baseline) {
          const power = nationalPowerBreakdown(point, baseline, profile)
          point.powerScore = power.score
          point.powerCoverage = power.coverage
        }
      }
      return point
    })

    const scored = series.filter((p) => p.overallScore !== null)
    const avg = (vals: number[]) => (vals.length ? round1(vals.reduce((a, b) => a + b, 0) / vals.length) : null)

    const pickMilestone = (target: number) => series.find((p) => p.turn === target) ?? null
    const milestones: Record<string, RunTurnPoint | null> = {
      T10: pickMilestone(10),
      T20: pickMilestone(20),
      T30: pickMilestone(30),
      T50: pickMilestone(50),
      latest: series.at(-1) ?? null,
    }

    runs.push({
      matchId: m.id,
      title: m.title,
      runIndex: m.run_index,
      status: m.status,
      startedAt: m.started_at,
      currentTurn: m.current_turn,
      victoryGoal: m.victory_goal || '科技胜利',
      actionMode: m.action_mode || 'manual',
      spawnFingerprint: m.spawn_fingerprint || '',
      sameSpawnAsBaseline: Boolean(
        (baselineSave && m.save_identity && m.save_identity === baselineSave) ||
          (baselineFp &&
            m.spawn_fingerprint &&
            m.spawn_fingerprint === baselineFp &&
            (!baselineSave || !m.save_identity || m.save_identity === baselineSave)),
      ),
      evaluatedTurns: scored.length,
      avgOverallScore: avg(scored.map((p) => p.overallScore!)),
      avgExecutionScore: avg(scored.map((p) => p.executionScore!)),
      avgTacticalScore: avg(scored.map((p) => p.tacticalScore!)),
      avgEconomyScore: avg(scored.map((p) => p.economyScore!)),
      severeIncidents: series.filter((p) => p.severe).length,
      blockedActions: execStats.length,
      blockedTurns: execStats.map((action) => action.turn_number),
      lessonsApplied: appStats?.applied ?? 0,
      milestones,
      series,
    })
  }

  let deltaLatestVsBaseline = null
  for (const run of runs.slice(1)) {
    deltaLatestVsBaseline = computeCommonTurnDelta([runs[0], run])
    if (deltaLatestVsBaseline) {
      run.scoreVsBaseline = {
        delta: deltaLatestVsBaseline.overallScoreDelta,
        comparedTurns: deltaLatestVsBaseline.comparedTurns,
      }
    }
  }
  const commonMaxTurn = deltaLatestVsBaseline?.commonTurn ?? (runs[0]?.series.at(-1)?.turn ?? 0)

  // Collect global lessons produced in or applied during runs of this experiment group
  const matchIds = matchRows.map((m) => m.id)
  const runByMatch = new Map(matchRows.map((m) => [m.id, m.run_index]))
  const relatedLessons: ExperimentRelatedLesson[] = []
  if (matchIds.length > 0) {
    const [producedByPlan, producedByRefl, appliedRows] = await Promise.all([
      queryAll<{ lesson_id: string; match_id: string }>(
        `SELECT l.id AS lesson_id, p.match_id
         FROM learned_lessons l
         JOIN decision_plans p ON p.id = ANY(ARRAY(SELECT jsonb_array_elements_text(l.source_plan_ids)))
         WHERE p.match_id = ANY($1::text[])`,
        [matchIds],
      ),
      queryAll<{ lesson_id: string; match_id: string }>(
        `SELECT jsonb_array_elements_text(r.lesson_ids) AS lesson_id, r.match_id
         FROM reflection_logs r
         WHERE r.match_id = ANY($1::text[]) AND jsonb_array_length(r.lesson_ids) > 0`,
        [matchIds],
      ),
      queryAll<{ lesson_id: string; cnt: number }>(
        `SELECT lesson_id, COUNT(*)::int AS cnt
         FROM lesson_applications
         WHERE match_id = ANY($1::text[])
         GROUP BY lesson_id`,
        [matchIds],
      ),
    ])

    const producedRunsMap = new Map<string, Set<number>>()
    for (const row of [...producedByPlan, ...producedByRefl]) {
      const runIdx = runByMatch.get(row.match_id)
      if (!runIdx) continue
      let set = producedRunsMap.get(row.lesson_id)
      if (!set) {
        set = new Set()
        producedRunsMap.set(row.lesson_id, set)
      }
      set.add(runIdx)
    }
    const appliedMap = new Map(appliedRows.map((r) => [r.lesson_id, r.cnt]))
    const lessonIds = Array.from(new Set([...producedRunsMap.keys(), ...appliedMap.keys()]))
    if (lessonIds.length > 0) {
      const lessonRows = await queryAll<{
        id: string
        title: string
        category: string
        origin: LessonOrigin
        status: LessonStatus
        ruleset: string
        confidence: number
      }>(
        `SELECT id, title, category, origin, status, ruleset, confidence
         FROM learned_lessons
         WHERE id = ANY($1::text[])`,
        [lessonIds],
      )
      for (const l of lessonRows) {
        relatedLessons.push({
          id: l.id,
          title: l.title,
          category: l.category,
          origin: l.origin,
          status: l.status,
          stage: getLessonStage(l.status),
          ruleset: l.ruleset,
          confidence: Number(l.confidence ?? 0.5),
          producedInRuns: Array.from(producedRunsMap.get(l.id) ?? []).sort((a, b) => a - b),
          appliedInGroup: appliedMap.get(l.id) ?? 0,
        })
      }
      relatedLessons.sort((a, b) => {
        if ((b.producedInRuns.length > 0 ? 1 : 0) !== (a.producedInRuns.length > 0 ? 1 : 0)) {
          return (b.producedInRuns.length > 0 ? 1 : 0) - (a.producedInRuns.length > 0 ? 1 : 0)
        }
        return b.appliedInGroup - a.appliedInGroup || b.confidence - a.confidence
      })
    }
  }

  return {
    group,
    groups: groups.map((g) => ({ group: g.group, runCount: g.run_count, latestAt: g.latest_at })),
    powerProfile: profile,
    commonMaxTurn,
    runs,
    relatedLessons,
    deltaLatestVsBaseline,
  }
}
