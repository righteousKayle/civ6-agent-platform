import { ChevronRight, ShieldAlert, Sparkles } from 'lucide-react'
import { ACTION_MODE_LABEL, TURN_STATUS_LABEL } from '../../content'
import { formatContextPct, formatDurationMs, formatTokenCount } from '../../lib/chart'
import type { MatchTurn, TurnContextUsage } from '../../types'
import { TurnTrendsPanel } from './TurnTrendsPanel'

interface TurnListTabProps {
  turns: MatchTurn[]
  compactRows: boolean
  onSelectTurn: (turnNumber: number) => void
}

export function TurnListTab({ turns, compactRows, onSelectTurn }: TurnListTabProps) {
  return (
    <div className="space-y-5">
      {turns.length >= 2 && (
        <TurnTrendsPanel turns={turns} onSelectTurn={onSelectTurn} />
      )}

      <div className="overflow-hidden rounded-[16px] border border-line bg-panel">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div>
            <h3 className="font-display text-[15px] font-semibold text-text">回合运行记录</h3>
            <p className="text-[12px] text-muted">每行代表一个回合，点击任意行进入资源属性与思考链路详情</p>
          </div>
          <span className="font-mono text-[12px] text-muted num">共 {turns.length} 个回合</span>
        </div>

        {turns.length === 0 ? (
          <div className="px-5 py-10 text-center text-[13px] text-muted">
            该对局暂无已记录回合数据。
          </div>
        ) : (
          <div>
            {turns.map((t, idx) => {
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
                    <span className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-muted num">
                      思考 {formatDurationMs(t.thinking_duration_ms)}
                    </span>
                    {(() => {
                      const usage = t.context_usage_json as Partial<TurnContextUsage> | undefined
                      if (!usage || !usage.total_tokens || usage.total_tokens <= 0) return null
                      const peak = usage.last_total_tokens || usage.total_tokens
                      const pct = usage.context_window ? formatContextPct(peak, usage.context_window) : ''
                      const title = [
                        `模型上下文用量（${usage.calls || 1} 次调用）`,
                        `输入 ${usage.prompt_tokens?.toLocaleString() ?? 0} tokens${usage.cached_tokens ? `（缓存命中 ${usage.cached_tokens.toLocaleString()}）` : ''}`,
                        `输出 ${usage.completion_tokens?.toLocaleString() ?? 0} tokens${usage.reasoning_tokens ? `（推理 ${usage.reasoning_tokens.toLocaleString()}）` : ''}`,
                        usage.context_window
                          ? `单次峰值 ${peak.toLocaleString()} / ${usage.context_window.toLocaleString()}${pct ? ` (${pct})` : ''}`
                          : `累计 ${usage.total_tokens.toLocaleString()} tokens`,
                      ].join('\n')
                      return (
                        <span
                          title={title}
                          className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-muted num"
                        >
                          上下文 {formatTokenCount(peak)}
                          {usage.context_window ? `/${formatTokenCount(usage.context_window)}` : ''}
                          {pct ? ` (${pct})` : ''}
                        </span>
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
        )}
      </div>
    </div>
  )
}
