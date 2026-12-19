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
import { persistTurnEvaluations } from '../learning/evaluator.js'
import { buildExperimentComparison, updateMatchExperimentGroup } from '../learning/experiments.js'
import {
  deleteLessonById,
  enrichLessonsWithProvenance,
  listAllLessons,
  listAvailableLessonRulesets,
  listLessons,
  overrideLessonStatus,
  updateLessonContent,
} from '../learning/lessonsStore.js'
import { settleLessonApplications } from '../learning/lifecycle.js'
import { VERSION } from '../learning/policy.js'
import { listGlobalReflectionLogs, listReflectionLogs } from '../learning/reflector.js'
import { frames, review } from '../learning/review.js'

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
  action: 'status' | 'edit' | 'delete' | 'gate',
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
  // 1. Global lesson library & global evolution audit (independent of any single match)
  if (req.method === 'GET' && url.pathname === '/api/learning/global') {
    const requestedRuleset = (url.searchParams.get('ruleset') || 'ALL').trim() || 'ALL'
    const [rawLessons, rulesets, gateRuns, reflections] = await Promise.all([
      listAllLessons(requestedRuleset),
      listAvailableLessonRulesets(),
      listAutoGateRuns(requestedRuleset, 200),
      listGlobalReflectionLogs(requestedRuleset, 200),
    ])
    const dynamicLessons = await enrichLessonsWithProvenance(rawLessons)
    sendJson(res, 200, {
      version: VERSION,
      ruleset: requestedRuleset,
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
    sendJson(res, 200, {
      version: VERSION,
      experiment,
      worker: buildWorkerPayload(),
    })
    return true
  }

  // 3. Global lesson mutations (do not require a matchId)
  const globalLessonRoute = url.pathname.match(/^\/api\/learning\/lessons\/(status|edit|delete|gate)$/)
  if (globalLessonRoute && req.method === 'POST') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    return handleLessonAction(globalLessonRoute[1] as 'status' | 'edit' | 'delete' | 'gate', body, res)
  }

  // 4. Match-scoped review & legacy compatible endpoints
  const route = url.pathname.match(
    /^\/api\/learning\/([^/]+)(?:\/(limit|auto-cycle|lesson-status|lesson-edit|lesson-delete|gate|experiment-group))?$/,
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
    const rows = await frames(id)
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
    const turnRecords = review(rows).map((r) => ({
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
