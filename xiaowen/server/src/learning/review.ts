import { confirmedSites } from '../agent/leaderPlan.js'
import { CONFIG } from '../config.js'
import { queryAll, queryOne } from '../db.js'
import type { WorldState } from '../domain/world.js'
import { persistTurnEvaluations } from './evaluator.js'
import { frozenProtocol } from "./experimentProtocol.js"
import { matchLessonCondition, selectMatchingLessonsFromList, selectLessonsForTurn, type LearnedLesson } from './lessonsStore.js'
import { settleLessonApplications } from './lifecycle.js'
import { analyzeMacroState, macroInputFromWorld, scaledTurn } from './macroPacing.js'
import { reconcileCommitments } from './monitoring.js'
import { memory, metrics, risks, VERSION, type Frame } from './policy.js'

export async function frames(matchId: string, current?: WorldState): Promise<Frame[]> {
  return queryAll<Frame>(
    `
    SELECT p.id, p.match_id AS "matchId", o.world_json AS world, p.summary, p.model_preset AS model,
      p.user_instruction AS instruction, p.action_mode AS "actionMode",
      p.learning_json->'monitoredDomains' AS "monitoredDomains", p.learning_json->'commitments' AS "commitments",
      p.learning_json->'planUpdates' AS "planUpdates",
      p.learning_json->>'protocolKey' AS "protocolKey", p.learning_json->>'protocolModel' AS "protocolModel", p.steps_json AS steps, p.learning_json->'memory' AS previous,
      coalesce(p.learning_json->>'version','legacy') AS version,
      coalesce(p.learning_json->'applied','[]') AS applied,
      coalesce(p.learning_json->'appliedLessons','[]') AS "appliedLessons",
      (p.learning_json->>'duration')::int AS duration,
      coalesce(p.parse_failed, false) AS "parseFailed",
      coalesce(a.submitted,'[]') AS submitted, coalesce(a.failures,'[]') AS failures,
      coalesce(a.overridden_count, 0)::int AS "overriddenCount",
      coalesce(a.blocked_count, 0)::int AS "blockedCount"
    FROM decision_plans p JOIN observations o ON o.id=p.observation_id AND o.match_id=p.match_id
      AND o.session=p.session AND o.turn_number=p.turn_number AND o.quality='trusted'
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('action_code',action_code,'parameters',parameters_json,
        'status',status,'result',verification_summary) ORDER BY step_index) FILTER(WHERE submit_status='submitted') AS submitted,
        jsonb_agg(verification_summary) FILTER(WHERE status IN ('blocked','unresolved','failed','overridden_by_player')) AS failures,
        COUNT(*) FILTER(WHERE status = 'overridden_by_player') AS overridden_count,
        COUNT(*) FILTER(WHERE status IN ('blocked','failed')) AS blocked_count
      FROM action_executions WHERE plan_id=p.id AND match_id=p.match_id AND expected_session=p.session
    ) a ON true
    WHERE p.match_id=$1 AND ($2::text IS NULL OR (p.session=$2 AND p.turn_number BETWEEN $3::int-20 AND $3::int
      AND o.player=$4 AND o.host=$5 AND o.ruleset=$6))
    ORDER BY p.created_at,p.revision`,
    [
      matchId,
      current?.session ?? null,
      current?.turn ?? 0,
      current?.player ?? 0,
      current?.host ?? null,
      current?.ruleset ?? null,
    ],
  )
}

/** Include the latest trusted unplanned turn, for example after an evaluation pause or game end. */
export async function evaluationFrames(matchId: string): Promise<Frame[]> {
  const history = await frames(matchId)
  const last = history.at(-1)
  if (!last) return history
  const observation = await queryOne<{ world_json: WorldState }>(
    `SELECT world_json FROM observations WHERE match_id=$1 AND quality='trusted' AND session=$2
      AND turn_number=$3 AND player=$4 AND host=$5 AND ruleset=$6 ORDER BY observed_at ASC,id LIMIT 1`,
    [matchId,last.world.session,last.world.turn+1,last.world.player,last.world.host,last.world.ruleset])
  return observation ? [...history, { ...last, id:'', world:observation.world_json, steps:[],submitted:[],failures:[],
    parseFailed:false,overriddenCount:0,blockedCount:0,applied:[],appliedLessons:[] }] : history
}

function sameBranch(a: WorldState, b: WorldState) {
  return a.session === b.session && a.player === b.player && a.host === b.host && a.ruleset === b.ruleset
}

// Multiple plans per turn are kept as individual evidence sources. Only the last
// state and the union of submitted steps form the next turn's compact memory.
export function turns(rows: Frame[]) {
  const out: Frame[] = []
  for (const row of rows) {
    const prev = out.at(-1)
    if (prev && sameBranch(prev.world, row.world) && prev.world.turn === row.world.turn) {
      out[out.length - 1] = {
        ...row,
        submitted: [...prev.submitted, ...row.submitted],
        failures: [...prev.failures, ...row.failures],
      }
    } else out.push(row)
  }
  return out
}

export function review(rows: Frame[]) {
  const timeline = turns(rows)
  let index = -1
  return rows.map((r, i) => {
    const w = r.world,
      prev = rows[i - 1]?.world
    if (!prev || !sameBranch(prev, w) || prev.turn !== w.turn) index++
    const past = timeline.slice(Math.max(0, index - 20), index)
    const m = memory(w, past, '')
    const future: Frame[] = []
    for (const f of timeline.slice(index + 1, index + 21)) {
      if (!sameBranch(w, f.world) || f.world.turn !== w.turn + future.length + 1) break
      future.push(f)
    }
    const findings = risks(w, r.submitted, m).map((flag) => {
      const n = future[0]?.world
      const unit = flag.unit
      const missing = unit !== undefined && n && !n.units[unit]
      const stalled = flag.rule === 'idle'
      const outcome = stalled
        ? 'repeated'
        : !n
          ? 'unknown'
          : missing
            ? 'missing'
            : unit !== undefined
              ? 'present'
              : 'observed'
      const detail = stalled
        ? '同一建造者连续至少三回合提交待命'
        : !n
          ? '暂无连续的下一回合记录'
          : missing
            ? '下回合该单位 ID 消失，原因待核实'
            : unit !== undefined
              ? '下回合该单位仍在'
              : '下回合守军 ' + metrics(n).military + '，城市 ' + metrics(n).cities
      return { ...flag, outcome, detail }
    })
    return {
      id: r.id,
      turn: w.turn,
      session: w.session,
      version: r.version,
      model: r.model,
      summary: r.summary,
      applied: r.applied,
      metrics: metrics(w),
      duration: r.duration,
      failures: r.failures,
      submitted: r.submitted.map((s) => ({
        ...s,
        reason: r.steps.find(
          (step) =>
            step.action_code === s.action_code &&
            step.parameters.unit_id === s.parameters.unit_id &&
            step.parameters.city_id === s.parameters.city_id &&
            step.parameters.item === s.parameters.item,
        )?.reason,
      })),
      goal: r.previous?.goal,
      reviewBy: r.previous?.reviewBy,
      findings,
      windows: [1, 3, 5, 20].map((offset) => ({
        offset,
        after: future[offset - 1] ? metrics(future[offset - 1].world) : null,
      })),
    }
  })
}

// Scoring uses CPU/database only. Coalesce observations while one job runs per
// match, and rebuild missing windows from the persisted plans after a restart.
const pendingScores = new Map<string, Frame>()
const scoringMatches = new Set<string>()
const lastScored = new Map<string, { session: string; turn: number }>()

function scheduleTurnScoring(matchId: string, frame: Frame): void {
  pendingScores.set(matchId, frame)
  if (scoringMatches.has(matchId)) return
  scoringMatches.add(matchId)
  void (async () => {
    try {
      while (pendingScores.has(matchId)) {
        const current = pendingScores.get(matchId)!
        pendingScores.delete(matchId)
        const rows = await evaluationFrames(matchId)
        const tail = rows.at(-1)?.world
        if (!tail || (sameBranch(tail, current.world) && tail.turn <= current.world.turn)) rows.push(current)
        const latest = rows.at(-1)?.world || current.world
        const previous = lastScored.get(matchId)
        const from = previous?.session === latest.session ? Math.max(0, previous.turn - 15) : undefined
        await persistTurnEvaluations(matchId, rows, from)
        await settleLessonApplications(matchId, latest.ruleset)
        lastScored.set(matchId, { session: latest.session, turn: latest.turn })
      }
    } catch (err) {
      // The next observation automatically rebuilds the missed windows from the DB.
      console.error('[turn-scores]', err)
      lastScored.delete(matchId)
    } finally {
      scoringMatches.delete(matchId)
      const next = pendingScores.get(matchId)
      if (next) scheduleTurnScoring(matchId, next)
    }
  })()
}

export async function learn(
  match: string,
  w: WorldState,
  victory: string,
  enabled: boolean,
  preloadedRows?: Frame[],
) {
  const rows = preloadedRows ?? (await frames(match, w))
  // The new observation settles previous turns' multi-dimensional scores and dynamic lesson outcomes.
  const now: Frame = {
    id: '',
    matchId: match,
    world: w,
    submitted: [],
    steps: [],
    failures: [],
    summary: '',
    model: '',
    instruction: '',
    version: VERSION,
    duration: null,
    applied: [],
  }
  const protocol = await frozenProtocol(match)
  if (w.quality === 'trusted') {
    if (protocol) {
      await persistTurnEvaluations(match, [...rows, now])
      await settleLessonApplications(match, w.ruleset)
    } else {
      scheduleTurnScoring(match, now)
    }
  }
  const m = memory(w, turns(rows), victory)
  const frozenLessons = protocol ? selectMatchingLessonsFromList(protocol.lessons_json,w,m,victory,Math.max(0,CONFIG.turnLessonLimit-1)) : null
  if (frozenLessons && protocol?.arm==='candidate' &&
      matchLessonCondition(protocol.candidate_json.condition,w,m,victory).matched) {
    frozenLessons.push({...protocol.candidate_json,status:'trial'})
  }
  const selectedLessons: LearnedLesson[] = frozenLessons
    ? frozenLessons
    : enabled
    ? await selectLessonsForTurn(w.ruleset, w, m, victory, CONFIG.turnLessonLimit)
    : []

  const commitmentState = reconcileCommitments(w, rows)

  return {
    memory: m,
    commitments: commitmentState,
    sites: w.matchMeta?.leader_type === 'LEADER_QIN' ? confirmedSites(rows) : undefined,
    selectedLessons,
    lessons: selectedLessons.map((l) => ({
      rule: l.id,
      title: l.title,
      category: l.category,
      status: l.status,
      confidence: l.confidence,
      advice: l.advice,
      exit: l.antiPattern,
      samples: l.stats.settled,
    })),
  }
}

export interface Strategy {
  id: string
  title: string
  category: string
  trigger_condition: string
  steps: string[]
  abandon_condition: string
  priority: number
  confidence: number
}

export function selectStrategies(all: Strategy[], w: WorldState, m: ReturnType<typeof memory>) {
  const available = Object.values(w.availableProduction).flat()
  const units = Object.values(w.units)
  const macro = analyzeMacroState(macroInputFromWorld(w), {
    victoryGoal: m.victory,
    pantheonChosenInHistory: m.pantheonChosen,
  })
  const sf = macro.speedFactor
  const placementItems = new Set(macro.districtOpportunities.map((d) => d.item))
  const matches: Record<string, boolean> = {
    'strat-settler-escort':
      units.some((u) => u.type === 'UNIT_SETTLER') || available.includes('UNIT_SETTLER'),
    'strat-barbarian-camp-clear': w.visibleHostiles.some((h) => h.owner === 63),
    'strat-early-delegation':
      (w.economy?.gold ?? 0) >= 25 &&
      !!w.diplomacyDetails?.some((d) => d.available_actions.includes('DIPLOMATIC_DELEGATION')),
    'strat-sell-dup-luxury':
      Object.values(w.extraLuxuries ?? {}).some((n) => n >= 2) && w.metCivs.some((c) => !c.at_war),
    'strat-iron-upgrade-first':
      w.turn >= 15 &&
      w.turn <= 70 &&
      units.some((u) => u.type === 'UNIT_WARRIOR') &&
      (w.economy?.iron ?? 0) >= 20 &&
      (w.economy?.gold ?? 0) >= 110,
    'strat-fixture-1': (w.economy?.gold ?? 0) >= 240 && (w.economy?.iron ?? 0) < 20,
    'strat-fixture-2': available.includes('BUILDING_WALLS'),
    'strat-eureka-60-switch': !!w.research,
    'strat-early-pantheon-god-king':
      w.turn >= scaledTurn(8, sf) &&
      w.turn <= scaledTurn(50, sf) &&
      (macro.pantheon.needsFaithAttention || macro.pantheon.canSlotGodKing),
    'strat-early-campus-lock':
      macro.citiesCount > 0 &&
      (placementItems.has('DISTRICT_CAMPUS') ||
        placementItems.has('DISTRICT_SEOWON') ||
        placementItems.has('DISTRICT_OBSERVATORY') ||
        (w.turn >= scaledTurn(30, sf) && macro.districts.campus === 0)),
    'strat-commercial-harbor-trade':
      macro.citiesCount > 0 &&
      (macro.trade.needsTrader ||
        placementItems.has('DISTRICT_COMMERCIAL_HUB') ||
        placementItems.has('DISTRICT_HARBOR') ||
        placementItems.has('DISTRICT_SUGUBA') ||
        placementItems.has('DISTRICT_ROYAL_NAVY_DOCKYARD') ||
        placementItems.has('DISTRICT_COTHON') ||
        (w.turn >= scaledTurn(40, sf) && macro.districts.commercial === 0)),
    'strat-holy-site-religion-timing':
      macro.citiesCount > 0 &&
      w.turn <= scaledTurn(65, sf) &&
      macro.districts.holySite === 0 &&
      (m.victory.includes('宗教') ||
        m.victory.includes('文化') ||
        placementItems.has('DISTRICT_HOLY_SITE') ||
        placementItems.has('DISTRICT_LAVRA') ||
        (w.naturalWonders?.length ?? 0) > 0),
    'strat-expansion-and-gov-plaza':
      macro.citiesCount > 0 &&
      w.turn >= scaledTurn(15, sf) &&
      w.turn <= scaledTurn(90, sf) &&
      (macro.citiesCount < 5 || placementItems.has('DISTRICT_GOVERNMENT')),
    'strat-classical-gov-and-governors':
      macro.government.canUpgrade ||
      (w.governors?.points_available ?? 0) > 0 ||
      Boolean(w.governors?.appointed?.some((g) => g.city_id < 0)),
  }
  const score = (s: Strategy) =>
    s.priority + s.confidence * 10 + (s.category === 'defense' && m.recentlyThreatened ? 50 : 0)
  return all
    .filter((s) => matches[s.id] !== false)
    .sort((a, b) => score(b) - score(a))
}
