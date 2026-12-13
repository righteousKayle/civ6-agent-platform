import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '../../..')

export function parseEnvContent(content: string): Record<string, string> {
  const parsed: Record<string, string> = {}
  for (const raw of content.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ')) {
      line = line.slice(7).trim()
    }
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!key) continue
    let value = line.slice(eqIdx + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    parsed[key] = value
  }
  return parsed
}

function loadEnvFileIfPresent(filePath: string, targetEnv: NodeJS.ProcessEnv): void {
  if (!fs.existsSync(filePath)) return
  try {
    const content = fs.readFileSync(filePath, 'utf-8')
    const entries = parseEnvContent(content)
    for (const [key, value] of Object.entries(entries)) {
      if (targetEnv[key] === undefined) {
        targetEnv[key] = value
      }
    }
  } catch {
    // Ignore unreadable optional env files
  }
}

export function loadEnvFiles(targetEnv: NodeJS.ProcessEnv = process.env): void {
  const candidates: string[] = []
  const explicit = (targetEnv.XIAOWEN_ENV_FILE || targetEnv.CIV6_ADVISOR_ENV_FILE || '').trim()
  if (explicit) {
    candidates.push(path.resolve(explicit))
  }
  candidates.push(path.join(REPO_ROOT, '.env'))
  candidates.push(path.join(REPO_ROOT, '.civ6-ai', 'advisor.env'))
  for (const candidate of candidates) {
    loadEnvFileIfPresent(candidate, targetEnv)
  }
}

function envStr(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const val = env[name]?.trim()
  return val ? val : fallback
}

function parseLimitEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const rawStr = env[name]?.trim()
  if (!rawStr) return fallback
  const raw = Number(rawStr)
  if (!Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.round(raw)))
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function buildDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const direct = env.DATABASE_URL?.trim()
  if (direct) return direct
  const user = encodeURIComponent(envStr(env, 'POSTGRES_USER', 'xiaowen'))
  const password = encodeURIComponent(envStr(env, 'POSTGRES_PASSWORD', 'xiaowen_dev'))
  const host = envStr(env, 'POSTGRES_HOST', '127.0.0.1')
  const port = parseLimitEnv(env, 'POSTGRES_PORT', 5435, 1, 65535)
  const db = encodeURIComponent(envStr(env, 'POSTGRES_DB', 'xiaowen'))
  return `postgresql://${user}:${password}@${host}:${port}/${db}`
}

function resolveAdvisorDbPath(env: NodeJS.ProcessEnv): string {
  const raw = env.CIV6_ADVISOR_DB?.trim()
  if (!raw) return path.join(REPO_ROOT, '.civ6-ai', 'advisor.sqlite3')
  return path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw)
}

export function buildConfig(env: NodeJS.ProcessEnv = process.env) {
  const host = envStr(env, 'XIAOWEN_HOST', '127.0.0.1')
  const port = parseLimitEnv(env, 'XIAOWEN_PORT', 8768, 1, 65535)

  const defaultGameHost =
    env.XIAOWEN_GAME_HOST?.trim() ||
    env.CIV6_ADVISOR_WINDOWS_HOST?.trim() ||
    'civ6-windows'

  const mcpHost = envStr(env, 'XIAOWEN_MCP_HOST', envStr(env, 'CIV6_ADVISOR_MCP_HOST', '127.0.0.1'))
  const mcpPort = parseLimitEnv(
    env,
    'XIAOWEN_MCP_PORT',
    parseLimitEnv(env, 'CIV6_ADVISOR_MCP_PORT', 8766, 1, 65535),
    1,
    65535,
  )
  const mcpBaseUrl = (env.XIAOWEN_MCP_URL?.trim() || `http://${mcpHost}:${mcpPort}`).replace(/\/+$/, '')

  const legacyModelHost = envStr(env, 'XIAOWEN_MODEL_HOST', '127.0.0.1')
  const legacyModelPort = parseLimitEnv(env, 'XIAOWEN_MODEL_PORT', 8080, 1, 65535)
  const modelBaseUrl = (
    env.XIAOWEN_MODEL_BASE_URL?.trim() || `http://${legacyModelHost}:${legacyModelPort}/v1`
  ).replace(/\/+$/, '')

  let parsedModelHost = legacyModelHost
  let parsedModelPort = legacyModelPort
  try {
    const parsed = new URL(modelBaseUrl)
    parsedModelHost = parsed.hostname || legacyModelHost
    parsedModelPort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
      ? 443
      : 80
  } catch {
    // Keep fallback host/port
  }

  const modelName = envStr(env, 'XIAOWEN_MODEL_NAME', 'local-model')
  const modelPreset = envStr(env, 'XIAOWEN_MODEL_PRESET', modelName)
  const modelApiKey = env.XIAOWEN_MODEL_API_KEY?.trim() || ''
  const modelTimeoutMs = parseLimitEnv(env, 'XIAOWEN_MODEL_TIMEOUT_MS', 300000, 10000, 900000)
  const modelMaxConcurrency = parseLimitEnv(env, 'XIAOWEN_MODEL_MAX_CONCURRENCY', 1, 1, 16)

  const extendedRaw = (env.XIAOWEN_MODEL_EXTENDED_PARAMS || '').trim().toLowerCase()
  const modelSendExtendedParams =
    extendedRaw === 'true' || extendedRaw === '1'
      ? true
      : extendedRaw === 'false' || extendedRaw === '0'
      ? false
      : isLoopbackUrl(modelBaseUrl)

  // Optional external OpenAI-compatible API for offline reflection & blind judging.
  // When unset, offline learning reuses the primary model during idle windows.
  const coachBaseUrl = (env.XIAOWEN_COACH_BASE_URL?.trim() || '').replace(/\/+$/, '')
  const coachApiKey = env.XIAOWEN_COACH_API_KEY?.trim() || ''
  const coachModel = envStr(env, 'XIAOWEN_COACH_MODEL', modelName)
  const coachTimeoutMs = parseLimitEnv(env, 'XIAOWEN_COACH_TIMEOUT_MS', 120000, 10000, 600000)

  return {
    host,
    port,
    defaultGameHost,
    mcpHost,
    mcpPort,
    mcpBaseUrl,
    modelHost: parsedModelHost,
    modelPort: parsedModelPort,
    modelBaseUrl,
    modelApiKey,
    modelName,
    modelPreset,
    modelTimeoutMs,
    modelMaxConcurrency,
    modelSendExtendedParams,
    coachBaseUrl,
    coachApiKey,
    coachModel,
    coachTimeoutMs,
    databaseUrl: buildDatabaseUrl(env),
    advisorDbPath: resolveAdvisorDbPath(env),
    turnStrategyLimit: parseLimitEnv(env, 'XIAOWEN_TURN_STRATEGY_LIMIT', 20, 1, 50),
    turnLessonLimit: parseLimitEnv(env, 'XIAOWEN_TURN_LESSON_LIMIT', 20, 1, 50),
    autoLearnEnabled: env.XIAOWEN_AUTO_LEARN?.trim().toLowerCase() !== 'false',
  } as const
}

loadEnvFiles()

export const CONFIG = buildConfig(process.env)
