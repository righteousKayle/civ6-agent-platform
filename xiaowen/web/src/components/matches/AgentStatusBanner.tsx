import { Loader2, Pause, Play, Sparkles, TriangleAlert } from 'lucide-react'
import type { AgentRuntimeStatus } from '../../types'

interface AgentStatusBannerProps {
  status: AgentRuntimeStatus | null
  onStartLoop: () => Promise<void>
  onPauseLoop: () => Promise<void>
  onSwitchMode?: (mode: 'auto' | 'manual' | 'advise_only') => Promise<void>
}

export function AgentStatusBanner({
  status,
  onStartLoop,
  onPauseLoop,
  onSwitchMode,
}: AgentStatusBannerProps) {
  if (!status) return null

  const isRunning = status.running
  const isWaiting = status.phase === 'waiting_human'
  const isError = status.phase === 'error' || Boolean(status.lastError)
  const isPaused = status.phase === 'paused'

  const borderClass = isError
    ? 'border-[rgba(255,181,71,0.45)] bg-[rgba(255,181,71,0.06)]'
    : isRunning || isWaiting
    ? 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.05)]'
    : 'border-line bg-panel'

  const phaseLabel: Record<AgentRuntimeStatus['phase'], string> = {
    idle: '待命',
    observing: '观测实机',
    thinking: '深度思考中',
    waiting_human: '等待确认',
    executing: '执行动作中',
    paused: '已暂停',
    finished: '已完结',
    error: '运行异常',
  }

  const modeOpts: Array<{ id: 'manual' | 'auto' | 'advise_only'; label: string }> = [
    { id: 'manual', label: '手动' },
    { id: 'auto', label: '自动' },
    { id: 'advise_only', label: '仅提示' },
  ]

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 rounded-[14px] border px-4 py-3 ${borderClass}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] ${
            isError ? 'bg-[rgba(255,181,71,0.16)] text-amber' : 'bg-raised text-lime'
          }`}
        >
          {isRunning ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : isError ? (
            <TriangleAlert className="h-4 w-4" />
          ) : (
            <Sparkles className="h-4 w-4" />
          )}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] font-semibold text-lime">
              小文 · {phaseLabel[status.phase]}
            </span>
            <span className="font-mono text-[11px] text-faint">T{status.turnNumber}</span>
          </div>
          <p className="truncate text-[12px] text-text/90">{status.phaseDetail}</p>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {onSwitchMode && (
          <div
            role="radiogroup"
            aria-label="快捷切换执行模式"
            className="inline-flex items-center rounded-[9px] border border-line bg-ink p-0.5"
          >
            {modeOpts.map((opt) => {
              const active = status.actionMode === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onSwitchMode(opt.id)}
                  className={`h-7 rounded-[7px] px-2.5 text-[11px] font-semibold transition-colors ${
                    active ? 'bg-lime text-ink' : 'text-muted hover:text-text'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        )}

        {isRunning ? (
          <button
            type="button"
            onClick={() => onPauseLoop()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-line-strong bg-raised px-3 text-[12px] text-amber hover:border-amber"
          >
            <Pause className="h-3.5 w-3.5" />
            暂停
          </button>
        ) : isPaused || status.phase === 'idle' || isError ? (
          <button
            type="button"
            onClick={() => onStartLoop()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-lime px-3 text-[12px] font-semibold text-ink hover:opacity-90"
          >
            <Play className="h-3.5 w-3.5" />
            启动运行
          </button>
        ) : null}
      </div>
    </div>
  )
}
