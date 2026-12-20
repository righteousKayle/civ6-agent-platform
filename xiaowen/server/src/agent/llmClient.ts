import http from 'node:http'
import https from 'node:https'
import { CONFIG } from '../config.js'
import { isLlmResponseTruncated, recordLlmTruncationEvent } from './llmAudit.js'
import type { AdaptiveTier } from './planningEffort.js'

export function resolveOpenAiEndpoint(baseUrl: string, suffix: 'chat/completions' | 'models'): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith(`/${suffix}`)) return trimmed
  if (suffix === 'models' && trimmed.endsWith('/chat/completions')) {
    return trimmed.slice(0, -'/chat/completions'.length) + '/models'
  }
  if (/\/(v\d[^/]*|openai)(\/openai)?$/i.test(trimmed)) return `${trimmed}/${suffix}`
  return `${trimmed}/v1/${suffix}`
}

export interface StreamDeltaEvent {
  reasoningDelta: string
  contentDelta: string
  reasoningTotal: string
  contentTotal: string
  elapsedMs: number
}

export type ReasoningEffort = 'off' | 'low' | 'high' | 'xhigh'

export interface ModelRequestProfile {
  callSite?: string
  maxTokens: number
  reasoningEffort?: ReasoningEffort
  reasoningBudgetTokens?: number
  thinkingIntensity?: string
  adaptiveTier?: AdaptiveTier
  queueWaitMs?: number
  elapsedMs?: number
  firstTokenMs?: number
  promptTokens?: number
  completionTokens?: number
  reasoningTokens?: number
  finishReason?: string
  budgetReached?: boolean
  outputTruncated?: boolean
  incompleteStream?: boolean
  parseFailed?: boolean
}

/** Parameters actually sent to the model, including optional provider extensions. */
export function describeModelRequest(
  params: ModelRequestProfile,
  sendExtendedParams = CONFIG.modelSendExtendedParams,
): ModelRequestProfile {
  return {
    callSite: params.callSite,
    maxTokens: params.maxTokens,
    reasoningEffort: params.reasoningEffort,
    ...(sendExtendedParams && (params.reasoningBudgetTokens ?? 0) > 0
      ? { reasoningBudgetTokens: params.reasoningBudgetTokens }
      : {}),
    thinkingIntensity: params.thinkingIntensity,
    adaptiveTier: params.adaptiveTier,
  }
}

export interface LlmTokenUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  context_window: number
  model?: string
  truncated?: boolean
  budget_reached?: boolean
  finish_reason?: string
}

export interface TurnContextUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  last_prompt_tokens: number
  last_total_tokens: number
  context_window: number
  calls: number
  truncated_calls?: number
  last_finish_reason?: string
  model?: string
}

let cachedModelMeta: { fetchedAt: number; contextWindow: number; modelId: string } | null = null

export async function fetchLocalModelContextMeta(): Promise<{ contextWindow: number; modelId: string }> {
  const now = Date.now()
  if (cachedModelMeta && now - cachedModelMeta.fetchedAt < 5 * 60 * 1000) {
    return { contextWindow: cachedModelMeta.contextWindow, modelId: cachedModelMeta.modelId }
  }
  const result = await new Promise<{ contextWindow: number; modelId: string }>((resolve) => {
    let url: URL
    try {
      url = new URL(resolveOpenAiEndpoint(CONFIG.modelBaseUrl, 'models'))
    } catch {
      resolve({ contextWindow: 0, modelId: '' })
      return
    }
    const transport = url.protocol === 'https:' ? https : http
    const headers: Record<string, string> = {}
    if (CONFIG.modelApiKey) {
      headers.Authorization = `Bearer ${CONFIG.modelApiKey}`
    }
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        timeout: 2000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
              data?: Array<{
                id?: string
                max_model_len?: number
                context_length?: number
                max_context_length?: number
                meta?: { n_ctx?: number }
              }>
            }
            const first = parsed.data?.[0]
            const ctx =
              Number(
                first?.max_model_len ??
                  first?.context_length ??
                  first?.max_context_length ??
                  first?.meta?.n_ctx ??
                  0
              ) || 0
            resolve({
              contextWindow: ctx > 0 ? ctx : 0,
              modelId: typeof first?.id === 'string' ? first.id : '',
            })
          } catch {
            resolve({ contextWindow: 0, modelId: '' })
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve({ contextWindow: 0, modelId: '' })
    })
    req.on('error', () => resolve({ contextWindow: 0, modelId: '' }))
    req.end()
  })
  if (result.contextWindow > 0 || result.modelId) {
    cachedModelMeta = { fetchedAt: now, ...result }
  }
  return result
}

export function usageToTurnContext(
  usage?: LlmTokenUsage | null,
  fallbackContextWindow = 0
): TurnContextUsage | undefined {
  if (!usage) return undefined
  const prompt = Math.max(0, Math.round(usage.prompt_tokens || 0))
  const completion = Math.max(0, Math.round(usage.completion_tokens || 0))
  const total = Math.max(prompt + completion, Math.round(usage.total_tokens || 0))
  if (total <= 0) return undefined
  const cached = Math.max(0, Math.round(usage.cached_tokens || 0))
  const reasoning = Math.max(0, Math.round(usage.reasoning_tokens || 0))
  const contextWindow = Math.max(0, Math.round(usage.context_window || fallbackContextWindow || 0))
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    cached_tokens: cached,
    reasoning_tokens: reasoning,
    last_prompt_tokens: prompt,
    last_total_tokens: total,
    context_window: contextWindow,
    calls: 1,
    ...(usage.truncated ? { truncated_calls: 1 } : {}),
    ...(usage.finish_reason ? { last_finish_reason: usage.finish_reason } : {}),
    ...(usage.model ? { model: usage.model } : {}),
  }
}

export function mergeTurnContextUsage(
  prev?: Partial<TurnContextUsage> | null,
  next?: Partial<TurnContextUsage> | null
): TurnContextUsage | undefined {
  const hasPrev = Boolean(prev && Number(prev.total_tokens || 0) > 0)
  const hasNext = Boolean(next && Number(next.total_tokens || 0) > 0)
  if (!hasPrev && !hasNext) return undefined
  if (!hasPrev) {
    const trunc = Math.max(0, Math.round(Number(next!.truncated_calls || 0)))
    return {
      prompt_tokens: Math.max(0, Math.round(Number(next!.prompt_tokens || 0))),
      completion_tokens: Math.max(0, Math.round(Number(next!.completion_tokens || 0))),
      total_tokens: Math.max(0, Math.round(Number(next!.total_tokens || 0))),
      cached_tokens: Math.max(0, Math.round(Number(next!.cached_tokens || 0))),
      reasoning_tokens: Math.max(0, Math.round(Number(next!.reasoning_tokens || 0))),
      last_prompt_tokens: Math.max(0, Math.round(Number(next!.last_prompt_tokens ?? next!.prompt_tokens ?? 0))),
      last_total_tokens: Math.max(0, Math.round(Number(next!.last_total_tokens ?? next!.total_tokens ?? 0))),
      context_window: Math.max(0, Math.round(Number(next!.context_window || 0))),
      calls: Math.max(1, Math.round(Number(next!.calls || 1))),
      ...(trunc > 0 ? { truncated_calls: trunc } : {}),
      ...(next!.last_finish_reason ? { last_finish_reason: next!.last_finish_reason } : {}),
      ...(next!.model ? { model: next!.model } : {}),
    }
  }
  if (!hasNext) {
    const trunc = Math.max(0, Math.round(Number(prev!.truncated_calls || 0)))
    return {
      prompt_tokens: Math.max(0, Math.round(Number(prev!.prompt_tokens || 0))),
      completion_tokens: Math.max(0, Math.round(Number(prev!.completion_tokens || 0))),
      total_tokens: Math.max(0, Math.round(Number(prev!.total_tokens || 0))),
      cached_tokens: Math.max(0, Math.round(Number(prev!.cached_tokens || 0))),
      reasoning_tokens: Math.max(0, Math.round(Number(prev!.reasoning_tokens || 0))),
      last_prompt_tokens: Math.max(0, Math.round(Number(prev!.last_prompt_tokens ?? prev!.prompt_tokens ?? 0))),
      last_total_tokens: Math.max(0, Math.round(Number(prev!.last_total_tokens ?? prev!.total_tokens ?? 0))),
      context_window: Math.max(0, Math.round(Number(prev!.context_window || 0))),
      calls: Math.max(1, Math.round(Number(prev!.calls || 1))),
      ...(trunc > 0 ? { truncated_calls: trunc } : {}),
      ...(prev!.last_finish_reason ? { last_finish_reason: prev!.last_finish_reason } : {}),
      ...(prev!.model ? { model: prev!.model } : {}),
    }
  }
  const p = prev!
  const n = next!
  const mergedTrunc = Math.max(
    0,
    Math.round(Number(p.truncated_calls || 0) + Number(n.truncated_calls || 0))
  )
  return {
    prompt_tokens: Math.max(0, Math.round(Number(p.prompt_tokens || 0) + Number(n.prompt_tokens || 0))),
    completion_tokens: Math.max(0, Math.round(Number(p.completion_tokens || 0) + Number(n.completion_tokens || 0))),
    total_tokens: Math.max(0, Math.round(Number(p.total_tokens || 0) + Number(n.total_tokens || 0))),
    cached_tokens: Math.max(0, Math.round(Number(p.cached_tokens || 0) + Number(n.cached_tokens || 0))),
    reasoning_tokens: Math.max(0, Math.round(Number(p.reasoning_tokens || 0) + Number(n.reasoning_tokens || 0))),
    last_prompt_tokens: Math.max(0, Math.round(Number(n.last_prompt_tokens ?? n.prompt_tokens ?? p.last_prompt_tokens ?? 0))),
    last_total_tokens: Math.max(0, Math.round(Number(n.last_total_tokens ?? n.total_tokens ?? p.last_total_tokens ?? 0))),
    context_window: Math.max(0, Math.round(Number(n.context_window || p.context_window || 0))),
    calls: Math.max(1, Math.round(Number(p.calls || 1) + Number(n.calls || 1))),
    ...(mergedTrunc > 0 ? { truncated_calls: mergedTrunc } : {}),
    ...(n.last_finish_reason || p.last_finish_reason
      ? { last_finish_reason: n.last_finish_reason || p.last_finish_reason }
      : {}),
    ...(n.model || p.model ? { model: n.model || p.model } : {}),
  }
}

export type LocalModelPriority = 'live' | 'checkpoint' | 'background'

const PRIORITY_RANK: Record<LocalModelPriority, number> = {
  live: 0,
  checkpoint: 1,
  background: 2,
}

let activeLocalModelCalls = 0
let backgroundAllowed = () => true
let backgroundWindow: { remaining: number; resolve: () => void } | null = null
const localModelWaiters: Array<{ priority: LocalModelPriority; wake: (window: boolean) => void }> = []

export function isLocalModelBusy(): boolean {
  return activeLocalModelCalls > 0 || localModelWaiters.length > 0
}

export function getLocalModelQueueDepth(): number {
  return activeLocalModelCalls + localModelWaiters.length
}

export function registerBackgroundModelAdmission(fn: () => boolean): void {
  backgroundAllowed = fn
  notifyModelAdmissionChanged()
}

export function notifyModelAdmissionChanged(): void {
  while (activeLocalModelCalls < CONFIG.modelMaxConcurrency) {
    const index = localModelWaiters.findIndex((w) => w.priority !== 'background' ||
      backgroundAllowed() || Boolean(backgroundWindow?.remaining))
    if (index < 0) break
    const [waiter] = localModelWaiters.splice(index, 1)
    const window = waiter.priority === 'background' && !backgroundAllowed() && Boolean(backgroundWindow?.remaining)
    if (window && backgroundWindow) backgroundWindow.remaining--
    // Reserve capacity before waking the waiter: new arrivals cannot overtake it.
    activeLocalModelCalls++
    waiter.wake(window)
  }
}

/** Permit one already queued learning request at a verified turn boundary. */
export async function runBackgroundModelWindow(): Promise<boolean> {
  if (backgroundAllowed() || backgroundWindow || activeLocalModelCalls || !localModelWaiters.some(w => w.priority === 'background') ||
      localModelWaiters.some(w => w.priority !== 'background')) return false
  await new Promise<void>((resolve) => {
    backgroundWindow = { remaining: 1, resolve }
    notifyModelAdmissionChanged()
  })
  return true
}

export async function withLocalModelSlot<T>(
  fn: () => Promise<T>,
  priority: LocalModelPriority = 'live',
): Promise<T> {
  const window = await new Promise<boolean>((resolve) => {
    localModelWaiters.push({ priority, wake: resolve })
    localModelWaiters.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])
    notifyModelAdmissionChanged()
  })
  try {
    return await fn()
  } finally {
    activeLocalModelCalls--
    if (window && backgroundWindow) {
      const completed = backgroundWindow
      backgroundWindow = null
      completed.resolve()
    }
    notifyModelAdmissionChanged()
  }
}

export function reachedReasoningBudget(reasoning: string, used?: number, budget?: number): boolean {
  return Boolean(budget && ((used != null && used >= budget) ||
    /I have thought about this long enough; time to give my answer\./i.test(reasoning)))
}

export function streamLocalChatCompletion(params: ModelRequestProfile & {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  temperature?: number
  topP?: number
  topK?: number
  presencePenalty?: number
  priority?: LocalModelPriority
  matchId?: string
  turnNumber?: number
  onDelta?: (ev: StreamDeltaEvent) => void
  onRequestStart?: (queueWaitMs: number) => void
}): Promise<{
  content: string
  reasoning: string
  elapsed_ms: number
  finish_reason?: string
  truncated?: boolean
  incomplete_stream?: boolean
  budget_reached?: boolean
  queue_wait_ms?: number
  first_token_ms?: number
  usage?: LlmTokenUsage
}> {
  const enqueued = Date.now()
  return withLocalModelSlot(() => {
    const started = Date.now()
    const queueWaitMs = started - enqueued
    params.onRequestStart?.(queueWaitMs)
    const modelMetaPromise = fetchLocalModelContextMeta().catch(() => ({ contextWindow: 0, modelId: '' }))
    return new Promise((resolve, reject) => {
    const payload: Record<string, unknown> = {
      model: CONFIG.modelName,
      messages: params.messages,
      temperature: params.temperature ?? 0.95,
      top_p: params.topP ?? 0.95,
      presence_penalty: params.presencePenalty ?? 0.6,
      max_tokens: params.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (CONFIG.modelSendExtendedParams) {
      payload.top_k = params.topK ?? 20
    }
    const requestProfile = describeModelRequest(params)
    if (requestProfile.reasoningEffort) {
      payload.reasoning_effort = requestProfile.reasoningEffort
    }
    if (requestProfile.reasoningBudgetTokens !== undefined) {
      payload.reasoning_budget_tokens = requestProfile.reasoningBudgetTokens
    }

    const body = Buffer.from(JSON.stringify(payload), 'utf-8')
    const url = new URL(resolveOpenAiEndpoint(CONFIG.modelBaseUrl, 'chat/completions'))
    const transport = url.protocol === 'https:' ? https : http

    let reasoningTotal = ''
    let contentTotal = ''
    let finishReason: string | undefined
    let reportedModel: string | undefined
    let capturedUsage: LlmTokenUsage | undefined
    let buffer = ''
    let sawDone = false
    let firstTokenMs: number | undefined

    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      Accept: 'text/event-stream',
    }
    if (CONFIG.modelApiKey) {
      headers.Authorization = `Bearer ${CONFIG.modelApiKey}`
    }

    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers,
        timeout: CONFIG.modelTimeoutMs,
      },
      (res) => {
        if ((res.statusCode || 500) >= 400) {
          const errChunks: Buffer[] = []
          res.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
          res.on('end', () => {
            reject(new Error(`推理模型 HTTP ${res.statusCode}: ${Buffer.concat(errChunks).toString('utf-8').slice(0, 300)}`))
          })
          return
        }

        res.setEncoding('utf-8')
        res.on('data', (chunk: string) => {
          buffer += chunk
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''
          consumeLines(lines)
        })
        function consumeLines(lines: string[]) {
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line || line.startsWith(':')) continue
            if (!line.startsWith('data:')) continue
            const dataStr = line.slice(5).trim()
            if (dataStr === '[DONE]') { sawDone = true; continue }
            try {
              const parsed = JSON.parse(dataStr) as {
                model?: string
                choices?: Array<{
                  finish_reason?: string | null
                  delta?: { content?: string; reasoning_content?: string }
                }>
                usage?: {
                  prompt_tokens?: number
                  completion_tokens?: number
                  total_tokens?: number
                  prompt_tokens_details?: { cached_tokens?: number }
                  completion_tokens_details?: { reasoning_tokens?: number }
                }
                timings?: {
                  cache_n?: number
                  prompt_n?: number
                  predicted_n?: number
                }
              }
              if (typeof parsed.model === 'string' && parsed.model) {
                reportedModel = parsed.model
              }
              if (parsed.usage && typeof parsed.usage.prompt_tokens === 'number') {
                const prompt = Math.max(0, Math.round(parsed.usage.prompt_tokens))
                const completion = Math.max(0, Math.round(parsed.usage.completion_tokens ?? 0))
                const total = Math.max(prompt + completion, Math.round(parsed.usage.total_tokens ?? 0))
                capturedUsage = {
                  prompt_tokens: prompt,
                  completion_tokens: completion,
                  total_tokens: total,
                  cached_tokens: Math.max(0, Math.round(parsed.usage.prompt_tokens_details?.cached_tokens ?? 0)),
                  reasoning_tokens: Math.max(
                    0,
                    Math.round(parsed.usage.completion_tokens_details?.reasoning_tokens ?? 0)
                  ),
                  context_window: 0,
                  ...(reportedModel ? { model: reportedModel } : {}),
                }
              } else if (!capturedUsage && parsed.timings && typeof parsed.timings.prompt_n === 'number') {
                const cacheN = Math.max(0, Math.round(parsed.timings.cache_n ?? 0))
                const promptN = Math.max(0, Math.round(parsed.timings.prompt_n ?? 0))
                const predN = Math.max(0, Math.round(parsed.timings.predicted_n ?? 0))
                const prompt = promptN + cacheN
                capturedUsage = {
                  prompt_tokens: prompt,
                  completion_tokens: predN,
                  total_tokens: prompt + predN,
                  cached_tokens: cacheN,
                  reasoning_tokens: 0,
                  context_window: 0,
                  ...(reportedModel ? { model: reportedModel } : {}),
                }
              }
              const choice = parsed.choices?.[0]
              if (choice?.finish_reason) {
                finishReason = choice.finish_reason
              }
              const delta = choice?.delta
              if (!delta) continue
              const reasoningDelta = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
              const contentDelta = typeof delta.content === 'string' ? delta.content : ''
              if (reasoningDelta || contentDelta) {
                firstTokenMs ??= Date.now() - started
                reasoningTotal += reasoningDelta
                contentTotal += contentDelta
                params.onDelta?.({
                  reasoningDelta,
                  contentDelta,
                  reasoningTotal,
                  contentTotal,
                  elapsedMs: Date.now() - started,
                })
              }
            } catch {
              // ignore malformed partial SSE line
            }
          }
        }

        res.on('error', reject)
        res.on('aborted', () => reject(new Error('推理模型连接提前中断')))
        res.on('end', () => {
          if (buffer.trim()) consumeLines([buffer])
          void modelMetaPromise.then((meta) => {
            const resolvedModel = capturedUsage?.model || meta.modelId || reportedModel || CONFIG.modelName
            const truncated = isLlmResponseTruncated({
              finishReason,
              completionTokens: capturedUsage?.completion_tokens ?? null,
              maxTokens: params.maxTokens,
            })
            const incompleteStream = !finishReason && !sawDone
            const budgetReached = reachedReasoningBudget(reasoningTotal, capturedUsage?.reasoning_tokens, requestProfile.reasoningBudgetTokens)
            if (truncated || incompleteStream || budgetReached) {
              recordLlmTruncationEvent({
                callSite: params.callSite || 'unknown_local_call',
                eventKind: incompleteStream ? 'incomplete_stream' : truncated ? 'output' : 'reasoning_budget',
                provider: 'local',
                model: resolvedModel,
                matchId: params.matchId ?? null,
                turnNumber: params.turnNumber ?? null,
                maxTokens: params.maxTokens,
                reasoningEffort: params.reasoningEffort || '',
                reasoningBudgetTokens: params.reasoningBudgetTokens ?? null,
                promptTokens: capturedUsage?.prompt_tokens ?? null,
                completionTokens: capturedUsage?.completion_tokens ?? null,
                reasoningTokens: capturedUsage?.reasoning_tokens ?? null,
                contentLength: contentTotal.length,
                finishReason: finishReason || (incompleteStream ? 'incomplete_stream' : 'length'),
                parseFailed: contentTotal.trim().length === 0 || (/^(turn_advisor|strategic_plan)/.test(params.callSite || '') && !extractJsonObject(contentTotal)),
                detail: !truncated && !incompleteStream ? '推理达到预算，正文仍需独立核验' : incompleteStream ? '流结束前缺少完成标记，需重新核对输出' :
                  contentTotal.trim().length === 0
                    ? '输出在思考阶段即触达 max_tokens 上限，正文为空'
                    : `输出触达 max_tokens (${params.maxTokens}) 发生截断`,
              })
            }
            const finalUsage = capturedUsage
              ? {
                  ...capturedUsage,
                  context_window: meta.contextWindow || capturedUsage.context_window || 0,
                  ...(resolvedModel ? { model: resolvedModel } : {}),
                  ...(truncated || incompleteStream ? { truncated: true } : {}),
                  ...(budgetReached ? { budget_reached: true } : {}),
                  ...(finishReason ? { finish_reason: finishReason } : {}),
                }
              : undefined
            resolve({
              content: contentTotal,
              reasoning: reasoningTotal,
              elapsed_ms: Date.now() - started,
              finish_reason: finishReason,
              truncated: truncated || incompleteStream,
              incomplete_stream: incompleteStream,
              budget_reached: budgetReached,
              queue_wait_ms: queueWaitMs,
              first_token_ms: firstTokenMs,
              ...(finalUsage ? { usage: finalUsage } : {}),
            })
          })
        })
      }
    )

    req.on('timeout', () => req.destroy(new Error(`推理模型流式请求超时 (${Math.round(CONFIG.modelTimeoutMs / 1000)}s)`)))
    req.on('error', reject)
    req.write(body)
    req.end()
  })
  }, params.priority ?? 'live')
}

export function extractJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fence ? fence[1].trim() : cleaned
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return null
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}
