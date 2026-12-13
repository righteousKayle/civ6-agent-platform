import http from 'node:http'
import { pool, queryAll, queryOne } from '../db.js'
import { parseCsvOrArray, readJsonBody, sendError, sendJson } from '../httpUtils.js'

export async function handleStrategiesRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/strategies') {
    const category = (url.searchParams.get('category') || '').trim()
    const scope = (url.searchParams.get('scope') || '').trim()
    const q = (url.searchParams.get('q') || '').trim()
    const where: string[] = []
    const params: unknown[] = []

    if (category && category !== 'all') {
      params.push(category)
      where.push(`category = $${params.length}`)
    }
    if (scope && scope !== 'all') {
      params.push(scope)
      where.push(`scope = $${params.length}`)
    }
    if (q) {
      params.push(`%${q}%`)
      where.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length} OR trigger_condition ILIKE $${params.length})`)
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const items = await queryAll(
      `SELECT id, title, category, scope, ruleset, enabled, priority, trigger_condition, steps, abandon_condition, description, tags, confidence, source_kind, created_at, updated_at
       FROM strategies
       ${whereSql}
       ORDER BY priority DESC, updated_at DESC`,
      params
    )

    sendJson(res, 200, { items })
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/strategies') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    const title = String(body.title || '').trim()
    if (!title) {
      sendError(res, 400, '策略名称不能为空')
      return true
    }
    const id = String(body.id || '').trim() || `strat-${Date.now().toString(36)}`
    const category = String(body.category || 'defense').trim()
    const scope = String(body.scope || 'global').trim()
    const ruleset = String(body.ruleset || 'RULESET_EXPANSION_2').trim()
    const enabled = body.enabled !== false
    const priority = Math.max(1, Math.min(100, Number(body.priority ?? 60) || 60))
    const triggerCondition = String(body.trigger_condition || '').trim()
    const steps = parseCsvOrArray(body.steps)
    const abandonCondition = String(body.abandon_condition || '').trim()
    const description = String(body.description || '').trim()
    const tags = parseCsvOrArray(body.tags)
    const confidence = Math.max(0, Math.min(1, Number(body.confidence ?? 0.75) || 0.75))
    const sourceKind = String(body.source_kind || 'manual').trim()

    const inserted = await queryOne(
      `INSERT INTO strategies (
         id, title, category, scope, ruleset, enabled, priority,
         trigger_condition, steps, abandon_condition, description, tags, confidence, source_kind
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13,$14)
       RETURNING *`,
      [
        id,
        title,
        category,
        scope,
        ruleset,
        enabled,
        priority,
        triggerCondition,
        JSON.stringify(steps),
        abandonCondition,
        description,
        JSON.stringify(tags),
        confidence,
        sourceKind,
      ]
    )
    sendJson(res, 201, { item: inserted })
    return true
  }

  const stratMatch = url.pathname.match(/^\/api\/strategies\/([^/]+)$/)
  if (stratMatch) {
    const id = decodeURIComponent(stratMatch[1])

    if (req.method === 'GET') {
      const item = await queryOne(`SELECT * FROM strategies WHERE id = $1`, [id])
      if (!item) {
        sendError(res, 404, '未找到策略')
        return true
      }
      sendJson(res, 200, { item })
      return true
    }

    if (req.method === 'PATCH' || req.method === 'PUT') {
      const body = await readJsonBody<Record<string, unknown>>(req)
      const updated = await queryOne(
        `UPDATE strategies
         SET title = COALESCE($2, title),
             category = COALESCE($3, category),
             scope = COALESCE($4, scope),
             ruleset = COALESCE($5, ruleset),
             enabled = COALESCE($6, enabled),
             priority = COALESCE($7, priority),
             trigger_condition = COALESCE($8, trigger_condition),
             steps = COALESCE($9::jsonb, steps),
             abandon_condition = COALESCE($10, abandon_condition),
             description = COALESCE($11, description),
             tags = COALESCE($12::jsonb, tags),
             confidence = COALESCE($13, confidence),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          body.title != null ? String(body.title) : null,
          body.category != null ? String(body.category) : null,
          body.scope != null ? String(body.scope) : null,
          body.ruleset != null ? String(body.ruleset) : null,
          typeof body.enabled === 'boolean' ? body.enabled : null,
          body.priority != null ? Number(body.priority) : null,
          body.trigger_condition != null ? String(body.trigger_condition) : null,
          body.steps != null ? JSON.stringify(parseCsvOrArray(body.steps)) : null,
          body.abandon_condition != null ? String(body.abandon_condition) : null,
          body.description != null ? String(body.description) : null,
          body.tags != null ? JSON.stringify(parseCsvOrArray(body.tags)) : null,
          body.confidence != null ? Number(body.confidence) : null,
        ]
      )
      if (!updated) {
        sendError(res, 404, '未找到策略')
        return true
      }
      sendJson(res, 200, { item: updated })
      return true
    }

    if (req.method === 'DELETE') {
      const result = await pool.query(`DELETE FROM strategies WHERE id = $1`, [id])
      if (!result.rowCount) {
        sendError(res, 404, '未找到策略')
        return true
      }
      sendJson(res, 200, { deleted: true, id })
      return true
    }
  }

  return false
}
