import type {
  AgentRuntimeStatus,
  MatchConfig,
  MatchLlmTruncationSummary,
  MatchSummary,
  MatchTurn,
  OverviewResponse,
  StrategicPlanResponse,
  StrategyItem,
  WikiEntry,
} from './types'

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(path, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
    ...init,
  })
  const data = (await resp.json()) as T & { error?: string }
  if (!resp.ok) {
    throw new Error(data.error || `请求失败 (${resp.status})`)
  }
  return data
}

export const api = {
  getOverview: () => request<OverviewResponse>('/api/overview'),
  getHealth: () => request<{ status: string; model_preset: string; database: { connected: boolean; tables: Record<string, number> } }>('/api/health'),

  getMatches: (status?: 'ongoing' | 'completed') =>
    request<{ items: MatchSummary[] }>(status ? `/api/matches?status=${status}` : '/api/matches'),

  createMatch: (payload: Record<string, unknown>) =>
    request<{ item: MatchSummary }>('/api/matches', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateExperimentGroup: (matchId: string, group: string) =>
    request<{ experimentGroup: string; runIndex: number }>(
      `/api/learning/${encodeURIComponent(matchId)}/experiment-group`,
      { method: 'POST', body: JSON.stringify({ group }) },
    ),

  startLiveMatch: (payload: MatchConfig) =>
    request<{ match: MatchSummary; config: MatchConfig; turn: MatchTurn; agent_status: AgentRuntimeStatus }>('/api/matches/start-live', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteMatch: (matchId: string) =>
    request<{ deleted: boolean; id: string }>(`/api/matches/${encodeURIComponent(matchId)}`, {
      method: 'DELETE',
    }),

  deleteAllMatches: () =>
    request<{ deleted_all: boolean }>('/api/matches', {
      method: 'DELETE',
    }),

  getAgentStatus: (matchId: string) =>
    request<{ agent_status: AgentRuntimeStatus }>(`/api/matches/${encodeURIComponent(matchId)}/agent-status`),

  startAgentLoop: (matchId: string) =>
    request<{ agent_status: AgentRuntimeStatus }>(`/api/matches/${encodeURIComponent(matchId)}/agent/start`, {
      method: 'POST',
    }),

  pauseAgentLoop: (matchId: string) =>
    request<{ agent_status: AgentRuntimeStatus }>(`/api/matches/${encodeURIComponent(matchId)}/agent/pause`, {
      method: 'POST',
    }),

  syncMatchTurn: (matchId: string) =>
    request<{ turn: MatchTurn }>(`/api/matches/${encodeURIComponent(matchId)}/sync-turn`, {
      method: 'POST',
    }),

  thinkMatchTurn: (matchId: string) =>
    request<{ agent_status: AgentRuntimeStatus }>(`/api/matches/${encodeURIComponent(matchId)}/think`, {
      method: 'POST',
    }),

  chatTurn: (
    matchId: string,
    payload: { turn_number: number; message: string; mode: 'ask' | 'rethink' }
  ) =>
    request<{ mode: 'ask' | 'rethink'; turn: MatchTurn; agent_status?: AgentRuntimeStatus }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  runNextStep: (matchId: string, turnNumber: number) =>
    request<{ agent_status: AgentRuntimeStatus }>(
      `/api/matches/${encodeURIComponent(matchId)}/next-step`,
      {
        method: 'POST',
        body: JSON.stringify({ turn_number: turnNumber }),
      }
    ),

  executeUnitAction: (
    matchId: string,
    payload: {
      turn_number: number
      unit_id: number
      action_code: string
      parameters?: Record<string, unknown>
    }
  ) =>
    request<{ result: unknown; turn: MatchTurn }>(
      `/api/matches/${encodeURIComponent(matchId)}/execute-action`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getMatchDetail: (matchId: string) =>
    request<{
      match: MatchSummary
      config: MatchConfig
      turns: MatchTurn[]
      truncations?: MatchLlmTruncationSummary
    }>(`/api/matches/${encodeURIComponent(matchId)}`),

  updateMatchConfig: (matchId: string, config: Partial<MatchConfig>) =>
    request<{ config: MatchConfig; agent_status?: AgentRuntimeStatus }>(
      `/api/matches/${encodeURIComponent(matchId)}/config`,
      {
        method: 'PUT',
        body: JSON.stringify(config),
      }
    ),

  getStrategicPlan: (matchId: string, turnNumber?: number) => {
    const qs = typeof turnNumber === 'number' ? `?turn=${encodeURIComponent(String(turnNumber))}` : ''
    return request<StrategicPlanResponse>(`/api/matches/${encodeURIComponent(matchId)}/strategic-plan${qs}`)
  },

  refreshStrategicPlan: (matchId: string, userNote?: string) =>
    request<StrategicPlanResponse>(
      `/api/matches/${encodeURIComponent(matchId)}/strategic-plan/refresh`,
      {
        method: 'POST',
        body: JSON.stringify(userNote ? { user_note: userNote } : {}),
      }
    ),

  patchStrategicPlan: (
    matchId: string,
    payload: {
      plan_id?: string
      locked_by_user?: boolean
      phase_name?: string
      grand_thesis?: string
      plan_updates?: Array<Record<string, unknown>>
    }
  ) =>
    request<StrategicPlanResponse>(`/api/matches/${encodeURIComponent(matchId)}/strategic-plan`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  getTurnDetail: (matchId: string, turnNumber: number) =>
    request<{ turn: MatchTurn; turn_numbers: number[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/turns/${turnNumber}`
    ),

  getStrategies: (params?: { category?: string; scope?: string; q?: string }) => {
    const usp = new URLSearchParams()
    if (params?.category && params.category !== 'all') usp.set('category', params.category)
    if (params?.scope && params.scope !== 'all') usp.set('scope', params.scope)
    if (params?.q) usp.set('q', params.q)
    const qs = usp.toString()
    return request<{ items: StrategyItem[] }>(qs ? `/api/strategies?${qs}` : '/api/strategies')
  },

  createStrategy: (payload: Partial<StrategyItem>) =>
    request<{ item: StrategyItem }>('/api/strategies', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateStrategy: (id: string, payload: Partial<StrategyItem>) =>
    request<{ item: StrategyItem }>(`/api/strategies/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteStrategy: (id: string) =>
    request<{ deleted: boolean }>(`/api/strategies/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getWiki: (
    params?: { category?: string; q?: string; brief?: boolean; page?: number; page_size?: number },
    signal?: AbortSignal
  ) => {
    const usp = new URLSearchParams()
    if (params?.category && params.category !== 'all') usp.set('category', params.category)
    if (params?.q) usp.set('q', params.q)
    if (params?.brief) usp.set('brief', '1')
    if (params?.page !== undefined) usp.set('page', String(params.page))
    if (params?.page_size !== undefined) usp.set('page_size', String(params.page_size))
    const qs = usp.toString()
    return request<{
      items: WikiEntry[]
      total?: number
      page?: number
      page_size?: number
      categories: Array<{ category: string; count: number }>
    }>(qs ? `/api/wiki?${qs}` : '/api/wiki', { signal })
  },

  getWikiEntry: (id: number) =>
    request<{ item: WikiEntry }>(`/api/wiki/${id}`),

  syncWiki: (pullRemote = false) =>
    request<{ total: number; official_count?: number; curated_count?: number; fetched_live: boolean; live_note: string }>('/api/wiki/sync', {
      method: 'POST',
      body: JSON.stringify({ pull_remote: pullRemote }),
    }),

  createWikiEntry: (payload: Partial<WikiEntry>) =>
    request<{ item: WikiEntry }>('/api/wiki', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}
