import { winPredictionReadiness } from "../learning/winPrediction.js"
import { monitoringReport } from "../learning/monitoring.js"
import { configureExperiment, compareFrozenExperiments } from "../learning/experimentProtocol.js"
import { listStrategicPlanHistory, summarizeStrategicMilestonesFromRecords } from "../agent/strategicPlanner.js"
import { getLlmTruncationSummary } from "../agent/llmAudit.js"
import type http from 'node:http'
import { CONFIG } from '../config.js'
import { pool, queryAll, queryOne } from '../db.js'
import { readJsonBody, sendError, sendJson } from '../httpUtils.js'
import {
  getAutonomousWorkerStatus,
  listAutoGateRuns,
  runAutoGateForLesson,
  runAutonomousLearningCycle,
} from '../learning/autoGate.js'
import { aggregateTurnEvaluations, persistTurnEvaluations, EVALUATOR_VERSION } from '../learning/evaluator.js'
import { buildExperimentComparison, updateMatchExperimentGroup } from '../learning/experiments.js'
import {
  deleteLessonById,
  enrichLessonsWithProvenance,
  getLessonById,
  getLessonLineage,
  listAllLessons,
  listAvailableLessonRulesets,
  listLessons,
  overrideLessonStatus,
  rollbackLessonToVersion,
  updateLessonContent,
} from '../learning/lessonsStore.js'
import { settleLessonApplications, lessonEvidenceSummary } from '../learning/lifecycle.js'
import { VERSION } from '../learning/policy.js'
import { evolveCandidateStrategies, listGlobalReflectionLogs, listReflectionLogs } from '../learning/reflector.js'
import { evaluationFrames, review } from '../learning/review.js'

let running = false

function buildWorkerPayload() {
  return {
    ...getAutonomousWorkerStatus(),
    coachProvider: CONFIG.coachBaseUrl
      ? `外部教练 (${CONFIG.coachModel})`
      : `主模型 (${CONFIG.modelPreset})`,
  }
}

async function handleLessonAction(
  action: 'status' | 'edit' | 'delete' | 'gate' | 'rollback' | 'evolve',
  body: Record<string, unknown>,
  res: http.ServerResponse,
): Promise<boolean> {
  if (action === 'gate') {
    const lessonId = String(body.lessonId || '')
    if (!lessonId) {
      sendError(res, 400, '缺少 lessonId')
      return true
    }
    if (running) {
      sendError(res, 409, '离线门禁正在执行，请稍后再试')
      return true
    }
    running = true
    try {
      const outcome = await runAutoGateForLesson(lessonId)
      if (!outcome) {
        sendError(res, 404, '未找到可验证的经验或该经验已被人工锁定')
        return true
      }
      sendJson(res, 200, outcome)
    } finally {
      running = false
    }
    return true
  }

  if (action === 'status') {
    const lessonId = String(body.lessonId || '')
    const status = String(body.status || '')
    const allowed = ['locked_active', 'locked_disabled', 'active', 'trial', 'candidate', 'retired'] as const
    if (!lessonId || !allowed.includes(status as (typeof allowed)[number])) {
      sendError(res, 400, '无效的经验状态参数')
      return true
    }
    const updated = await overrideLessonStatus(lessonId, status as (typeof allowed)[number])
    if (!updated) {
      sendError(res, 404, '未找到对应经验')
      return true
    }
    sendJson(res, 200, { ok: true, lesson: updated })
    return true
  }

  if (action === 'edit') {
    const lessonId = String(body.lessonId || '')
    if (!lessonId) {
      sendError(res, 400, '缺少 lessonId')
      return true
    }
    const updated = await updateLessonContent(lessonId, {
      title: typeof body.title === 'string' ? body.title : undefined,
      advice: typeof body.advice === 'string' ? body.advice : undefined,
      antiPattern: typeof body.antiPattern === 'string' ? body.antiPattern : undefined,
      expectedOutcome: typeof body.expectedOutcome === 'string' ? body.expectedOutcome : undefined,
      failureCondition: typeof body.failureCondition === 'string' ? body.failureCondition : undefined,
      condition:
        body.condition && typeof body.condition === 'object'
          ? (body.condition as Record<string, unknown>)
          : undefined,
    })
    if (!updated) {
      sendError(res, 404, '未找到对应经验')
      return true
    }
    sendJson(res, 200, { ok: true, lesson: updated })
    return true
  }

  if (action === 'rollback') {
    const lessonId = String(body.lessonId || '')
    const targetId = String(body.targetId || '')
    if (!lessonId || !targetId) {
      sendError(res, 400, '缺少 lessonId 或 targetId')
      return true
    }
    const result = await rollbackLessonToVersion(lessonId, targetId)
    if (!result) {
      sendError(res, 400, '无法回滚：版本不存在、不在同一演化链中，或属于内置护栏')
      return true
    }
    sendJson(res, 200, { ok: true, summary: `已回滚至「${result.restored.title}」，旧版本已停用归档`, ...result })
    return true
  }

  if (action === 'evolve') {
    const lessonId = String(body.lessonId || '')
    if (!lessonId) {
      sendError(res, 400, '缺少 lessonId')
      return true
    }
    if (running) {
      sendError(res, 409, '离线学习任务正在执行，请稍后再试')
      return true
    }
    const parent = await getLessonById(lessonId)
    if (!parent) {
      sendError(res, 404, '未找到对应经验')
      return true
    }
    running = true
    try {
      const frozen = await compareFrozenExperiments()
      const evolved = await evolveCandidateStrategies({
        parentLesson: parent,
        paretoPeers: frozen.paretoSummary,
      })
      sendJson(res, 200, {
        ok: true,
        summary: `GEPA 已生成 ${evolved.createdCandidates.length} 条候选变体（待门禁验证）`,
        ...evolved,
      })
    } finally {
      running = false
    }
    return true
  }

  if (action === 'delete') {
    const lessonId = String(body.lessonId || '')
    if (!lessonId) {
      sendError(res, 400, '缺少 lessonId')
      return true
    }
    const ok = await deleteLessonById(lessonId)
    if (!ok) {
      sendError(res, 400, '未找到对应经验或内置护栏不可删除')
      return true
    }
    sendJson(res, 200, { ok: true })
    return true
  }

  return false
}

export async function handleLearningRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (req.method === 'GET' && url.pathname === '/api/learning/truncations') {
    const limit = Number(url.searchParams.get('limit') || 30)
    const truncations = await getLlmTruncationSummary(Number.isFinite(limit) ? limit : 30)
    sendJson(res, 200, truncations)
    return true
  }

  // 1. Global lesson library & global evolution audit (independent of any single match)
  if (req.method === 'GET' && url.pathname === '/api/learning/global') {
    const requestedRuleset = (url.searchParams.get('ruleset') || 'ALL').trim() || 'ALL'
    const [rawLessons, rulesets, gateRuns, reflections, truncations] = await Promise.all([
      listAllLessons(requestedRuleset),
      listAvailableLessonRulesets(),
      listAutoGateRuns(requestedRuleset, 200),
      listGlobalReflectionLogs(requestedRuleset, 200),
      getLlmTruncationSummary(25),
    ])
    const [dynamicLessons, evidence] = await Promise.all([enrichLessonsWithProvenance(rawLessons),lessonEvidenceSummary()])
    sendJson(res, 200, {
      evidence, evaluatorVersion: EVALUATOR_VERSION,
      version: VERSION,
      ruleset: requestedRuleset,
      truncations,
      rulesets,
      dynamicLessons,
      gateRuns,
      reflections,
      worker: buildWorkerPayload(),
    })
    return true
  }

  // 2. Multi-run experiment group comparison (independent of single match selection)
  if (req.method === 'GET' && url.pathname === '/api/learning/experiments') {
    const requestedGroup = url.searchParams.get('group') || undefined
    const experiment = await buildExperimentComparison(undefined, requestedGroup)
    const [controlled, predictionReadiness, testable] = await Promise.all([
      compareFrozenExperiments(experiment.group || undefined),
      winPredictionReadiness(),
      queryAll<{ id:string; title:string; ruleset:string }>(`SELECT id,title,ruleset FROM learned_lessons
        WHERE origin<>'builtin' AND status IN ('candidate','trial','active','locked_active') ORDER BY title,id`),
    ])
    sendJson(res, 200, {
      controlled, testable, predictionReadiness,evaluatorVersion:EVALUATOR_VERSION,
      version: VERSION,
      experiment,
      worker: buildWorkerPayload(),
    })
    return true
  }

  // 3. Global lesson lineage & mutations (do not require a matchId)
  if (req.method === 'GET' && url.pathname === '/api/learning/lessons/lineage') {
    const lessonId = (url.searchParams.get('id') || '').trim()
    if (!lessonId) {
      sendError(res, 400, '缺少 id 参数')
      return true
    }
    const lineage = await getLessonLineage(lessonId)
    if (!lineage) {
      sendError(res, 404, '未找到对应经验')
      return true
    }
    sendJson(res, 200, { lineage })
    return true
  }

  const globalLessonRoute = url.pathname.match(/^\/api\/learning\/lessons\/(status|edit|delete|gate|rollback|evolve)$/)
  if (globalLessonRoute && req.method === 'POST') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    return handleLessonAction(globalLessonRoute[1] as 'status' | 'edit' | 'delete' | 'gate' | 'rollback' | 'evolve', body, res)
  }

  // 4. Match-scoped review & legacy compatible endpoints
  const route = url.pathname.match(
    /^\/api\/learning\/([^/]+)(?:\/(limit|auto-cycle|lesson-status|lesson-edit|lesson-delete|gate|experiment-group|experiment-protocol))?$/,
  )
  if (!route) return false
  const id = decodeURIComponent(route[1])
  const match = await queryOne<{
    id: string
    title: string
    leader: string
    civilization: string
    ruleset: string
    current_turn: number
    status: string
    experiment_group: string
    run_index: number
    auto_stop_turn: number | null
  }>(
    `SELECT m.id, m.title, m.leader, m.civilization, m.ruleset, m.current_turn, m.status,
            m.experiment_group, m.run_index, c.auto_stop_turn
     FROM matches m
     LEFT JOIN match_configs c ON c.match_id=m.id
     WHERE m.id=$1`,
    [id],
  )
  if (!match) {
    sendError(res, 404, '未知对局')
    return true
  }
  const { ruleset } = match

  if (req.method === 'GET' && !route[2]) {
    const rows = await evaluationFrames(id)
    const evaluations = await persistTurnEvaluations(id, rows)
    await settleLessonApplications(id, ruleset)

    const requestedGroup = url.searchParams.get('group') || undefined
    const [rawLessons, gateRuns, reflections, experiment, matchApps] = await Promise.all([
      listLessons(ruleset),
      listAutoGateRuns(ruleset, 25),
      listReflectionLogs(id, 25),
      buildExperimentComparison(id, requestedGroup),
      queryAll<{ lesson_id: string; cnt: number }>(
        `SELECT lesson_id, COUNT(*)::int AS cnt FROM lesson_applications WHERE match_id = $1 GROUP BY lesson_id`,
        [id],
      ),
    ])
    const dynamicLessons = await enrichLessonsWithProvenance(rawLessons)
    const lessonById = new Map(dynamicLessons.map((l) => [l.id, l]))
    const appliedSummary = {
      totalApplications: matchApps.reduce((s, a) => s + a.cnt, 0),
      uniqueLessons: matchApps.length,
      lessons: matchApps
        .map((a) => {
          const l = lessonById.get(a.lesson_id)
          return {
            id: a.lesson_id,
            title: l?.title || a.lesson_id,
            status: l?.status || 'active',
            stage: l?.stage || 'active_global',
            origin: l?.origin || 'auto_reflect',
            count: a.cnt,
          }
        })
        .sort((a, b) => b.count - a.count),
    }

    const evalByPlan = new Map(evaluations.map((e) => [e.planId, e]))
    const turnRecords = review(rows.filter(r => r.id)).map((r) => ({
      id: r.id,
      turn: r.turn,
      session: r.session,
      version: r.version,
      model: r.model,
      summary: r.summary,
      goal: r.goal,
      reviewBy: r.reviewBy,
      applied: r.applied,
      duration: r.duration,
      metrics: r.metrics,
      submitted: r.submitted,
      windows: r.windows,
      evaluation: evalByPlan.get(r.id) ?? null,
    }))

    sendJson(res, 200, {
      version: VERSION,
      match: {
        id: match.id,
        title: match.title,
        leader: match.leader,
        civilization: match.civilization,
        ruleset: match.ruleset,
        currentTurn: match.current_turn,
        status: match.status,
        experimentGroup: match.experiment_group || '',
        runIndex: match.run_index || 1,
      },
      limit: match.auto_stop_turn,
      turns: turnRecords,
      rollups: aggregateTurnEvaluations(evaluations),
      monitoring: monitoringReport(rows),
      strategicMilestones: summarizeStrategicMilestonesFromRecords(await listStrategicPlanHistory(id)),
      evaluatorVersion: EVALUATOR_VERSION,
      appliedSummary,
      dynamicLessons,
      gateRuns,
      reflections,
      experiment,
      worker: buildWorkerPayload(),
    })
    return true
  }

  if (req.method !== 'POST') return false
  const body = await readJsonBody<Record<string, unknown>>(req)

  if (route[2] === 'experiment-protocol') {
    try {
      const protocol = await configureExperiment(id,{
        arm:body.arm as 'control'|'candidate',candidateId:String(body.candidateId || ''),
        checkpoint:Number(body.checkpoint),templateMatchId:typeof body.templateMatchId==='string' ? body.templateMatchId : undefined,
      })
      sendJson(res,200,{ok:true,protocol})
    } catch(err) {
      sendError(res,400,err instanceof Error ? err.message : '冻结实验失败')
    }
    return true
  }

  if (route[2] === 'experiment-group') {
    if (typeof body.group !== 'string' || body.group.trim().length > 120) {
      sendError(res, 400, '请提供有效的实验组名称，最多 120 个字符')
      return true
    }
    const updated = await updateMatchExperimentGroup(id, body.group)
    if (!updated) {
      sendError(res, 404, '未找到对局')
      return true
    }
    sendJson(res, 200, { ok: true, ...updated })
    return true
  }

  if (route[2] === 'auto-cycle') {
    if (running) {
      sendError(res, 409, '离线学习任务正在执行，请稍后再试')
      return true
    }
    running = true
    try {
      const result = await runAutonomousLearningCycle(id, {
        skipIdleWait: true,
        maxReflections: typeof body.maxReflections === 'number' ? Math.min(3, Math.max(0, body.maxReflections)) : 1,
        maxGates: typeof body.maxGates === 'number' ? Math.min(3, Math.max(0, body.maxGates)) : 1,
      })
      sendJson(res, 200, result)
    } finally {
      running = false
    }
    return true
  }

  if (route[2] === 'gate') return handleLessonAction('gate', body, res)
  if (route[2] === 'lesson-status') return handleLessonAction('status', body, res)
  if (route[2] === 'lesson-edit') return handleLessonAction('edit', body, res)
  if (route[2] === 'lesson-delete') return handleLessonAction('delete', body, res)

  if (route[2] === 'limit') {
    if (await queryOne('SELECT match_id FROM experiment_protocols WHERE match_id=$1',[id])) {
      sendError(res,409,'受控实验已固定检查点')
      return true
    }
    const stop = body.stop
    if (
      stop !== null &&
      (typeof stop !== 'number' ||
        !Number.isSafeInteger(stop) ||
        stop <= match.current_turn ||
        stop > match.current_turn + 100)
    ) {
      sendError(res, 400, '请设置未来 1 至 100 回合内的暂停点')
      return true
    }
    const result = await pool.query('UPDATE match_configs SET auto_stop_turn=$2 WHERE match_id=$1', [
      id,
      stop,
    ])
    if (!result.rowCount) {
      sendError(res, 404, '对局尚未配置')
      return true
    }
    sendJson(res, 200, { ok: true })
    return true
  }

  sendError(res, 400, '无效的复盘操作')
  return true
}
