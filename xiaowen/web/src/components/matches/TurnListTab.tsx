import { useEffect, useMemo, useState } from 'react'
import { ArrowDownUp, ChevronDown, ChevronRight, ChevronUp, Compass, ShieldAlert, Sparkles } from 'lucide-react'
import { ACTION_MODE_LABEL, TURN_STATUS_LABEL } from '../../content'
import { formatContextPct, formatDurationMs, formatTokenCount } from '../../lib/chart'
import type { MatchLlmTruncationSummary, MatchTurn, TurnContextUsage } from '../../types'
import { Pagination } from '../Pagination'
import { TurnTrendsPanel } from './TurnTrendsPanel'

interface TurnListTabProps {
  turns: MatchTurn[]
  truncations?: MatchLlmTruncationSummary
  compactRows: boolean
  onSelectTurn: (turnNumber: number) => void
}

export function TurnListTab({ turns, truncations, compactRows, onSelectTurn }: TurnListTabProps) {
  const [trendsCollapsed, setTrendsCollapsed] = useState(false)
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [onlyAlert, setOnlyAlert] = useState(false)
  const [jumpTurn, setJumpTurn] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(compactRows ? 30 : 15)

  useEffect(() => {
    setPage(1)
  }, [onlyAlert, sortOrder, pageSize])

  const filteredTurns = useMemo(() => {
    const base = onlyAlert
      ? turns.filter((t) => t.hostile_alert_level === 'high' || t.hostile_alert_level === 'elevated')
      : turns
    return [...base].sort((a, b) =>
      sortOrder === 'desc' ? b.turn_number - a.turn_number : a.turn_number - b.turn_number
    )
  }, [turns, onlyAlert, sortOrder])

  const totalPages = Math.max(1, Math.ceil(filteredTurns.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pagedTurns = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filteredTurns.slice(start, start + pageSize)
  }, [filteredTurns, safePage, pageSize])

  const handleJumpTurn = (e: React.FormEvent) => {
    e.preventDefault()
    const num = Number(jumpTurn.trim().replace(/^t/i, ''))
    if (!Number.isFinite(num)) return
    const idx = filteredTurns.findIndex((t) => t.turn_number === num)
    if (idx >= 0) {
      setPage(Math.floor(idx / pageSize) + 1)
      return
    }
    const exactInAll = turns.find((t) => t.turn_number === num)
    if (exactInAll) {
      onSelectTurn(exactInAll.turn_number)
    }
  }

  return (
    <div className="space-y-4 md:h-full md:min-h-0 md:overflow-y-auto md:pr-1">
      {turns.length >= 2 && (
        <div className="space-y-2">
          <div className="flex items-center justify-end">
            <button
              type="button"
              onClick={() => setTrendsCollapsed((v) => !v)}
              className="inline-flex items-center gap-1 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[11px] text-muted hover:border-line-strong hover:text-text"
            >
              {trendsCollapsed ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  展开趋势总览图表
                </>
              ) : (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  收起趋势总览图表
                </>
              )}
            </button>
          </div>
          {!trendsCollapsed && (
            <TurnTrendsPanel
              turns={turns}
              truncations={truncations}
              onSelectTurn={onSelectTurn}
            />
          )}
        </div>
      )}

      <div className="rounded-[16px] border border-line bg-panel">
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-t-[16px] border-b border-line bg-panel/95 px-5 py-3.5 backdrop-blur-sm">
          <div>
            <h3 className="font-display text-[15px] font-semibold text-text">回合运行记录</h3>
            <p className="text-[12px] text-muted">每行代表一个回合，点击任意行进入资源属性与思考链路详情</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[9px] border border-line bg-ink px-2.5 py-1.5 text-[11px] text-muted hover:text-text">
              <input
                type="checkbox"
                className="accent-lime"
                checked={onlyAlert}
                onChange={(e) => setOnlyAlert(e.target.checked)}
              />
              仅看敌情预警
            </label>

            <button
              type="button"
              onClick={() => setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))}
              className="inline-flex items-center gap-1.5 rounded-[9px] border border-line bg-ink px-2.5 py-1.5 text-[11px] text-muted hover:border-line-strong hover:text-text"
            >
              <ArrowDownUp className="h-3 w-3 text-lime" />
              {sortOrder === 'desc' ? '最新回合在前' : '最早回合在前'}
            </button>

            <form onSubmit={handleJumpTurn} className="flex items-center gap-1">
              <input
                value={jumpTurn}
                onChange={(e) => setJumpTurn(e.target.value)}
                placeholder="定位 T__"
                aria-label="定位回合号"
                className="w-20 rounded-[9px] border border-line bg-ink px-2 py-1.5 font-mono text-[11px] text-text placeholder:text-faint focus:border-lime focus:outline-none"
              />
              <button
                type="submit"
                disabled={!jumpTurn.trim()}
                className="rounded-[9px] border border-line bg-raised px-2.5 py-1.5 text-[11px] text-muted hover:border-lime hover:text-lime disabled:opacity-40"
              >
                定位
              </button>
            </form>

            <span className="font-mono text-[12px] text-muted num">共 {filteredTurns.length} 个回合</span>
          </div>
        </div>

        {filteredTurns.length === 0 ? (
          <div className="px-5 py-10 text-center text-[13px] text-muted">
            {turns.length === 0 ? '该对局暂无已记录回合数据。' : '当前筛选条件下没有匹配的回合记录。'}
          </div>
        ) : (
          <>
            <div>
              {pagedTurns.map((t, idx) => {
                const isHighAlert = t.hostile_alert_level === 'high' || t.hostile_alert_level === 'elevated'
                const res = t.resources_json
                const actionPreview = (t.unit_final_actions_json || [])[0]
                return (
                  <button
                    key={t.turn_number}
                    type="button"
                    onClick={() => onSelectTurn(t.turn_number)}
                    className={`group flex w-full flex-col gap-3 px-5 text-left transition-colors hover:bg-raised/70 lg:flex-row lg:items-center lg:justify-between ${
                      compactRows ? 'py-3' : 'py-4'
                    } ${idx > 0 ? 'border-t border-line' : ''}`}
                  >
                    <div className="flex min-w-0 items-start gap-3.5">
                      <div className="flex h-10 w-14 shrink-0 flex-col items-center justify-center rounded-[10px] border border-line-strong bg-raised font-mono">
                        <span className="text-[14px] font-semibold text-lime num">T{t.turn_number}</span>
                        <span className="text-[10px] text-faint">
                          {TURN_STATUS_LABEL[t.status] || t.status}
                        </span>
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-medium text-text group-hover:text-lime transition-colors">
                            {t.summary}
                          </span>
                          {t.strategic_phase_name && (
                            <span
                              title={t.strategic_grand_thesis || t.strategic_phase_name}
                              className="inline-flex items-center gap-1 rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2 py-0.5 text-[10.5px] font-medium text-lime"
                            >
                              <Compass className="h-2.5 w-2.5 shrink-0" />
                              v{t.strategic_plan_version ?? 1} · {t.strategic_phase_name}
                            </span>
                          )}
                          {isHighAlert && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[rgba(255,181,71,0.14)] px-2 py-0.5 font-mono text-[11px] text-amber">
                              <ShieldAlert className="h-3 w-3" />
                              敌情预警
                            </span>
                          )}
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted num">
                          <span>金币 {res?.gold ?? 0} (+{res?.gold_per_turn ?? 0})</span>
                          <span>科研 +{res?.science_per_turn ?? 0}</span>
                          <span>文化 +{res?.culture_per_turn ?? 0}</span>
                          <span>铁 {res?.strategic?.iron ?? 0}</span>
                          {actionPreview && (
                            <span className="inline-flex items-center gap-1 text-lime">
                              <Sparkles className="h-3 w-3" />
                              首推：{actionPreview.unit_name} → {actionPreview.action_label}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2.5 text-[12px]">
                      <span className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-text num">
                        {t.unit_action_count} 个单位动作
                      </span>
                      {(t.turn_total_duration_ms ?? 0) > 0 && (
                        <span
                          title="从本回合首次观测到执行收尾的完整耗时（含多轮分步与排队）"
                          className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-[#FB923C] num"
                        >
                          总耗时 {formatDurationMs(t.turn_total_duration_ms!)}
                        </span>
                      )}
                      <span className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-muted num">
                        思考 {formatDurationMs(t.thinking_duration_ms)}
                      </span>
                      {(() => {
                        const usage = t.context_usage_json as Partial<TurnContextUsage> | undefined
                        const truncCount = t.truncation_count ?? usage?.truncated_calls ?? 0
                        const budgetHitCount = t.budget_hit_count ?? 0
                        const hasUsage = Boolean(usage && usage.total_tokens && usage.total_tokens > 0)
                        if (!hasUsage && truncCount <= 0 && budgetHitCount <= 0) return null
                        const peak = hasUsage ? (usage!.last_total_tokens || usage!.total_tokens || 0) : 0
                        const pct = hasUsage && usage!.context_window ? formatContextPct(peak, usage!.context_window) : ''
                        const title = hasUsage
                          ? [
                              `模型上下文用量（${usage!.calls || 1} 次调用）`,
                              `输入 ${usage!.prompt_tokens?.toLocaleString() ?? 0} tokens${usage!.cached_tokens ? `（缓存命中 ${usage!.cached_tokens.toLocaleString()}）` : ''}`,
                              `输出 ${usage!.completion_tokens?.toLocaleString() ?? 0} tokens${usage!.reasoning_tokens ? `（推理 ${usage!.reasoning_tokens.toLocaleString()}）` : ''}`,
                              usage!.context_window
                                ? `单次峰值 ${peak.toLocaleString()} / ${usage!.context_window.toLocaleString()}${pct ? ` (${pct})` : ''}`
                                : `累计 ${usage!.total_tokens?.toLocaleString() ?? 0} tokens`,
                            ].join('\n')
                          : ''
                        return (
                          <>
                            {hasUsage && (
                              <span
                                title={title}
                                className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-muted num"
                              >
                                上下文 {formatTokenCount(peak)}
                                {usage!.context_window ? `/${formatTokenCount(usage!.context_window)}` : ''}
                                {pct ? ` (${pct})` : ''}
                              </span>
                            )}
                            {truncCount > 0 ? (
                              <span
                                title={`本回合存在 ${truncCount} 次模型输出截断/异常（finish=${usage?.last_finish_reason || 'length'}）`}
                                className="inline-flex items-center gap-1 rounded-full border border-red-400/50 bg-red-400/15 px-2 py-0.5 font-mono text-[11px] font-medium text-red-300"
                              >
                                <ShieldAlert className="h-3 w-3" />
                                截断 ×{truncCount}
                              </span>
                            ) : null}
                            {budgetHitCount > 0 ? (
                              <span
                                title={`本回合存在 ${budgetHitCount} 次推理触达预算`}
                                className="inline-flex items-center gap-1 rounded-full border border-amber/50 bg-[rgba(255,181,71,0.14)] px-2 py-0.5 font-mono text-[11px] font-medium text-amber"
                              >
                                预算 ×{budgetHitCount}
                              </span>
                            ) : null}
                          </>
                        )
                      })()}
                      <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-[11px] text-muted">
                        {ACTION_MODE_LABEL[t.action_mode_used] || t.action_mode_used}
                      </span>
                      <ChevronRight className="h-4 w-4 text-muted group-hover:translate-x-0.5 group-hover:text-lime transition-all" />
                    </div>
                  </button>
                )
              })}
            </div>

            <div className="rounded-b-[16px] border-t border-line bg-ink/40 px-5 py-3">
              <Pagination
                page={safePage}
                pageSize={pageSize}
                totalItems={filteredTurns.length}
                onPageChange={setPage}
                onPageSizeChange={setPageSize}
                pageSizeOptions={[15, 30, 50]}
                itemLabel="个回合"
              />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
