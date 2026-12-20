import { pool, queryAll, queryOne } from '../db.js'

export interface LlmTruncationEventInput {
  callSite: string
  eventKind?: 'output' | 'reasoning_budget' | 'incomplete_stream' | 'runaway_output'
  provider?: 'local' | 'external_coach'
  model?: string
  matchId?: string | null
  turnNumber?: number | null
  maxTokens: number
  reasoningEffort?: string
  reasoningBudgetTokens?: number | null
  promptTokens?: number | null
  completionTokens?: number | null
  reasoningTokens?: number | null
  contentLength: number
  finishReason?: string
  parseFailed?: boolean
  detail?: string
}

export interface LlmTruncationRecord {
  id: number
  event_kind: string
  call_site: string
  provider: string
  model: string
  match_id: string | null
  turn_number: number | null
  max_tokens: number
  reasoning_effort: string
  reasoning_budget_tokens: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  reasoning_tokens: number | null
  content_length: number
  finish_reason: string
  parse_failed: boolean
  detail: string
  created_at: string
}

export interface LlmTruncationSummary {
  last24h: number
  last7d: number
  total: number
  budgetHits7d: number
  recent: LlmTruncationRecord[]
}

export interface MatchLlmTruncationSummary {
  matchId: string
  total: number
  budgetHits: number
  recent: LlmTruncationRecord[]
}

/**
 * Pure detector for output truncation across OpenAI-compatible & local reasoning backends.
 */
export function isLlmResponseTruncated(args: {
  finishReason?: string | null
  completionTokens?: number | null
  maxTokens: number
}): boolean {
  const reason = (args.finishReason || '').trim().toLowerCase()
  if (reason === 'length' || reason === 'max_tokens') return true
  if (
    typeof args.completionTokens === 'number' &&
    Number.isFinite(args.completionTokens) &&
    args.maxTokens > 0 &&
    args.completionTokens >= args.maxTokens
  ) {
    return true
  }
  return false
}

type TestRecorder = ((ev: LlmTruncationEventInput) => void) | null
let testRecorder: TestRecorder = null

export function setTruncationRecorderForTest(fn: TestRecorder): void {
  testRecorder = fn
}

/**
 * Logs and persists a truncation event without throwing or blocking live gameplay.
 */
export function recordLlmTruncationEvent(ev: LlmTruncationEventInput): void {
  const summary =
    `[llm-audit] kind=${ev.eventKind ?? 'output'} site=${ev.callSite} provider=${ev.provider ?? 'local'} model=${ev.model || 'unknown'} ` +
    `finish=${ev.finishReason || 'unknown'} max_tokens=${ev.maxTokens} effort=${ev.reasoningEffort || '-'} ` +
    `prompt=${ev.promptTokens ?? '?'} comp=${ev.completionTokens ?? '?'} reason=${ev.reasoningTokens ?? '?'} ` +
    `content_len=${ev.contentLength} parse_failed=${Boolean(ev.parseFailed)}` +
    (ev.matchId ? ` match=${ev.matchId}` : '') +
    (ev.turnNumber != null ? ` T${ev.turnNumber}` : '') +
    (ev.detail ? ` detail=${ev.detail}` : '')

  console.warn(summary)

  if (testRecorder) {
    testRecorder(ev)
    return
  }

  void pool
    .query(
      `INSERT INTO llm_truncation_events (
         call_site, provider, model, match_id, turn_number, max_tokens,
         reasoning_effort, reasoning_budget_tokens, prompt_tokens, completion_tokens,
         reasoning_tokens, content_length, finish_reason, parse_failed, detail, event_kind
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        ev.callSite,
        ev.provider ?? 'local',
        ev.model || '',
        ev.matchId ?? null,
        ev.turnNumber ?? null,
        Math.max(0, Math.round(ev.maxTokens || 0)),
        ev.reasoningEffort || '',
        ev.reasoningBudgetTokens != null ? Math.round(ev.reasoningBudgetTokens) : null,
        ev.promptTokens != null ? Math.round(ev.promptTokens) : null,
        ev.completionTokens != null ? Math.round(ev.completionTokens) : null,
        ev.reasoningTokens != null ? Math.round(ev.reasoningTokens) : null,
        Math.max(0, Math.round(ev.contentLength || 0)),
        ev.finishReason || '',
        Boolean(ev.parseFailed),
        (ev.detail || '').slice(0, 400),
        ev.eventKind ?? 'output',
      ],
    )
    .catch((err) => {
      // Never crash or block decision loops if DB is unavailable (e.g. offline tests)
      if (process.env.NODE_ENV !== 'test') {
        console.warn('[llm-truncation] failed to persist event:', err instanceof Error ? err.message : String(err))
      }
    })
}

export async function getLlmTruncationSummary(limit = 20): Promise<LlmTruncationSummary> {
  const counts = await queryOne<{ last_24h: string; last_7d: string; total: string; budget_hits_7d: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE event_kind <> 'reasoning_budget' AND created_at >= NOW() - INTERVAL '24 hours') AS last_24h,
       COUNT(*) FILTER (WHERE event_kind <> 'reasoning_budget' AND created_at >= NOW() - INTERVAL '7 days') AS last_7d,
       COUNT(*) FILTER (WHERE event_kind <> 'reasoning_budget') AS total,
       COUNT(*) FILTER (WHERE event_kind = 'reasoning_budget' AND created_at >= NOW() - INTERVAL '7 days') AS budget_hits_7d
     FROM llm_truncation_events`,
  )
  const recent = await queryAll<LlmTruncationRecord>(
    `SELECT * FROM llm_truncation_events ORDER BY created_at DESC, id DESC LIMIT $1`,
    [Math.max(1, Math.min(100, limit))],
  )
  return {
    last24h: Number(counts?.last_24h ?? 0),
    last7d: Number(counts?.last_7d ?? 0),
    total: Number(counts?.total ?? 0),
    budgetHits7d: Number(counts?.budget_hits_7d ?? 0),
    recent,
  }
}

export async function getMatchLlmTruncationSummary(
  matchId: string,
  limit = 100,
): Promise<MatchLlmTruncationSummary> {
  const counts = await queryOne<{ total: string; budget_hits: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE event_kind <> 'reasoning_budget') AS total,
       COUNT(*) FILTER (WHERE event_kind = 'reasoning_budget') AS budget_hits
     FROM llm_truncation_events
     WHERE match_id = $1`,
    [matchId],
  )
  const recent = await queryAll<LlmTruncationRecord>(
    `SELECT * FROM llm_truncation_events
     WHERE match_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [matchId, Math.max(1, Math.min(200, limit))],
  )
  return {
    matchId,
    total: Number(counts?.total ?? 0),
    budgetHits: Number(counts?.budget_hits ?? 0),
    recent,
  }
}
