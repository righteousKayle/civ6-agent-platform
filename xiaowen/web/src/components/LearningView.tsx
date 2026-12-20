import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, FlaskConical, Globe, Swords } from 'lucide-react'
import { request } from '../api'
import type { MatchSummary } from '../types'
import { ExperimentsPanel } from './learning/ExperimentsPanel'
import { GlobalLessonsPanel } from './learning/GlobalLessonsPanel'
import { MatchReviewPanel } from './learning/MatchReviewPanel'
import type {
  ExperimentsLearningPayload,
  GlobalLearningPayload,
  MatchLearningPayload,
  WorkerStatus,
} from './learning/types'

type LearningScope = 'global' | 'experiments' | 'match'

const SCOPE_ITEMS: Array<{
  id: LearningScope
  title: string
  subtitle: string
  icon: typeof Globe
}> = [
  {
    id: 'global',
    title: '全局经验库',
    subtitle: '跨局共用 · 正式生效 / 实验验证中 / 全对局进化日志',
    icon: Globe,
  },
  {
    id: 'experiments',
    title: '多轮实验对照',
    subtitle: '按实验组对比同档各轮国力、评分与沉淀经验',
    icon: FlaskConical,
  },
  {
    id: 'match',
    title: '单局回合复盘',
    subtitle: '按单局查看逐回合四维评分、复盘流水与暂停点',
    icon: Swords,
  },
]

export function LearningView({
  matches,
  notify,
}: {
  matches: MatchSummary[]
  notify: (text: string, tone?: 'lime' | 'amber') => void
}) {
  const [scope, setScope] = useState<LearningScope>('global')
  const [busy, setBusy] = useState('')

  // Global view state
  const [rulesetFilter, setRulesetFilter] = useState('ALL')
  const [globalData, setGlobalData] = useState<GlobalLearningPayload | null>(null)
  const [globalLoading, setGlobalLoading] = useState(false)
  const [globalError, setGlobalError] = useState('')
  const [highlightedLessonId, setHighlightedLessonId] = useState('')
  const [showTruncations, setShowTruncations] = useState(false)

  // Experiments view state
  const [selectedGroup, setSelectedGroup] = useState('')
  const [expData, setExpData] = useState<ExperimentsLearningPayload | null>(null)
  const [expLoading, setExpLoading] = useState(false)
  const [expError, setExpError] = useState('')

  // Match view state
  const [selectedMatchId, setSelectedMatchId] = useState('')
  const effectiveMatchId = selectedMatchId || matches[0]?.id || ''
  const [matchData, setMatchData] = useState<MatchLearningPayload | null>(null)
  const [matchLoading, setMatchLoading] = useState(false)
  const [matchError, setMatchError] = useState('')
  const [stopInput, setStopInput] = useState('')

  const loadGlobal = useCallback(
    async (rulesetOverride?: string, signal?: AbortSignal) => {
      const rs = rulesetOverride ?? rulesetFilter
      setGlobalLoading(true)
      try {
        const qs = rs && rs !== 'ALL' ? '?ruleset=' + encodeURIComponent(rs) : ''
        const res = await request<GlobalLearningPayload>('/api/learning/global' + qs, { signal })
        if (signal?.aborted) return
        setGlobalData(res)
        setGlobalError('')
      } catch (e) {
        if (!signal?.aborted) setGlobalError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!signal?.aborted) setGlobalLoading(false)
      }
    },
    [rulesetFilter],
  )

  const loadExperiments = useCallback(
    async (groupOverride?: string, signal?: AbortSignal) => {
      const g = groupOverride ?? selectedGroup
      setExpLoading(true)
      try {
        const qs = g ? '?group=' + encodeURIComponent(g) : ''
        const res = await request<ExperimentsLearningPayload>('/api/learning/experiments' + qs, { signal })
        if (signal?.aborted) return
        setExpData(res)
        setExpError('')
      } catch (e) {
        if (!signal?.aborted) setExpError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!signal?.aborted) setExpLoading(false)
      }
    },
    [selectedGroup],
  )

  const loadMatch = useCallback(
    async (matchIdOverride?: string, signal?: AbortSignal) => {
      const mid = matchIdOverride ?? effectiveMatchId
      if (!mid) return
      setMatchLoading(true)
      try {
        const res = await request<MatchLearningPayload>('/api/learning/' + encodeURIComponent(mid), { signal })
        if (signal?.aborted) return
        setMatchData(res)
        setStopInput(res.limit?.toString() || '')
        setMatchError('')
      } catch (e) {
        if (!signal?.aborted) setMatchError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!signal?.aborted) setMatchLoading(false)
      }
    },
    [effectiveMatchId],
  )

  // Load active scope data automatically
  useEffect(() => {
    if (scope !== 'global') return
    const c = new AbortController()
    void loadGlobal(rulesetFilter, c.signal)
    return () => c.abort()
  }, [scope, rulesetFilter, loadGlobal])

  useEffect(() => {
    if (scope !== 'experiments') return
    const c = new AbortController()
    void loadExperiments(selectedGroup, c.signal)
    return () => c.abort()
  }, [scope, selectedGroup, loadExperiments])

  useEffect(() => {
    if (scope !== 'match' || !effectiveMatchId) return
    const c = new AbortController()
    setMatchData(null)
    void loadMatch(effectiveMatchId, c.signal)
    return () => c.abort()
  }, [scope, effectiveMatchId, loadMatch])

  async function handleGlobalLessonAction(
    action: 'status' | 'edit' | 'delete' | 'gate' | 'rollback' | 'evolve',
    body: Record<string, unknown>,
  ) {
    if (busy) return
    setBusy(action)
    try {
      const res = await request<{ summary?: string }>('/api/learning/lessons/' + action, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      await loadGlobal()
      notify(res?.summary || '全局经验已更新')
    } catch (e) {
      notify(e instanceof Error ? e.message : '请求失败', 'amber')
    } finally {
      setBusy('')
    }
  }

  async function handleRunAutoCycle() {
    if (busy || !effectiveMatchId) return
    setBusy('auto-cycle')
    try {
      const res = await request<{ summary?: string }>(
        '/api/learning/' + encodeURIComponent(effectiveMatchId) + '/auto-cycle',
        {
          method: 'POST',
          body: JSON.stringify({ maxReflections: 2, maxGates: 2 }),
        },
      )
      await Promise.all([loadMatch(effectiveMatchId), loadGlobal()])
      notify(res?.summary || '本局复盘与门禁运行完成')
    } catch (e) {
      notify(e instanceof Error ? e.message : '自进化运行失败', 'amber')
    } finally {
      setBusy('')
    }
  }

  async function handleSaveLimit(stop: number | null) {
    if (busy || !effectiveMatchId) return
    setBusy('limit')
    try {
      await request('/api/learning/' + encodeURIComponent(effectiveMatchId) + '/limit', {
        method: 'POST',
        body: JSON.stringify({ stop }),
      })
      await loadMatch(effectiveMatchId)
      notify(stop === null ? '已清除本局暂停点' : `已设置本局暂停点为 T${stop}`)
    } catch (e) {
      notify(e instanceof Error ? e.message : '保存暂停点失败', 'amber')
    } finally {
      setBusy('')
    }
  }

  function jumpToLesson(lessonId: string) {
    setRulesetFilter('ALL')
    setHighlightedLessonId(lessonId)
    setScope('global')
  }

  function jumpToExperiment(group: string) {
    setSelectedGroup(group)
    setScope('experiments')
  }

  function jumpToMatch(matchId: string) {
    setSelectedMatchId(matchId)
    setScope('match')
  }

  const worker: WorkerStatus | undefined =
    (scope === 'global' ? globalData?.worker : scope === 'experiments' ? expData?.worker : matchData?.worker) ||
    globalData?.worker ||
    matchData?.worker ||
    expData?.worker

  return (
    <section className="flex flex-col gap-4 md:h-full md:min-h-0 md:overflow-hidden">
      {/* Top-Level 3-Scope Architecture Switcher */}
      <div
        role="tablist"
        aria-label="复盘与学习层级切换"
        className="shrink-0 grid grid-cols-1 gap-2.5 md:grid-cols-3"
      >
        {SCOPE_ITEMS.map((item) => {
          const Icon = item.icon
          const active = scope === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setScope(item.id)}
              className={
                'flex items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors ' +
                (active
                  ? 'border-lime bg-lime/10 text-text'
                  : 'border-line bg-panel text-muted hover:border-line-strong hover:text-text')
              }
            >
              <div
                className={
                  'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ' +
                  (active ? 'bg-lime text-ink' : 'bg-raised text-muted')
                }
              >
                <Icon className="h-4 w-4" strokeWidth={1.9} />
              </div>
              <div className="min-w-0">
                <div className={'text-sm font-semibold ' + (active ? 'text-lime' : 'text-text')}>
                  {item.title}
                </div>
                <div className="mt-0.5 text-xs text-muted">{item.subtitle}</div>
              </div>
            </button>
          )
        })}
      </div>

      {/* Subtle Unified Background Worker Bar */}
      {worker && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-ink px-3 py-2 text-xs text-muted">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={
                'inline-block h-2 w-2 rounded-full ' +
                (worker.running ? 'animate-pulse bg-lime' : worker.enabled ? 'bg-lime/70' : 'bg-muted')
              }
            />
            <span>
              {busy === 'gate'
                ? '正在执行离线门禁与盲评…'
                : `${worker.enabled ? '后台空闲巡检开启' : '自动进化关闭'} · ${worker.coachProvider}${
                    worker.running && worker.currentTask ? ' · ' + worker.currentTask : ''
                  }`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {globalData?.truncations && (
              <button
                type="button"
                onClick={() => setShowTruncations((v) => !v)}
                className={
                  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors ' +
                  (globalData.truncations.last7d > 0
                    ? 'border-amber/50 bg-[rgba(255,181,71,0.12)] text-amber hover:border-amber'
                    : 'border-line-strong bg-raised text-muted hover:text-text')
                }
              >
                {globalData.truncations.last7d > 0 && <AlertTriangle className="h-3 w-3" />}
                近 7 天截断 {globalData.truncations.last7d} 次 · 预算触达 {globalData.truncations.budgetHits7d ?? 0} 次
                {globalData.truncations.total > 0 ? `（累计 ${globalData.truncations.total}）` : ''}
              </button>
            )}
            {worker.lastSummary && <span>最近巡检：{worker.lastSummary}</span>}
            {worker.lastError && <span className="text-amber">异常：{worker.lastError}</span>}
          </div>
        </div>
      )}

      {/* Expandable LLM Truncation Audit Drawer */}
      {showTruncations && globalData?.truncations && (
        <div className="shrink-0 rounded-xl border border-amber/35 bg-panel p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-text">
              <AlertTriangle className="h-3.5 w-3.5 text-amber" />
              <span>模型输出与推理预算审计（近 24h：{globalData.truncations.last24h} · 近 7 天：{globalData.truncations.last7d} · 累计：{globalData.truncations.total}）</span>
            </div>
            <button
              type="button"
              onClick={() => setShowTruncations(false)}
              className="text-[11px] text-muted hover:text-text"
            >
              收起
            </button>
          </div>
          {globalData.truncations.recent.length === 0 ? (
            <p className="mt-2 text-muted">暂无输出截断或推理预算触达记录。</p>
          ) : (
            <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto pr-1 font-mono text-[11px]">
              {globalData.truncations.recent.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-ink/70 px-2.5 py-1.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-[rgba(255,181,71,0.16)] px-1.5 py-0.5 text-amber">
                      {ev.call_site} · {ev.event_kind === 'reasoning_budget' ? '预算触达' : ev.event_kind === 'runaway_output' ? '复读熔断' : ev.event_kind === 'incomplete_stream' ? '流异常' : '输出截断'}
                    </span>
                    <span className="text-text">{ev.model || ev.provider}</span>
                    {ev.match_id && (
                      <span className="text-muted">
                        {ev.match_id}
                        {ev.turn_number != null ? ` T${ev.turn_number}` : ''}
                      </span>
                    )}
                    <span className="text-faint">
                      max={ev.max_tokens} · comp={ev.completion_tokens ?? '?'} · reason={ev.reasoning_tokens ?? '?'} · finish={ev.finish_reason || 'length'}
                    </span>
                    {ev.detail && <span className="font-sans text-muted">{ev.detail}</span>}
                  </div>
                  <span className="text-faint">{new Date(ev.created_at).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Active Scope Panel */}
      {scope === 'global' && (
        <div className="md:flex-1 md:min-h-0 md:flex md:flex-col md:overflow-hidden">
          <GlobalLessonsPanel
            data={globalData}
            loading={globalLoading}
            error={globalError}
            busy={busy}
            rulesetFilter={rulesetFilter}
            highlightedLessonId={highlightedLessonId}
            onClearHighlight={() => setHighlightedLessonId('')}
            onChangeRuleset={(rs) => setRulesetFilter(rs)}
            onRefresh={() => loadGlobal()}
            onLessonAction={handleGlobalLessonAction}
            onOpenMatch={jumpToMatch}
            onOpenExperiment={jumpToExperiment}
            notify={notify}
          />
        </div>
      )}

      {scope !== 'global' && (
        <div className="pb-6 md:flex-1 md:min-h-0 md:overflow-y-auto md:pr-1">
          {scope === 'experiments' && (
            <ExperimentsPanel
              data={expData}
              loading={expLoading}
              error={expError}
              selectedGroup={selectedGroup}
              onSelectGroup={(g) => setSelectedGroup(g)}
              onRefresh={() => loadExperiments()}
              onOpenMatch={jumpToMatch}
              onOpenLesson={jumpToLesson}
            />
          )}

          {scope === 'match' && (
            <MatchReviewPanel
              matches={matches}
              selectedMatchId={effectiveMatchId}
              data={matchData}
              loading={matchLoading}
              error={matchError}
              busy={busy}
              stopInput={stopInput}
              onChangeStopInput={setStopInput}
              onSelectMatch={(mid) => setSelectedMatchId(mid)}
              onRefresh={() => loadMatch()}
              onRunAutoCycle={handleRunAutoCycle}
              onSaveLimit={handleSaveLimit}
              onOpenExperiment={jumpToExperiment}
              onOpenLesson={jumpToLesson}
            />
          )}
        </div>
      )}
    </section>
  )
}
