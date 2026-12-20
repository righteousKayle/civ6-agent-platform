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

export const MIN_OUTPUT_HEADROOM_TOKENS = 16384
export const MAX_OUTPUT_TOKENS_CAP = 65536
export const STRUCTURED_JSON_CALL_SITE_RE = /^(turn_advisor|strategic_plan|strategy_selection)/
export const RUNAWAY_CONTENT_CHAR_THRESHOLD = 32768

export function isStructuredJsonCallSite(callSite?: string): boolean {
  return Boolean(callSite && STRUCTURED_JSON_CALL_SITE_RE.test(callSite))
}

/**
 * Guarantees that whenever a positive reasoning budget is sent, maxTokens leaves
 * at least MIN_OUTPUT_HEADROOM_TOKENS for the final answer (capped at 65536).
 */
export function normalizeTokenLimits(
  maxTokens: number,
  reasoningBudgetTokens?: number,
): { maxTokens: number; reasoningBudgetTokens?: number } {
  const cleanMax = Math.max(1, Math.round(maxTokens || 0))
  const cleanBudget =
    reasoningBudgetTokens !== undefined && Number.isFinite(reasoningBudgetTokens) && reasoningBudgetTokens > 0
      ? Math.round(reasoningBudgetTokens)
      : reasoningBudgetTokens
  if (!cleanBudget || cleanBudget <= 0) {
    return { maxTokens: cleanMax, reasoningBudgetTokens: cleanBudget }
  }
  const requiredMax = Math.min(MAX_OUTPUT_TOKENS_CAP, cleanBudget + MIN_OUTPUT_HEADROOM_TOKENS)
  return {
    maxTokens: Math.max(cleanMax, requiredMax),
    reasoningBudgetTokens: cleanBudget,
  }
}

/**
 * Conservative streaming runaway guard for structured JSON calls only.
 * Triggers only above 32,768 chars when the tail shows clear repetition loops
 * or runaway unclosed output bloat.
 */
export function detectRunawayStructuredOutput(
  content: string,
  callSite?: string,
): { runaway: boolean; reason?: string } {
  if (!isStructuredJsonCallSite(callSite)) return { runaway: false }
  if (content.length <= RUNAWAY_CONTENT_CHAR_THRESHOLD) return { runaway: false }

  const tail = content.slice(-8192)
  for (const size of [64, 128, 256, 512]) {
    if (tail.length < size * 4) continue
    const probe = tail.slice(-size).trim()
    if (probe.length < 24) continue
    let occurrences = 0
    let idx = 0
    while (true) {
      const hit = tail.indexOf(probe, idx)
      if (hit < 0) break
      occurrences++
      idx = hit + probe.length
    }
    if (occurrences >= 4) {
      return {
        runaway: true,
        reason: `结构化 JSON 正文超过 ${RUNAWAY_CONTENT_CHAR_THRESHOLD} 字符且尾部检测到重复循环（${occurrences} 次相同片段）`,
      }
    }
  }

  const lineCounts = new Map<string, number>()
  let nonEmptyLines = 0
  const lines: string[] = []
  for (const rawLine of tail.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length < 16) continue
    nonEmptyLines++
    if (line.length >= 20) lines.push(line)
    const count = (lineCounts.get(line) ?? 0) + 1
    lineCounts.set(line, count)
    if (count >= 6 && nonEmptyLines >= 8) {
      return {
        runaway: true,
        reason: `结构化 JSON 正文超过 ${RUNAWAY_CONTENT_CHAR_THRESHOLD} 字符且尾部重复输出同一行（${count} 次）`,
      }
    }
  }

  if (lines.length >= 16) {
    const prefixCounts = new Map<string, number>()
    for (const line of lines) {
      const prefix = line.slice(0, 24)
      const count = (prefixCounts.get(prefix) ?? 0) + 1
      prefixCounts.set(prefix, count)
      if (count >= 12) {
        return {
          runaway: true,
          reason: `结构化 JSON 正文超过 ${RUNAWAY_CONTENT_CHAR_THRESHOLD} 字符且尾部连续出现 ${count} 行相同前缀`,
        }
      }
    }
  }

  if (content.length > 48000 && !extractJsonObject(content)) {
    return {
      runaway: true,
      reason: '结构化 JSON 正文超过 48000 字符仍未闭合为合法 JSON',
    }
  }

  return { runaway: false }
}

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
  runawayOutput?: boolean
  incompleteStream?: boolean
  parseFailed?: boolean
}

/** Parameters actually sent to the model, including optional provider extensions. */
export function describeModelRequest(
  params: ModelRequestProfile,
  sendExtendedParams = CONFIG.modelSendExtendedParams,
): ModelRequestProfile {
  const hasBudget = sendExtendedParams && (params.reasoningBudgetTokens ?? 0) > 0
  const limits = hasBudget
    ? normalizeTokenLimits(params.maxTokens, params.reasoningBudgetTokens)
    : { maxTokens: Math.max(1, Math.round(params.maxTokens || 0)), reasoningBudgetTokens: undefined }
  return {
    callSite: params.callSite,
    maxTokens: limits.maxTokens,
    reasoningEffort: params.reasoningEffort,
    ...(hasBudget && limits.reasoningBudgetTokens !== undefined
      ? { reasoningBudgetTokens: limits.reasoningBudgetTokens }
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

export interface LlmToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface LlmToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type LlmChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; name?: string; content: string }

export function streamLocalChatCompletion(params: ModelRequestProfile & {
  messages: LlmChatMessage[]
  tools?: LlmToolDefinition[]
  toolChoice?: 'auto' | 'none'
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
  tool_calls?: LlmToolCall[]
  elapsed_ms: number
  finish_reason?: string
  truncated?: boolean
  runaway_output?: boolean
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
    const requestProfile = describeModelRequest(params)
    const payload: Record<string, unknown> = {
      model: CONFIG.modelName,
      messages: params.messages,
      temperature: params.temperature ?? 0.95,
      top_p: params.topP ?? 0.95,
      presence_penalty: params.presencePenalty ?? 0.6,
      max_tokens: requestProfile.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (params.tools && params.tools.length > 0) {
      payload.tools = params.tools
      payload.tool_choice = params.toolChoice ?? 'auto'
    }
    if (CONFIG.modelSendExtendedParams) {
      payload.top_k = params.topK ?? 20
    }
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
    const toolCallsByIndex = new Map<number, LlmToolCall>()
    let finishReason: string | undefined
    let reportedModel: string | undefined
    let capturedUsage: LlmTokenUsage | undefined
    let buffer = ''
    let sawDone = false
    let firstTokenMs: number | undefined
    let settled = false
    let lastRunawayCheckLen = 0
    let runawayReason: string | undefined

    const finishWithResult = (opts: {
      truncated: boolean
      incompleteStream: boolean
      runawayOutput: boolean
      budgetReached: boolean
      finishReasonOverride?: string
      detail?: string
    }) => {
      if (settled) return
      settled = true
      void modelMetaPromise.then((meta) => {
        const resolvedModel = capturedUsage?.model || meta.modelId || reportedModel || CONFIG.modelName
        const effectiveFinish = opts.finishReasonOverride || finishReason || (opts.incompleteStream ? 'incomplete_stream' : opts.runawayOutput ? 'runaway_guard' : undefined)
        const resolvedToolCalls = [...toolCallsByIndex.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, tc]) => tc)
          .filter((tc) => Boolean(tc.function.name))
        const hasToolCalls = resolvedToolCalls.length > 0
        if (opts.truncated || opts.incompleteStream || opts.runawayOutput || opts.budgetReached) {
          const eventKind = opts.runawayOutput
            ? 'runaway_output'
            : opts.incompleteStream
              ? 'incomplete_stream'
              : opts.truncated
                ? 'output'
                : 'reasoning_budget'
          recordLlmTruncationEvent({
            callSite: params.callSite || 'unknown_local_call',
            eventKind,
            provider: 'local',
            model: resolvedModel,
            matchId: params.matchId ?? null,
            turnNumber: params.turnNumber ?? null,
            maxTokens: requestProfile.maxTokens,
            reasoningEffort: params.reasoningEffort || '',
            reasoningBudgetTokens: requestProfile.reasoningBudgetTokens ?? null,
            promptTokens: capturedUsage?.prompt_tokens ?? null,
            completionTokens: capturedUsage?.completion_tokens ?? null,
            reasoningTokens: capturedUsage?.reasoning_tokens ?? null,
            contentLength: contentTotal.length,
            finishReason: effectiveFinish || 'length',
            parseFailed:
              opts.runawayOutput ||
              (!hasToolCalls &&
                (contentTotal.trim().length === 0 ||
                  (isStructuredJsonCallSite(params.callSite) && !extractJsonObject(contentTotal)))),
            detail: opts.detail || (!opts.truncated && !opts.incompleteStream && !opts.runawayOutput
              ? '推理达到预算，正文仍需独立核验'
              : opts.incompleteStream
                ? '流结束前缺少完成标记，需重新核对输出'
                : contentTotal.trim().length === 0
                  ? '输出在思考阶段即触达 max_tokens 上限，正文为空'
                  : `输出触达 max_tokens (${requestProfile.maxTokens}) 发生截断`),
          })
        }
        const finalUsage = capturedUsage
          ? {
              ...capturedUsage,
              context_window: meta.contextWindow || capturedUsage.context_window || 0,
              ...(resolvedModel ? { model: resolvedModel } : {}),
              ...(opts.truncated || opts.incompleteStream || opts.runawayOutput ? { truncated: true } : {}),
              ...(opts.budgetReached ? { budget_reached: true } : {}),
              ...(effectiveFinish ? { finish_reason: effectiveFinish } : {}),
            }
          : undefined
        resolve({
          content: contentTotal,
          reasoning: reasoningTotal,
          ...(hasToolCalls ? { tool_calls: resolvedToolCalls } : {}),
          elapsed_ms: Date.now() - started,
          finish_reason: effectiveFinish,
          truncated: opts.truncated || opts.incompleteStream || opts.runawayOutput,
          runaway_output: opts.runawayOutput || undefined,
          incomplete_stream: opts.incompleteStream,
          budget_reached: opts.budgetReached,
          queue_wait_ms: queueWaitMs,
          first_token_ms: firstTokenMs,
          ...(finalUsage ? { usage: finalUsage } : {}),
        })
      })
    }

    const rejectOnce = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }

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
            rejectOnce(new Error(`推理模型 HTTP ${res.statusCode}: ${Buffer.concat(errChunks).toString('utf-8').slice(0, 300)}`))
          })
          return
        }

        res.setEncoding('utf-8')
        res.on('data', (chunk: string) => {
          if (settled) return
          buffer += chunk
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''
          consumeLines(lines)
        })
        function consumeLines(lines: string[]) {
          for (const rawLine of lines) {
            if (settled) return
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
                  delta?: {
                    content?: string
                    reasoning_content?: string
                    tool_calls?: Array<{
                      index?: number
                      id?: string
                      type?: string
                      function?: { name?: string; arguments?: string }
                    }>
                  }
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
              if (Array.isArray(delta.tool_calls)) {
                firstTokenMs ??= Date.now() - started
                for (let i = 0; i < delta.tool_calls.length; i++) {
                  const chunk = delta.tool_calls[i]
                  const idx = typeof chunk.index === 'number' ? chunk.index : i
                  const existing = toolCallsByIndex.get(idx) ?? {
                    id: chunk.id || `call_${idx}_${Date.now()}`,
                    type: 'function' as const,
                    function: { name: '', arguments: '' },
                  }
                  if (chunk.id) existing.id = chunk.id
                  if (typeof chunk.function?.name === 'string') {
                    existing.function.name += chunk.function.name
                  }
                  if (typeof chunk.function?.arguments === 'string') {
                    existing.function.arguments += chunk.function.arguments
                  }
                  toolCallsByIndex.set(idx, existing)
                }
              }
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
                if (
                  contentDelta &&
                  contentTotal.length > RUNAWAY_CONTENT_CHAR_THRESHOLD &&
                  contentTotal.length - lastRunawayCheckLen >= 1024
                ) {
                  lastRunawayCheckLen = contentTotal.length
                  const runaway = detectRunawayStructuredOutput(contentTotal, params.callSite)
                  if (runaway.runaway) {
                    runawayReason = runaway.reason
                    const budgetReached = reachedReasoningBudget(
                      reasoningTotal,
                      capturedUsage?.reasoning_tokens,
                      requestProfile.reasoningBudgetTokens,
                    )
                    finishWithResult({
                      truncated: true,
                      incompleteStream: false,
                      runawayOutput: true,
                      budgetReached,
                      finishReasonOverride: 'runaway_guard',
                      detail: runawayReason,
                    })
                    req.destroy()
                    return
                  }
                }
              }
            } catch {
              // ignore malformed partial SSE line
            }
          }
        }

        res.on('error', (err) => rejectOnce(err instanceof Error ? err : new Error(String(err))))
        res.on('aborted', () => {
          if (!runawayReason) rejectOnce(new Error('推理模型连接提前中断'))
        })
        res.on('end', () => {
          if (settled) return
          if (buffer.trim()) consumeLines([buffer])
          if (settled) return
          const truncated = isLlmResponseTruncated({
            finishReason,
            completionTokens: capturedUsage?.completion_tokens ?? null,
            maxTokens: requestProfile.maxTokens,
          })
          const incompleteStream = !finishReason && !sawDone
          const budgetReached = reachedReasoningBudget(
            reasoningTotal,
            capturedUsage?.reasoning_tokens,
            requestProfile.reasoningBudgetTokens,
          )
          finishWithResult({
            truncated,
            incompleteStream,
            runawayOutput: false,
            budgetReached,
          })
        })
      }
    )

    req.on('timeout', () => req.destroy(new Error(`推理模型流式请求超时 (${Math.round(CONFIG.modelTimeoutMs / 1000)}s)`)))
    req.on('error', (err) => {
      if (!runawayReason) rejectOnce(err instanceof Error ? err : new Error(String(err)))
    })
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
