import { createHash } from 'node:crypto'
import { ADAPTIVE_POLICY_VERSION } from '../agent/planningEffort.js'
import { CONFIG } from '../config.js'
import { pool, queryAll, queryOne } from '../db.js'
import { EVALUATOR_VERSION, aggregateTurnEvaluations, evaluateTimeline } from './evaluator.js'
import { appendLessonCounterExample, getLessonById, lessonFingerprint, listLessons, type LearnedLesson } from './lessonsStore.js'
import { evaluationFrames, type Strategy } from './review.js'
import { metrics } from './policy.js'

export interface FrozenProtocol {
  match_id: string
  pairing_key: string
  arm: 'control' | 'candidate'
  candidate_id: string
  candidate_json: LearnedLesson
  config_json: Record<string, unknown>
  strategies_json: Strategy[]
  lessons_json: LearnedLesson[]
  model: string
  knowledge_fingerprint:string
  evaluator_version: string
  checkpoint: number
}

export function modelIdentity() {
  return createHash('sha256').update(JSON.stringify([
    CONFIG.modelPreset, CONFIG.modelName, CONFIG.modelBaseUrl, CONFIG.modelSendExtendedParams,
    CONFIG.turnStrategyLimit, CONFIG.turnLessonLimit, EVALUATOR_VERSION, ADAPTIVE_POLICY_VERSION,
  ])).digest('hex')
}

export async function knowledgeFingerprint() {
  const row=await queryOne<{fingerprint:string}>(
    `SELECT md5(COALESCE(string_agg(md5(to_jsonb(w)::text),'' ORDER BY id),'')) fingerprint FROM wiki_entries w`)
  return row?.fingerprint??''
}

export async function frozenProtocol(matchId: string) {
  return queryOne<FrozenProtocol>('SELECT * FROM experiment_protocols WHERE match_id=$1', [matchId])
}

export async function configureExperiment(matchId: string, input: {
  arm: 'control' | 'candidate'; candidateId: string; checkpoint: number; templateMatchId?: string
}) {
  if (!['control', 'candidate'].includes(input.arm) || !Number.isSafeInteger(input.checkpoint) || input.checkpoint < 16) {
    throw new Error('请选择有效实验组别和不少于 T16 的检查点')
  }
  const lesson = await getLessonById(input.candidateId)
  if (!lesson || lesson.origin === 'builtin' || lesson.status === 'locked_disabled' || lesson.status === 'retired') {
    throw new Error('请选择可测试的非内置经验')
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [match] } = await client.query<{
      save_identity: string; current_turn: number; ruleset: string; external_match_id: string; planned: boolean
      configuration: Record<string, unknown>
    }>(`SELECT m.save_identity,m.current_turn,m.ruleset,m.external_match_id,to_jsonb(c)-'match_id'-'updated_at'-'auto_stop_turn' AS configuration,
        EXISTS(SELECT 1 FROM decision_plans p WHERE p.match_id=m.id) AS planned
        FROM matches m JOIN match_configs c ON c.match_id=m.id WHERE m.id=$1 FOR UPDATE OF m,c`, [matchId])
    if (!match || !match.save_identity || match.current_turn > 2 || match.planned) {
      throw new Error('冻结实验需要带存档标识且尚未规划的 T1/T2 对局')
    }
    if (match.configuration.action_mode !== 'auto' || match.configuration.load_all_strategies !== true) {
      throw new Error('受控实机对照需要自动模式并启用策略')
    }
    if (lesson.ruleset !== 'ALL' && lesson.ruleset !== match.ruleset) throw new Error('经验规则集与对局不同')
    const pairingKey = createHash('sha256').update(JSON.stringify([
      match.save_identity, lessonFingerprint(lesson), input.checkpoint,
    ])).digest('hex')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [pairingKey])
    const { rows: [peer] } = await client.query<FrozenProtocol>(
      'SELECT * FROM experiment_protocols WHERE pairing_key=$1 ORDER BY created_at LIMIT 1', [pairingKey])
    const { rows: [template] } = input.templateMatchId
      ? await client.query<FrozenProtocol>('SELECT * FROM experiment_protocols WHERE match_id=$1', [input.templateMatchId])
      : { rows: [] }
    const frozen = peer || template
    if (input.templateMatchId && !template) throw new Error('找不到冻结模板')
    const identity = modelIdentity()
    const knowledge = await knowledgeFingerprint()
    if (frozen && (lessonFingerprint(frozen.candidate_json) !== lessonFingerprint(lesson) ||
        frozen.model !== identity || frozen.knowledge_fingerprint!==knowledge || frozen.evaluator_version !== EVALUATOR_VERSION || frozen.checkpoint !== input.checkpoint)) {
      throw new Error('冻结模板的经验、模型或检查点不同')
    }
    const strategies = frozen?.strategies_json ?? (await client.query<Strategy>(
      `SELECT id,title,category,trigger_condition,steps,abandon_condition,confidence,priority FROM strategies
       WHERE enabled AND ruleset=$1 AND NOT (id=ANY($2::text[])) ORDER BY priority DESC,id`,
      [match.ruleset, match.configuration.disabled_strategy_ids || []])).rows
    const baseline = frozen?.lessons_json ?? (await listLessons(match.ruleset))
      .filter(l => l.id !== lesson.id && ['active','locked_active'].includes(l.status))
    const config = frozen?.config_json ?? match.configuration
    const protocol = await client.query<FrozenProtocol>(
      `INSERT INTO experiment_protocols(match_id,pairing_key,arm,candidate_id,candidate_json,
        config_json,strategies_json,lessons_json,model,evaluator_version,checkpoint,knowledge_fingerprint)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12)
       RETURNING *`,
      [matchId,pairingKey,input.arm,lesson.id,JSON.stringify(frozen?.candidate_json ?? lesson),JSON.stringify(config),
        JSON.stringify(strategies),JSON.stringify(baseline),identity,EVALUATOR_VERSION,input.checkpoint,knowledge])
    await client.query(`UPDATE match_configs SET auto_stop_turn=$2,
      victory_goal=$3::jsonb->>'victory_goal',intent_style=$3::jsonb->>'intent_style',
      disabled_strategy_ids=$3::jsonb->'disabled_strategy_ids',style_tags=$3::jsonb->'style_tags',
      hard_constraints=$3::jsonb->'hard_constraints',thinking_scope=$3::jsonb->'thinking_scope',
      thinking_intensity=$3::jsonb->>'thinking_intensity',action_mode=$3::jsonb->>'action_mode',
      load_all_strategies=($3::jsonb->>'load_all_strategies')::boolean,
      enable_long_term_plan=COALESCE(($3::jsonb->>'enable_long_term_plan')::boolean, TRUE) WHERE match_id=$1`,
      [matchId,input.checkpoint,JSON.stringify(config)])
    await client.query('COMMIT')
    return protocol.rows[0]
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

type Metrics = ReturnType<typeof metrics>

export function primaryMetric(category: string, m: Metrics, scores: { tactical: number; execution: number }) {
  switch (category) {
    case 'tactical': return { name: '战术安全均分', value: scores.tactical }
    case 'execution': return { name: '执行均分', value: scores.execution }
    case 'economy': return { name: '净金币/回', value: m.income }
    case 'expansion': return { name: '城市数', value: m.cities }
    case 'production': return { name: '产能/回', value: m.production }
    case 'diplomacy': return { name: '城邦影响力', value: m.diplomaticInfluence }
    default: return { name: '未定义', value: null }
  }
}

async function summarizeRun(protocol: FrozenProtocol) {
  const rows = await evaluationFrames(protocol.match_id)
  // The paired starts must represent one session. Overrides and model/config drift invalidate the experiment.
  const end = rows.find(r => r.world.turn === protocol.checkpoint)
  if (!end) return { state: 'pending' as const, metric: null, incidents: null, coverage: 0, applied: 0, vector:null }
  const relevant = rows.filter(r => r.world.turn < protocol.checkpoint)
  const sessions = new Set([...relevant, end].map(r => r.world.session))
  const start = relevant[0]?.world.turn
  const uniqueTurns = new Set(relevant.map(r => r.world.turn))
  const invalid = sessions.size !== 1 || start == null || start > 2 || uniqueTurns.size !== protocol.checkpoint - start ||
    relevant.some(r => r.instruction.trim() || r.overriddenCount ||
      r.actionMode !== 'auto' || r.protocolKey !== protocol.pairing_key || r.protocolModel !== protocol.model)
  const rollups = aggregateTurnEvaluations(evaluateTimeline(rows)).filter(e => e.turn < protocol.checkpoint && e.horizonSettled >= 1)
  const mean = (key: 'tacticalScore' | 'executionScore') => rollups.reduce((n,e) => n+e[key],0)/Math.max(1,rollups.length)
  const incidents = rollups.filter(e => e.severeIncident).length
  const metric = primaryMetric(protocol.candidate_json.category, metrics(end.world), { tactical: mean('tacticalScore'), execution: mean('executionScore') })
  const usage = await queryOne<{ n: number }>(
    `SELECT count(DISTINCT p.turn_number)::int n FROM decision_plans p
     CROSS JOIN LATERAL jsonb_array_elements(p.steps_json) s
     JOIN action_executions x ON x.plan_id=p.id AND x.step_id=s->>'step_id' AND x.status='confirmed'
     WHERE p.match_id=$1 AND p.turn_number<$3 AND s->'lesson_ids' ? $2`,
    [protocol.match_id,protocol.candidate_id,protocol.checkpoint])
  const applied = usage?.n ?? 0
  const m=metrics(end.world)
  const vector={cities:m.cities,population:m.population,science:m.science,culture:m.culture,production:m.production,
    income:m.income,faith:m.faithPerTurn,military:m.militaryStrength??m.military,
    safety:-incidents,execution:mean('executionScore')}

  return { state: invalid || metric.value == null || rollups.length !== uniqueTurns.size ? 'invalid' as const : 'complete' as const,
    metric, incidents, coverage: rollups.length, applied,vector }
}

export async function compareFrozenExperiments(group?: string) {
  const protocols = await queryAll<FrozenProtocol & { save_identity: string; run_index: number }>(
    `SELECT p.*,m.save_identity,m.run_index FROM experiment_protocols p JOIN matches m ON m.id=p.match_id
     WHERE ($1::text IS NULL OR m.experiment_group=$1) ORDER BY p.created_at,m.id`, [group ?? null])
  const results = []
  for (const p of protocols) {
    const run = await summarizeRun(p)
    results.push({ matchId:p.match_id, runIndex:p.run_index, pair:p.pairing_key, save:p.save_identity,
      arm:p.arm, candidateId:p.candidate_id, fingerprint:lessonFingerprint(p.candidate_json),
      title:p.candidate_json.title, checkpoint:p.checkpoint, ...run })
  }
  const pairs = []
  for (const key of new Set(results.map(r => r.pair))) {
    const controls = results.filter(r => r.pair === key && r.arm === 'control')
    const candidates = results.filter(r => r.pair === key && r.arm === 'candidate')
    // Pair in registration order, retaining pending/invalid results instead of cherry-picking completed wins.
    for (let i=0; i<Math.max(controls.length,candidates.length); i++) {
      const a=controls[i], b=candidates[i]
      const delta = a?.state === 'complete' && b?.state === 'complete' && b.applied>0 && a.applied===0 &&
        a.metric?.value != null && b.metric?.value != null ? Math.round((b.metric.value-a.metric.value)*100)/100 : null
      const incidentDelta = delta == null || a.incidents == null || b.incidents == null ? null : b.incidents-a.incidents
      const differences = a?.vector&&b?.vector&&delta!=null ? Object.fromEntries(
        Object.keys(a.vector).map(key=>{
          const k=key as keyof typeof a.vector
          const av=a.vector![k],bv=b.vector![k]
          return [key,av==null||bv==null?null:Math.round((bv-av)*100)/100]
        })) : null
      const result = delta == null ? 'pending' : incidentDelta! > 0 || delta < 0 ? 'regressed' : delta > 0 ? 'improved' : 'neutral'
      pairs.push({ pair:key, candidateId:(b ?? a).candidateId, fingerprint:(b ?? a).fingerprint,
        save:(b ?? a).save, title:(b ?? a).title, checkpoint:(b ?? a).checkpoint,
        control:a ?? null, candidate:b ?? null, delta, incidentDelta, differences,result })
    }
  }
  const frontierKeys = new Set<string>()
  for (const key of new Set(pairs.map(p=>JSON.stringify([p.save,p.checkpoint])))) {
    const cohort=pairs.filter(p=>JSON.stringify([p.save,p.checkpoint])===key&&p.result==='improved')
    for (const p of paretoFrontier(cohort)) frontierKeys.add(p.pair)
  }
  const annotatedPairs = pairs.map(p=>({...p,pareto:frontierKeys.has(p.pair)}))
  const paretoSummary = annotatedPairs
    .filter(p=>p.pareto)
    .map(p=>({
      pair: p.pair,
      candidateId: p.candidateId,
      title: p.title,
      save: p.save,
      checkpoint: p.checkpoint,
      delta: p.delta,
      incidentDelta: p.incidentDelta,
      differences: p.differences,
    }))
  return { runs:results, pairs:annotatedPairs, paretoSummary }
}

/** A repeated trial on the same save contributes at most one vote; any regression counts against it. */
export function controlledLifecycle(evidence:Array<{save:string;result:string}>, status:string) {
  const regressions=new Set(evidence.filter(p=>p.result==='regressed').map(p=>p.save))
  const wins=new Set(evidence.filter(p=>p.result==='improved'&&!regressions.has(p.save)).map(p=>p.save))
  const locked=status==='locked_active'||status==='locked_disabled'
  const nextStatus=locked?status:regressions.size>=2?'retired':wins.size>=3&&regressions.size===0?'active':status
  return {wins:wins.size,regressions:regressions.size,nextStatus,
    confidence:(wins.size+1)/(wins.size+regressions.size+2)}
}

export function paretoFrontier<T extends {differences:Record<string,number|null>|null}>(items:T[]) {
  const complete=items.filter(item=>item.differences&&Object.values(item.differences).every(v=>v!=null))
  return complete.filter(a=>!complete.some(b=>b!==a&&Object.keys(a.differences!).every(k=>
    b.differences![k]!=null&&b.differences![k]!>=a.differences![k]!)&&Object.keys(a.differences!).some(k=>
    b.differences![k]!>a.differences![k]!)))
}

/** Require held-out saves, no observed regression and confirmed candidate actions before publication. */
export async function promoteControlledLessons() {
  const { pairs } = await compareFrozenExperiments()
  for (const id of new Set(pairs.map(p => p.candidateId))) {
    const lesson = await getLessonById(id)
    if (!lesson || !['trial','candidate','active'].includes(lesson.status)) continue
    const origins=await queryAll<{save_identity:string;experiment_group:string;spawn_fingerprint:string}>(
      `SELECT DISTINCT m.save_identity,m.experiment_group,m.spawn_fingerprint FROM matches m WHERE EXISTS(
         SELECT 1 FROM decision_plans p WHERE p.match_id=m.id AND p.id=ANY($2::text[]))
       OR EXISTS(SELECT 1 FROM reflection_logs r WHERE r.match_id=m.id AND r.lesson_ids ? $1)`,
      [id,lesson.sourcePlanIds])
    const training=new Set(origins.map(o=>o.save_identity))
    const legacyGroups=origins.filter(o=>!o.save_identity).map(o=>o.experiment_group).filter(Boolean)
    if(legacyGroups.length) {
      const related=await queryAll<{save_identity:string}>('SELECT DISTINCT save_identity FROM matches WHERE experiment_group=ANY($1::text[])',[legacyGroups])
      related.forEach(r=>training.add(r.save_identity))
    }
    const evidence = pairs.filter(p => p.candidateId===id && p.fingerprint===lessonFingerprint(lesson)&&
      p.save&&!training.has(p.save))
    if(!evidence.some(p=>p.result==='improved'||p.result==='regressed'))continue
    const change=controlledLifecycle(evidence,lesson.status)
    for (const reg of evidence.filter(p => p.result === 'regressed')) {
      const reason = `受控对照 T${reg.checkpoint} 退步：${reg.candidate?.metric?.name ?? '主指标'} Δ ${reg.delta ?? '—'}，事故 Δ ${reg.incidentDelta ?? '—'}`
      await appendLessonCounterExample(id, {
        matchId: reg.candidate?.matchId,
        turn: reg.checkpoint,
        source: 'controlled_experiment',
        reason,
      })
    }
    await pool.query(`UPDATE learned_lessons SET status=$2,confidence=$5,stats_json=stats_json || $3::jsonb,updated_at=NOW()
      WHERE id=$1 AND status=$4`,[id,change.nextStatus,JSON.stringify({controlledWins:change.wins,
      controlledRegressions:change.regressions}),lesson.status,change.confidence])
  }
}
