import type http from 'node:http'
import { pool, queryAll } from '../db.js'
import { readJsonBody, sendError, sendJson } from '../httpUtils.js'

const libraries = {
  strategies: {
    table: 'strategies',
    text: ['id', 'title', 'category', 'scope', 'ruleset', 'trigger_condition', 'abandon_condition', 'description', 'source_kind'],
    arrays: ['steps', 'tags'],
    objects: [],
    flags: ['enabled'],
    numbers: ['priority', 'confidence'],
  },
  lessons: {
    table: 'learned_lessons',
    text: ['id', 'title', 'category', 'ruleset', 'origin', 'advice', 'anti_pattern', 'status'],
    arrays: ['source_plan_ids'],
    objects: ['condition_json', 'stats_json'],
    flags: [],
    numbers: ['confidence'],
  },
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function handleLibraryTransfer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  const route = /^\/api\/library\/(strategies|lessons)\/(export|import)$/.exec(url.pathname)
  if (!route) return false

  const kind = route[1] as keyof typeof libraries
  const { table, text, arrays, objects, flags, numbers } = libraries[kind]
  const timestamps = ['created_at', 'updated_at']
  const columns = [...text, ...arrays, ...objects, ...flags, ...numbers, ...timestamps].join(', ')

  if (route[2] === 'export' && req.method === 'GET') {
    const items = await queryAll(`SELECT ${columns} FROM ${table} ORDER BY id`)
    sendJson(res, 200, { version: 1, kind, items })
    return true
  }

  if (route[2] !== 'import' || req.method !== 'POST') return false

  let payload: unknown
  try {
    payload = await readJsonBody<unknown>(req)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    sendError(res, 400, '文件不是有效的 JSON')
    return true
  }

  if (!isObject(payload) || payload.version !== 1 || payload.kind !== kind || !Array.isArray(payload.items)) {
    sendError(res, 400, '文件类型或版本不匹配，请选择从当前库导出的 JSON 文件')
    return true
  }

  for (const [index, item] of payload.items.entries()) {
    if (
      !isObject(item) ||
      !text.every((key) => typeof item[key] === 'string') ||
      typeof item.id !== 'string' || !item.id.trim() ||
      typeof item.title !== 'string' || !item.title.trim() ||
      !arrays.every((key) => {
        const values = item[key]
        return Array.isArray(values) && values.every((value) => typeof value === 'string')
      }) ||
      !objects.every((key) => isObject(item[key])) ||
      !flags.every((key) => typeof item[key] === 'boolean') ||
      !numbers.every((key) => Number.isFinite(item[key])) ||
      !timestamps.every((key) => typeof item[key] === 'string' && Number.isFinite(Date.parse(item[key])))
    ) {
      sendError(res, 400, `第 ${index + 1} 条记录缺少必要字段或字段格式有误`)
      return true
    }
  }

  try {
    const result = await pool.query(
      `INSERT INTO ${table} (${columns})
       SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(payload.items)],
    )
    const imported = result.rowCount ?? 0
    sendJson(res, 200, { imported, skipped: payload.items.length - imported })
  } catch (error) {
    const code = (error as { code?: string }).code
    if (!code?.startsWith('22') && code !== '23514') throw error
    sendError(res, 400, '记录字段值有误，导入未完成')
  }
  return true
}
