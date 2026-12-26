/** Own only the Xiaowen HTTP child. Never kill/restart Steam, Civ VI, or a separately started bridge. */
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('./httpServer.js', import.meta.url))
let shutdown = false
let active = ''
let failures = 0
let lastBeat = 0
let lastProgress = 0

function launch() {
  const child = fork(entry, [], {
    env: { ...process.env, XIAOWEN_RESUME_JOB: active },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  lastBeat = lastProgress = Date.now()
  child.on('message', (msg: { type?: string; id?: string }) => {
    lastBeat = Date.now()
    if (msg.type === 'job') {
      if (active !== msg.id) failures = 0
      active = msg.id ?? ''
      lastProgress = lastBeat
    }
    if (msg.type === 'progress') lastProgress = lastBeat
  })
  const timer = setInterval(() => {
    const now = Date.now()
    if (!shutdown && active && (now - lastBeat > 60_000 || now - lastProgress > 600_000)) {
      console.error('[supervisor] 运行中服务停止响应，尝试从已确认状态恢复')
      child.kill('SIGKILL')
    }
  }, 5000)
  const terminate = () => {
    shutdown = true
    child.kill('SIGTERM')
  }
  process.once('SIGINT', terminate)
  process.once('SIGTERM', terminate)
  child.once('exit', (code, signal) => {
    clearInterval(timer)
    process.off('SIGINT', terminate)
    process.off('SIGTERM', terminate)
    if (shutdown || signal === 'SIGINT' || signal === 'SIGTERM' || code === 0) {
      process.exitCode = 0
      return
    }
    if (!active || ++failures > 3) {
      process.exitCode = code || 1
      return
    }
    console.error('[supervisor] 服务异常退出，恢复尝试', failures)
    setTimeout(launch, 1000 * failures)
  })
}
launch()
