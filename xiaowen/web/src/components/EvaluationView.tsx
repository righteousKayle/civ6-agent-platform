import { useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Scale,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react'
import type { State, Trial } from '../api'

const formatPct = (n: number) => `${(Math.round(n * 1000) / 10).toFixed(1)}%`

const MODES: Record<string, string> = {
  compare: '配对晋级',
  autonomy: '自主完赛',
  exam: '神级验收',
}

const METRIC_LABELS: Record<string, string> = {
  maps: '地图数',
  expected_games: '计划局数',
  eligible_games: '有效终局',
  wins: '候选胜局',
  parent_wins: '父版胜局',
  better: '仅候选胜',
  worse: '仅父版胜',
  net: '净提升',
  p: '单侧 p 值',
  alpha: '检验门槛',
  groups: '分组胜局',
  incomplete: '中断局',
  interventions: '人工接管',
  recoveries: '恢复次数',
}

const GATES = [
  {
    code: '01',
    mode: 'autonomy',
    title: '自主完赛',
    rule: '10 张新图全部自主完赛，无人工干预中断',
  },
  {
    code: '02',
    mode: 'compare',
    title: '配对晋级',
    rule: '胜率净增至少 5 个百分点，且单侧统计检验通过',
  },
  {
    code: '03',
    mode: 'exam',
    title: '神级验收',
    rule: '神级难度 60 局全部完赛，三组各至少 16 胜',
  },
] as const

function verdictMeta(t: Trial): { label: string; cls: string; icon: typeof CheckCircle2 } {
  if (t.pending) {
    return {
      label: '待结算',
      cls: 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.10)] text-amber',
      icon: Clock,
    }
  }
  if (!t.valid) {
    return {
      label: '无效',
      cls: 'border-[rgba(255,181,71,0.40)] bg-[rgba(255,181,71,0.12)] text-amber',
      icon: ShieldAlert,
    }
  }
  if (t.passed) {
    return {
      label: '通过',
      cls: 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.12)] text-lime',
      icon: CheckCircle2,
    }
  }
  return {
    label: '未通过',
    cls: 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.10)] text-amber',
    icon: XCircle,
  }
}

function TrialCard({ trial, defaultOpen }: { trial: Trial; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const [showRaw, setShowRaw] = useState(false)
  const verdict = verdictMeta(trial)
  const VerdictIcon = verdict.icon
  const metricEntries = trial.metrics
    ? Object.entries(METRIC_LABELS).filter(([k]) => k in trial.metrics)
    : []

  return (
    <div className="rounded-[14px] border border-line bg-ink/50 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-raised/50"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {open ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-lime" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" />
          )}
          <span className="truncate font-display text-[15px] font-semibold text-text">
            {MODES[trial.mode] || trial.mode}
          </span>
          <span className="rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-[11px] text-muted num">
            第 {trial.attempt} 次
          </span>
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold ${verdict.cls}`}
        >
          <VerdictIcon className="h-3.5 w-3.5" strokeWidth={2} />
          {verdict.label}
        </span>
      </button>

      {open && (
        <div className="border-t border-line px-4 py-4 space-y-4">
          {metricEntries.length > 0 && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {metricEntries.map(([key, label]) => {
                const raw = trial.metrics[key]
                const isNet = key === 'net'
                const numericVal = Number(raw)
                const alphaVal = Number(trial.metrics.alpha)
                const formatted = isNet
                  ? `${numericVal > 0 ? '+' : ''}${formatPct(numericVal)}`
                  : key === 'p' && Number.isFinite(numericVal)
                    ? numericVal.toFixed(4)
                    : key === 'alpha' && Number.isFinite(numericVal)
                      ? numericVal.toFixed(3)
                      : Array.isArray(raw)
                        ? raw.join(' / ')
                        : String(raw)
                const toneCls =
                  isNet && Number.isFinite(numericVal)
                    ? numericVal > 0
                      ? 'text-lime'
                      : numericVal < 0
                        ? 'text-amber'
                        : 'text-text'
                    : key === 'p' && Number.isFinite(numericVal) && Number.isFinite(alphaVal)
                      ? numericVal <= alphaVal
                        ? 'text-lime'
                        : 'text-amber'
                      : key === 'incomplete' && numericVal > 0
                        ? 'text-amber'
                        : 'text-text'

                return (
                  <div
                    key={key}
                    className="rounded-[10px] border border-line bg-panel px-3 py-2.5"
                  >
                    <div className="text-[11px] text-muted">{label}</div>
                    <div className={`mt-1 font-mono text-[16px] font-semibold num ${toneCls}`}>
                      {formatted}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {trial.reasons?.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {trial.reasons.map((reason, idx) => (
                <span
                  key={idx}
                  className="rounded-[8px] border border-line bg-raised px-2.5 py-1 text-[12px] text-muted"
                >
                  {reason}
                </span>
              ))}
            </div>
          )}

          {trial.metrics && (
            <div className="rounded-[10px] border border-line bg-panel/70">
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-[12px] font-medium text-muted hover:text-text"
              >
                <span className="flex items-center gap-1.5">
                  <Code2 className="h-3.5 w-3.5 text-lime" />
                  终局证据与判决详情
                </span>
                {showRaw ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </button>
              {showRaw && (
                <pre className="max-h-72 overflow-auto border-t border-line bg-ink p-3 font-mono text-[11.5px] leading-relaxed text-text/90">
                  {JSON.stringify(trial, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function EvaluationView({ state }: { state: State }) {
  const passedCount = state.trials.filter((t) => !t.pending && t.valid && t.passed).length
  const pendingCount = state.trials.filter((t) => t.pending).length

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.55fr)_360px]">
      {/* Left: Judge Trial Ledger */}
      <section className="rounded-[16px] border border-line bg-panel p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h2 className="font-display text-[17px] font-semibold tracking-tight text-text">
              裁判记录
            </h2>
            <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-[11px] text-muted num">
              {state.trials.length} 批
            </span>
          </div>

          {state.trials.length > 0 && (
            <div className="flex items-center gap-1.5 font-mono text-[11px]">
              <span className="rounded-full border border-[rgba(198,255,61,0.3)] bg-[rgba(198,255,61,0.08)] px-2.5 py-0.5 text-lime num">
                通过 {passedCount}
              </span>
              {pendingCount > 0 && (
                <span className="rounded-full border border-[rgba(255,181,71,0.3)] bg-[rgba(255,181,71,0.08)] px-2.5 py-0.5 text-amber num">
                  待结算 {pendingCount}
                </span>
              )}
            </div>
          )}
        </div>

        {!state.trials.length ? (
          <div className="flex min-h-[300px] flex-col items-center justify-center gap-3 py-10 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-line bg-raised text-lime">
              <Scale className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div className="space-y-1">
              <h3 className="text-[15px] font-semibold text-text">暂无评测记录</h3>
              <p className="max-w-[300px] text-[12.5px] leading-relaxed text-muted">
                正式登记与结算由独立裁判执行，完成后配对统计与终局证据会自动呈现在此。
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {state.trials.map((trial, i) => (
              <TrialCard
                key={`${trial.mode}-${trial.attempt}-${i}`}
                trial={trial}
                defaultOpen={i === 0}
              />
            ))}
          </div>
        )}
      </section>

      {/* Right: Promotion Gates */}
      <section className="rounded-[16px] border border-line bg-panel p-5 space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
            <ShieldCheck className="h-4 w-4" strokeWidth={1.75} />
          </div>
          <div>
            <h2 className="font-display text-[16px] font-semibold text-text">验收条件</h2>
            <p className="text-[12px] text-muted">独立裁判晋级门槛</p>
          </div>
        </div>

        <div className="space-y-2.5">
          {GATES.map((gate) => {
            const latest = state.trials.find((t) => t.mode === gate.mode)
            const passed = Boolean(latest && !latest.pending && latest.valid && latest.passed)
            return (
              <div
                key={gate.mode}
                className={`rounded-[12px] border p-3.5 transition-colors ${
                  passed
                    ? 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.05)]'
                    : 'border-line bg-ink/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex h-6 w-6 items-center justify-center rounded-[7px] font-mono text-[11px] font-semibold ${
                        passed ? 'bg-lime text-ink' : 'bg-raised text-lime'
                      }`}
                    >
                      {gate.code}
                    </span>
                    <strong className="text-[13.5px] font-semibold text-text">{gate.title}</strong>
                  </div>
                  {latest && (
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${verdictMeta(latest).cls}`}
                    >
                      {verdictMeta(latest).label}
                    </span>
                  )}
                </div>
                <p className="mt-2 text-[12.5px] leading-relaxed text-muted">{gate.rule}</p>
              </div>
            )
          })}
        </div>

        {state.synthetic && (
          <div className="flex items-start gap-2.5 rounded-[12px] border border-[rgba(255,181,71,0.40)] bg-[rgba(255,181,71,0.08)] p-3.5 text-[12.5px] text-amber">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
            <span>合成结果仅用于离线回归验证，无正式晋级资格。</span>
          </div>
        )}
      </section>
    </div>
  )
}
