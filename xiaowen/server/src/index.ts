import { handleAutonomyRoutes, recoverCampaigns } from './routes/autonomy.js'
import { handleLibraryTransfer } from './routes/libraryTransfer.js'
import { handleLearningRoutes } from './routes/learning.js'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG } from './config.js'
import { ensureSchema } from './db.js'
import { getAgentGraph } from './agentGraph.js'
import { startAutonomousIdleSweeper } from './learning/autoGate.js'
import { ensureCoreMacroStrategies } from './learning/macroStrategies.js'
import { sendError } from './httpUtils.js'
import { handleOverviewRoutes } from './routes/overview.js'
import { handleWikiRoutes } from './routes/wiki.js'
import { handleStrategiesRoutes } from './routes/strategies.js'
import { handleMatchesRoutes } from './routes/matches.js'

const PORT = CONFIG.port
const HOST = CONFIG.host

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist')

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function tryServeStatic(reqPath: string, res: http.ServerResponse): boolean {
  if (!fs.existsSync(WEB_DIST_DIR)) {
    return false
  }
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '')
  let filePath = path.join(WEB_DIST_DIR, safePath === '/' ? 'index.html' : safePath)
  if (!filePath.startsWith(WEB_DIST_DIR)) {
    return false
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback for client routes
    filePath = path.join(WEB_DIST_DIR, 'index.html')
    if (!fs.existsSync(filePath)) {
      return false
    }
  }
  const ext = path.extname(filePath).toLowerCase()
  const mime = MIME_TYPES[ext] || 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  })
  fs.createReadStream(filePath).pipe(res)
  return true
}

async function main(): Promise<void> {
  if (process.send) {
    process.once('disconnect', () => process.exit(1))
    setInterval(() => process.send?.({ type: 'heartbeat' }), 5000).unref()
  }
  await ensureSchema()
  await recoverCampaigns(process.env.XIAOWEN_RESUME_JOB)
  await ensureCoreMacroStrategies()
  await getAgentGraph()
  startAutonomousIdleSweeper()

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)

      if (url.pathname.startsWith('/api/')) {
        if (await handleAutonomyRoutes(req, res, url)) return
        if (await handleLibraryTransfer(req, res, url)) return
        if (await handleLearningRoutes(req,res,url)) return
        if (await handleOverviewRoutes(req, res, url)) return
        if (await handleWikiRoutes(req, res, url)) return
        if (await handleStrategiesRoutes(req, res, url)) return
        if (await handleMatchesRoutes(req, res, url)) return
        sendError(res, 404, `未找到接口: ${url.pathname}`)
        return
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        if (tryServeStatic(url.pathname, res)) return
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('前端构建产物尚未生成，请先在 xiaowen/web 执行 npm run build')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[xiaowen-server] request error:', message)
      if (!res.headersSent) {
        sendError(res, 500, message)
      }
    }
  })

  server.listen(PORT, HOST, () => {
    console.log(`小文助手管理界面已启动: http://${HOST}:${PORT}`)
  })
}

main().catch((err) => {
  console.error('[xiaowen-server] fatal:', err)
  process.exit(1)
})
