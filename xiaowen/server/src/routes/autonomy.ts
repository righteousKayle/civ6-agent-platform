import type http from 'node:http'
import { randomUUID } from 'node:crypto'
import { pool, queryAll } from '../db.js'
import { readJsonBody, sendError, sendJson } from '../httpUtils.js'
import { Campaign, finishCampaign, rollback } from '../autonomy/campaigns.js'
import { settings, scopeFor, type Settings } from '../autonomy/settings.js'
import { preview } from '../autonomy/preview.js'
import { hasLiveAgent } from '../agentGraph.js'

let running: { id: string; stop: boolean } | undefined
const lock = 825771643

async function exclusive<T>(work: () => Promise<T>) {
  const db = await pool.connect()
  let held = false
  try {
    held = (await db.query('SELECT pg_try_advisory_lock($1) AS held', [lock])).rows[0].held
    if (!held) throw new Error('另一进程正在使用实机')
    return await work()
  } finally {
    if (held) await db.query('SELECT pg_advisory_unlock($1)', [lock])
    db.release()
  }
}

// A server restart cannot prove what happened between the last write and a crash.
// Keep the evidence, never reissue an in-flight game command on startup.
export async function recoverCampaigns() {
  await exclusive(async () => {
    const rows = await queryAll<{ id: string; config: Settings }>(
      "SELECT id,config FROM autonomy_campaigns WHERE state IN ('running','stopping')",
    )
    for (const row of rows) await finishCampaign(row.id, row.config, '服务中断，停止批次并保留最近的检查点')
  })
}

async function start(config: Settings) {
  if (running || hasLiveAgent()) throw new Error('请先停止正在运行的对局')
  const job = { id: randomUUID(), stop: false }
  running = job
  return new Promise<string>((resolve, reject) => {
    void exclusive(async () => {
      if (hasLiveAgent()) throw new Error('实机正被其他对局使用')
      const campaign = new Campaign(job.id, config, () => job.stop)
      await pool.query(`INSERT INTO autonomy_campaigns(id,scope,config,state) VALUES($1,$2,$3,'running')`, [
        job.id,
        scopeFor(config),
        config,
      ])
      resolve(job.id)
      let error: string | undefined
      try {
        await campaign.run()
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      await finishCampaign(job.id, config, error, job.stop)
    })
      .catch((err) => {
        console.error('[autonomy]', err)
        reject(err)
      })
      .finally(() => {
        running = undefined
      })
  })
}

async function dashboard(id: string | null) {
  const recent = await queryAll('SELECT * FROM autonomy_campaigns ORDER BY created_at DESC LIMIT 30')
  const selected = id || recent[0]?.id
  const games = selected
    ? await queryAll(
        `SELECT id,seq,role,turn,seed,version,result,reason,recovered,metrics,
    checkpoint->>'turn' AS saved_turn,started_at,ended_at FROM autonomy_games WHERE campaign=$1 ORDER BY seq`,
        [selected],
      )
    : []
  const events = selected
    ? await queryAll(
        `SELECT kind,data,created_at FROM autonomy_events
    WHERE campaign=$1 AND kind IN ('compare','fit','insufficient','rollback','pair','recover','focus')
    ORDER BY id DESC LIMIT 40`,
        [selected],
      )
    : []
  const models = await queryAll(`SELECT m.id,m.parent,m.state,m.campaign,m.model,m.training->'before' AS before,
    m.training->'after' AS after,m.training->'changed' AS changed,m.evaluation-'pairs' AS evaluation,c.config FROM autonomy_models m
    JOIN autonomy_campaigns c ON c.id=m.campaign ORDER BY m.created_at DESC LIMIT 40`)
  return { recent, games, events, models, active: running?.id ?? null }
}

export async function handleAutonomyRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const path = url.pathname
  if (running && path.startsWith('/api/matches') && req.method !== 'GET') {
    sendError(res, 409, '自主批次正在使用实机。请在自主训练面板停止本批次。')
    return true
  }
  if (!path.startsWith('/api/autonomy')) return false
  try {
    if (req.method === 'GET' && path === '/api/autonomy') {
      sendJson(res, 200, await dashboard(url.searchParams.get('id')))
    } else if (req.method === 'GET' && path === '/api/autonomy/preview') {
      if (running || hasLiveAgent()) throw new Error('运行中请直接查看批次记录')
      sendJson(
        res,
        200,
        await preview(settings({ mode: 'play', goal: url.searchParams.get('goal') ?? 'science' }).goal),
      )
    } else if (req.method === 'GET' && path === '/api/autonomy/decisions') {
      const game = url.searchParams.get('game')
      const turn = Number(url.searchParams.get('turn'))
      sendJson(res, 200, {
        decisions: await queryAll(
          `SELECT turn,goal,observation_id,choices,selected,receipt
        FROM autonomy_decisions WHERE game_id=$1 AND ($2::int=0 OR turn=$2) ORDER BY created_at DESC LIMIT 256`,
          [game, Number.isSafeInteger(turn) ? turn : 0],
        ),
      })
    } else if (req.method === 'POST') {
      if (
        !req.headers['content-type']?.startsWith('application/json') ||
        req.headers['sec-fetch-site'] === 'cross-site'
      ) {
        sendError(res, 403, '仅接受本地控制台 JSON 请求')
        return true
      }
      const body = await readJsonBody(req)
      if (path === '/api/autonomy/start') {
        sendJson(res, 202, { id: await start(settings(body)) })
      } else if (path === '/api/autonomy/stop' && running && running.id === body.id) {
        running.stop = true
        await pool.query("UPDATE autonomy_campaigns SET state='stopping' WHERE id=$1 AND state='running'", [
          running.id,
        ])
        sendJson(res, 200, { stopping: true })
      } else if (path === '/api/autonomy/rollback' && !running) {
        sendJson(res, 200, { version: await exclusive(() => rollback(String(body.id))) })
      } else sendError(res, 409, '当前没有符合条件的任务或操作')
    } else return false
  } catch (e) {
    sendError(res, 400, e instanceof Error ? e.message : String(e))
  }
  return true
}
