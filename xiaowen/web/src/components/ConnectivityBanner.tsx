import {
  BrainCircuit,
  Database,
  Loader2,
  Monitor,
  RefreshCw,
  TriangleAlert,
  X,
} from 'lucide-react'
import type { Health, State } from '../api'

interface ConnectivityBannerProps {
  health?: Health
  state?: State
  busy: boolean
  checking: boolean
  error: string
  onDismissError: () => void
  onRefresh: () => void
}

export function ConnectivityBanner({
  health,
  state,
  busy,
  checking,
  error,
  onDismissError,
  onRefresh,
}: ConnectivityBannerProps) {
  const collector = health?.collector
  const game = health?.game
  const coach = health?.coach
  const scopeCount = game?.choices ? Object.keys(game.choices).length : 0

  const services = [
    {
      icon: Database,
      name: '日志采集',
      ok: Boolean(collector?.connected),
      label: collector?.connected ? `第 ${collector.turn ?? '—'} 回合` : '离线',
      sub: undefined,
    },
    {
      icon: Monitor,
      name: 'FireTuner',
      ok: Boolean(game?.ready),
      label: game?.ready ? `可读取局面${scopeCount ? ` · ${scopeCount} 类可选` : ''}` : '连接中断',
      sub: !game?.ready && game?.detail ? game.detail : undefined,
    },
    {
      icon: BrainCircuit,
      name: 'Qwen 35B',
      ok: Boolean(coach?.ready),
      label: coach?.ready ? '已加载' : '未启动',
      sub: coach?.ready && coach.model ? coach.model : undefined,
    },
  ]

  return (
    <div className="space-y-2.5">
      {/* Unified Service Connectivity Bar */}
      <section
        aria-label="本机服务连接状态"
        className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-line bg-panel px-4 py-3"
      >
        <div className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-3 sm:divide-x sm:divide-line">
          {services.map((svc, idx) => {
            const Icon = svc.icon
            return (
              <div
                key={svc.name}
                className={`flex min-w-0 items-center justify-between gap-2.5 ${
                  idx > 0 ? 'sm:pl-4' : ''
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] ${
                      !health
                        ? 'bg-raised text-muted'
                        : svc.ok
                          ? 'bg-[rgba(198,255,61,0.10)] text-lime'
                          : 'bg-[rgba(255,181,71,0.10)] text-amber'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-text">{svc.name}</span>
                      {svc.sub && svc.ok && (
                        <span className="hidden xl:inline truncate font-mono text-[11px] text-faint">
                          {svc.sub}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                    !health
                      ? 'bg-raised text-muted'
                      : svc.ok
                        ? 'bg-[rgba(198,255,61,0.10)] text-lime'
                        : 'bg-[rgba(255,181,71,0.10)] text-amber'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      !health
                        ? 'bg-faint'
                        : svc.ok
                          ? 'bg-lime animate-pulse-ring'
                          : 'bg-amber'
                    }`}
                  />
                  {health ? svc.label : '检测中'}
                </span>
              </div>
            )
          })}
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={checking}
          title="重新检测服务"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] border border-line bg-ink px-2.5 text-[12px] font-medium text-muted transition-colors hover:border-line-strong hover:text-text disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${checking ? 'animate-spin text-lime' : ''}`}
            strokeWidth={1.75}
          />
          重新检测
        </button>
      </section>

      {/* Active Task / Training Banner */}
      {(busy || state?.job) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.05)] px-4 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-raised text-lime">
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] font-semibold text-lime">
                  小文 · {state?.job ? '行为克隆训练中' : '正在执行操作'}
                </span>
                {state?.job && (
                  <span className="rounded-full bg-raised px-2 py-0.5 font-mono text-[11px] text-text num">
                    {state.job.steps} 步
                  </span>
                )}
              </div>
              <p className="text-[12px] text-muted">
                {state?.job
                  ? `后台正在训练候选 ${state.job.name}（教学库：${state.job.book}），页面将自动轮询进度…`
                  : '请稍候，正在等待本机服务返回结果…'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Error Alert Banner */}
      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[rgba(255,181,71,0.45)] bg-[rgba(255,181,71,0.06)] px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-[rgba(255,181,71,0.16)] text-amber">
              <TriangleAlert className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <p className="min-w-0 break-words text-[13px] text-amber">{error}</p>
          </div>
          <button
            type="button"
            onClick={onDismissError}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[8px] border border-[rgba(255,181,71,0.35)] bg-ink/70 px-2.5 text-[12px] font-medium text-amber transition-colors hover:bg-[rgba(255,181,71,0.14)]"
          >
            <X className="h-3.5 w-3.5" />
            关闭
          </button>
        </div>
      )}
    </div>
  )
}
