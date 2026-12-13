import pg from 'pg'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CONFIG } from './config.js'

const { Pool } = pg

export const databaseUrl = CONFIG.databaseUrl

export const pool = new Pool({
  connectionString: databaseUrl,
  max: 12,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
})

export async function ensureSchema(): Promise<void> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const schemaPath = path.resolve(__dirname, '../sql/schema.sql')
  const sql = fs.readFileSync(schemaPath, 'utf-8')
  await pool.query(sql)
}

export async function queryOne<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T | null> {
  const res = await pool.query<T>(text, params)
  return res.rows[0] ?? null
}

export async function queryAll<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  const res = await pool.query<T>(text, params)
  return res.rows
}
