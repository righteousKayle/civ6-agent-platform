import http from 'node:http'
import { pool, queryAll, queryOne } from '../db.js'
import { parseCsvOrArray, readJsonBody, sendError, sendJson } from '../httpUtils.js'
import { syncWikiKnowledge } from '../scripts/fetchWiki.js'

export async function handleWikiRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/wiki') {
    const category = (url.searchParams.get('category') || '').trim()
    const entityType = (url.searchParams.get('entity_type') || '').trim()
    const sourceKind = (url.searchParams.get('source_kind') || '').trim()
    const q = (url.searchParams.get('q') || '').trim()
    const brief = url.searchParams.get('brief') === '1'
    const where: string[] = []
    const params: unknown[] = []

    if (category && category !== 'all') {
      params.push(category)
      where.push(`category = $${params.length}`)
    }
    if (entityType) {
      params.push(entityType)
      where.push(`entity_type = $${params.length}`)
    }
    if (sourceKind) {
      params.push(sourceKind)
      where.push(`source_kind = $${params.length}`)
    }
    if (q) {
      params.push(`%${q}%`)
      where.push(
        `(title ILIKE $${params.length} OR summary ILIKE $${params.length} OR entity_code ILIKE $${params.length} OR tags::text ILIKE $${params.length} OR content_md ILIKE $${params.length})`
      )
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const selectCols = brief
      ? `id, slug, category, entity_type, entity_code, title, summary, '' AS content_md, tags, source_kind, source_url, ruleset, created_at, updated_at`
      : `id, slug, category, entity_type, entity_code, title, summary, content_md, tags, data_json, source_kind, source_url, ruleset, created_at, updated_at`

    const rawPage = url.searchParams.get('page')
    const rawPageSize = url.searchParams.get('page_size')
    const usePagination = rawPage !== null || rawPageSize !== null

    const catStatsPromise = queryAll<{ category: string; count: string }>(
      `SELECT category, COUNT(*) AS count FROM wiki_entries GROUP BY category ORDER BY category ASC`
    )

    if (usePagination) {
      const pageNum = Math.max(1, Number(rawPage || 1) || 1)
      const pageSize = Math.max(1, Math.min(200, Number(rawPageSize || 18) || 18))
      const offset = (pageNum - 1) * pageSize

      const [countRow, items, catStats] = await Promise.all([
        queryOne<{ total: string }>(`SELECT COUNT(*) AS total FROM wiki_entries ${whereSql}`, params),
        queryAll(
          `SELECT ${selectCols}
           FROM wiki_entries
           ${whereSql}
           ORDER BY CASE WHEN source_kind = 'curated' THEN 0 ELSE 1 END, id ASC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, pageSize, offset]
        ),
        catStatsPromise,
      ])

      sendJson(res, 200, {
        items,
        total: Number(countRow?.total ?? items.length),
        page: pageNum,
        page_size: pageSize,
        categories: catStats.map((r) => ({ category: r.category, count: Number(r.count) })),
      })
      return true
    }

    const [items, catStats] = await Promise.all([
      queryAll(
        `SELECT ${selectCols}
         FROM wiki_entries
         ${whereSql}
         ORDER BY CASE WHEN source_kind = 'curated' THEN 0 ELSE 1 END, id ASC`,
        params
      ),
      catStatsPromise,
    ])

    sendJson(res, 200, {
      items,
      total: items.length,
      categories: catStats.map((r) => ({ category: r.category, count: Number(r.count) })),
    })
    return true
  }

  const codeMatch = url.pathname.match(/^\/api\/wiki\/code\/([^/]+)$/)
  if (req.method === 'GET' && codeMatch) {
    const code = decodeURIComponent(codeMatch[1]).trim()
    const item = await queryOne(
      `SELECT * FROM wiki_entries WHERE entity_code = $1 ORDER BY id ASC LIMIT 1`,
      [code]
    )
    if (!item) {
      sendError(res, 404, `未找到枚举 ${code} 对应的知识词条`)
      return true
    }
    sendJson(res, 200, { item })
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/wiki/sync') {
    let pullRemote = false
    try {
      const body = await readJsonBody<Record<string, unknown>>(req)
      pullRemote = Boolean(body?.pull_remote)
    } catch {
      pullRemote = false
    }
    const result = await syncWikiKnowledge({ pullRemote })
    sendJson(res, 200, result)
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/wiki') {
    const body = await readJsonBody<Record<string, unknown>>(req)
    const title = String(body.title || '').trim()
    if (!title) {
      sendError(res, 400, '词条标题不能为空')
      return true
    }
    const slug =
      String(body.slug || '').trim() ||
      `custom-${Date.now().toString(36)}`
    const category = String(body.category || 'gameplay').trim()
    const entityType = String(body.entity_type || 'GUIDE').trim()
    const entityCode = String(body.entity_code || '').trim()
    const summary = String(body.summary || '').trim()
    const contentMd = String(body.content_md || '').trim()
    const tags = parseCsvOrArray(body.tags)
    const dataJson =
      body.data_json && typeof body.data_json === 'object' ? body.data_json : {}
    const sourceKind = String(body.source_kind || 'custom').trim()
    const sourceUrl = String(body.source_url || '').trim()
    const ruleset = String(body.ruleset || 'RULESET_EXPANSION_2').trim()

    const inserted = await queryOne(
      `INSERT INTO wiki_entries (
         slug, category, entity_type, entity_code, title, summary, content_md,
         tags, data_json, source_kind, source_url, ruleset
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)
       ON CONFLICT (slug) DO UPDATE SET
         category = EXCLUDED.category,
         entity_type = EXCLUDED.entity_type,
         entity_code = EXCLUDED.entity_code,
         title = EXCLUDED.title,
         summary = EXCLUDED.summary,
         content_md = EXCLUDED.content_md,
         tags = EXCLUDED.tags,
         data_json = EXCLUDED.data_json,
         source_kind = EXCLUDED.source_kind,
         source_url = EXCLUDED.source_url,
         ruleset = EXCLUDED.ruleset,
         updated_at = NOW()
       RETURNING *`,
      [
        slug,
        category,
        entityType,
        entityCode,
        title,
        summary,
        contentMd,
        JSON.stringify(tags),
        JSON.stringify(dataJson),
        sourceKind,
        sourceUrl,
        ruleset,
      ]
    )
    sendJson(res, 201, { item: inserted })
    return true
  }

  const wikiIdMatch = url.pathname.match(/^\/api\/wiki\/(\d+)$/)
  if (wikiIdMatch) {
    const id = Number(wikiIdMatch[1])
    if (req.method === 'GET') {
      const item = await queryOne(`SELECT * FROM wiki_entries WHERE id = $1`, [id])
      if (!item) {
        sendError(res, 404, '未找到对应知识词条')
        return true
      }
      sendJson(res, 200, { item })
      return true
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody<Record<string, unknown>>(req)
      const updated = await queryOne(
        `UPDATE wiki_entries
         SET category = COALESCE($2, category),
             title = COALESCE($3, title),
             summary = COALESCE($4, summary),
             content_md = COALESCE($5, content_md),
             tags = COALESCE($6::jsonb, tags),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          body.category != null ? String(body.category) : null,
          body.title != null ? String(body.title) : null,
          body.summary != null ? String(body.summary) : null,
          body.content_md != null ? String(body.content_md) : null,
          body.tags != null ? JSON.stringify(parseCsvOrArray(body.tags)) : null,
        ]
      )
      if (!updated) {
        sendError(res, 404, '未找到对应知识词条')
        return true
      }
      sendJson(res, 200, { item: updated })
      return true
    }
    if (req.method === 'DELETE') {
      const result = await pool.query(`DELETE FROM wiki_entries WHERE id = $1`, [id])
      if (!result.rowCount) {
        sendError(res, 404, '未找到对应知识词条')
        return true
      }
      sendJson(res, 200, { deleted: true, id })
      return true
    }
  }

  return false
}
