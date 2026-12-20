import http from 'node:http'
import https from 'node:https'
import { CONFIG } from '../config.js'
import { isLlmResponseTruncated, recordLlmTruncationEvent } from '../agent/llmAudit.js'
import {
  streamLocalChatCompletion,
  type LocalModelPriority,
  type ReasoningEffort,
} from '../agent/llmClient.js'

export interface CoachMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface CoachCompletionArgs {
  messages: CoachMessage[]
  maxTokens?: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  reasoningBudgetTokens?: number
  priority?: LocalModelPriority
  callSite?: string
  matchId?: string
  turnNumber?: number
}

export interface CoachCompletionResult {
  content: string
  reasoning: string
  elapsed_ms: number
  provider: 'local' | 'external_coach'
  finish_reason?: string
  truncated?: boolean
}

export type CoachCompletionFn = (args: CoachCompletionArgs) => Promise<CoachCompletionResult>

export function resolveCoachEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  if (/\/(v\d[^/]*|openai)(\/openai)?$/i.test(trimmed)) return `${trimmed}/chat/completions`
  return `${trimmed}/v1/chat/completions`
}

function callExternalCoach(args: CoachCompletionArgs): Promise<CoachCompletionResult> {
  const started = Date.now()
  const url = new URL(resolveCoachEndpoint(CONFIG.coachBaseUrl))
  const isDeepSeek = /deepseek/i.test(CONFIG.coachBaseUrl) || /deepseek/i.test(CONFIG.coachModel)
  const resolvedMaxTokens = isDeepSeek ? Math.max(args.maxTokens ?? 32768, 8192) : (args.maxTokens ?? 32768)
  const payload = JSON.stringify({
    model: CONFIG.coachModel,
    messages: args.messages,
    temperature: args.temperature ?? 0.3,
    // Reserve headroom for reasoning tokens so the final answer is not truncated.
    max_tokens: resolvedMaxTokens,
    stream: false,
  })
  const body = Buffer.from(payload, 'utf-8')
  const transport = url.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
    }
    if (CONFIG.coachApiKey) {
      headers.Authorization = `Bearer ${CONFIG.coachApiKey}`
    }
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers,
        timeout: CONFIG.coachTimeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`外部教练模型 HTTP ${res.statusCode}: ${text.slice(0, 300)}`))
            return
          }
          try {
            const parsed = JSON.parse(text) as {
              model?: string
              choices?: Array<{
                finish_reason?: string
                message?: { content?: string; reasoning_content?: string }
              }>
              usage?: {
                prompt_tokens?: number
                completion_tokens?: number
                completion_tokens_details?: { reasoning_tokens?: number }
              }
            }
            const choice = parsed.choices?.[0]
            const msg = choice?.message
            const content = msg?.content || ''
            const finishReason = choice?.finish_reason
            const truncated = isLlmResponseTruncated({
              finishReason,
              completionTokens: parsed.usage?.completion_tokens ?? null,
              maxTokens: resolvedMaxTokens,
            })
            if (truncated) {
              recordLlmTruncationEvent({
                callSite: args.callSite || 'external_coach',
                provider: 'external_coach',
                model: parsed.model || CONFIG.coachModel,
                matchId: args.matchId ?? null,
                turnNumber: args.turnNumber ?? null,
                maxTokens: resolvedMaxTokens,
                reasoningEffort: args.reasoningEffort || '',
                reasoningBudgetTokens: args.reasoningBudgetTokens ?? null,
                promptTokens: parsed.usage?.prompt_tokens ?? null,
                completionTokens: parsed.usage?.completion_tokens ?? null,
                reasoningTokens: parsed.usage?.completion_tokens_details?.reasoning_tokens ?? null,
                contentLength: content.length,
                finishReason: finishReason || 'length',
                parseFailed: content.trim().length === 0,
                detail: '外部教练模型输出触达 max_tokens 发生截断',
              })
            }
            resolve({
              content,
              // Do not propagate chain-of-thought reasoning back to callers or logs.
              reasoning: '',
              elapsed_ms: Date.now() - started,
              provider: 'external_coach',
              finish_reason: finishReason,
              truncated,
            })
          } catch (err) {
            reject(new Error(`外部教练模型返回解析失败: ${err instanceof Error ? err.message : String(err)}`))
          }
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('外部教练模型请求超时'))
    })
    req.on('error', (err) => reject(err))
    req.write(body)
    req.end()
  })
}

async function runCoachCompletionOnce(args: CoachCompletionArgs): Promise<CoachCompletionResult> {
  if (CONFIG.coachBaseUrl) {
    return callExternalCoach(args)
  }
  const local = await streamLocalChatCompletion({
    messages: args.messages,
    maxTokens: args.maxTokens ?? 32768,
    temperature: args.temperature ?? 0.4,
    topP: 0.9,
    topK: 20,
    presencePenalty: 0.4,
    reasoningEffort: args.reasoningEffort ?? 'high',
    reasoningBudgetTokens: args.reasoningBudgetTokens ?? 16384,
    priority: args.priority ?? 'background',
    callSite: args.callSite || 'local_coach',
    matchId: args.matchId,
    turnNumber: args.turnNumber,
  })
  return {
    content: local.content,
    reasoning: local.reasoning,
    elapsed_ms: local.elapsed_ms,
    provider: 'local',
    finish_reason: local.finish_reason,
    truncated: local.truncated,
  }
}

/** Never consume a partial structured coach result. A bounded retry can resume in a later learning window. */
export async function runCoachCompletion(args: CoachCompletionArgs): Promise<CoachCompletionResult> {
  const result = await runCoachCompletionOnce(args)
  if (!result.truncated) return result
  const retry = await runCoachCompletionOnce({ ...args,
    maxTokens: Math.min(65536, Math.max(32768, (args.maxTokens ?? 32768) * 2)),
    reasoningBudgetTokens: Math.min(16384, args.reasoningBudgetTokens ?? 8192),
    messages: [...args.messages, { role: 'user', content: '上次输出未完整结束。请直接返回完整简洁的 JSON，避免重复解释。' }],
  })
  if (retry.truncated) throw new Error('教练模型两次输出均未完整结束，保留学习任务待重试')
  return { ...retry, elapsed_ms: result.elapsed_ms + retry.elapsed_ms }
}
