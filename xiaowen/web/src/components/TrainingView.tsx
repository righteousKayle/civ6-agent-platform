import { useId, useState } from 'react'
import {
  Activity,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  FlaskConical,
  Gauge,
  Play,
  Sparkles,
  Target,
} from 'lucide-react'
import type { AblationReport, BenchmarkResult, Health, Model, State } from '../api'
import { buildAreaPath, buildMonotonePath, niceFloatTicks } from '../lib/chart'
import { KpiCard } from './KpiCard'
import { SegmentedControl } from './SegmentedControl'
import type { ActionFn } from './WorkspaceView'

const formatPct = (n: number) => `${(Math.round(n * 1000) / 10).toFixed(1)}%`

const formatDeltaPct = (before: number, after: number) => {
  const diff = Math.round((after - before) * 1000) / 10
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`
}

function LossCurveChart({ model }: { model: Model }) {
  const gradId = useId()
  const klGradId = useId()
  const [showLoss, setShowLoss] = useState(true)
  const [showKl, setShowKl] = useState(true)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const history = model.history
  if (!history.length) return null

  const W = 720
  const H = 240
  const padL = 52
  const padR = 56
  const padT = 22
  const padB = 30
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const baselineY = padT + plotH

  const lossVals = history.map((h) => h.loss)
  const klVals = history.map((h) => h.kl)
  const hasKl = klVals.some((v) => Number.isFinite(v) && v > 0)

  const lossRawMax = Math.max(...lossVals, 0.001)
  const lossTicks = niceFloatTicks(0, lossRawMax, 4)
  const lossMax = Math.max(lossTicks[lossTicks.length - 1] || lossRawMax, 0.0001)

  const klRawMax = Math.max(...klVals, 0.0001)
  const klTicks = niceFloatTicks(0, klRawMax, 4)
  const klMax = Math.max(klTicks[klTicks.length - 1] || klRawMax, 0.00001)

  const formatAxisTick = (v: number, axisMax: number) => {
    if (v === 0) return '0'
    if (axisMax < 0.01) return v.toFixed(4)
    if (axisMax < 0.2) return v.toFixed(3)
    if (axisMax < 2) return v.toFixed(2)
    return v.toFixed(1)
  }

  const toX = (i: number) =>
    history.length === 1
      ? padL + plotW / 2
      : padL + (i / (history.length - 1)) * plotW
  const toLossY = (v: number) => baselineY - (Math.max(0, v) / lossMax) * plotH
  const toKlY = (v: number) => baselineY - (Math.max(0, v) / klMax) * plotH

  const lossPts = history.map((h, i) => ({ x: toX(i), y: toLossY(h.loss) }))
  const klPts = history.map((h, i) => ({ x: toX(i), y: toKlY(h.kl) }))

  const lossLine = buildMonotonePath(lossPts)
  const lossArea = buildAreaPath(lossPts, baselineY)
  const klLine = buildMonotonePath(klPts)
  const klArea = buildAreaPath(klPts, baselineY)

  const stepTicks = (() => {
    const n = history.length
    if (n <= 6) return history.map((_, i) => i)
    const idxs = new Set<number>([0, n - 1])
    for (let k = 1; k <= 3; k++) {
      idxs.add(Math.round(((n - 1) * k) / 4))
    }
    return Array.from(idxs).sort((a, b) => a - b)
  })()

  const activeIdx = hoverIdx ?? history.length - 1
  const activeStep = history[activeIdx]

  return (
    <div className="space-y-3">
      {/* Legend & Live Step Readout */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowLoss((v) => !v || !showKl)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11.5px] transition-colors ${
              showLoss
                ? 'border-[rgba(198,255,61,0.40)] bg-[rgba(198,255,61,0.10)] text-lime'
                : 'border-line bg-ink text-faint hover:text-muted'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-lime" />
            <span>Loss</span>
            <span className="num">{activeStep.loss.toFixed(4)}</span>
          </button>

          {hasKl && (
            <button
              type="button"
              onClick={() => setShowKl((v) => !v || !showLoss)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11.5px] transition-colors ${
                showKl
                  ? 'border-[rgba(255,181,71,0.40)] bg-[rgba(255,181,71,0.10)] text-amber'
                  : 'border-line bg-ink text-faint hover:text-muted'
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-amber" />
              <span>KL</span>
              <span className="num">{activeStep.kl.toFixed(4)}</span>
            </button>
          )}
        </div>

        <span className="font-mono text-[11.5px] text-muted num">
          {hoverIdx !== null ? `悬停第 ${hoverIdx + 1} 步` : `最终第 ${history.length} 步`} /{' '}
          {model.steps} 步
        </span>
      </div>

      {/* SVG Dual-Axis Chart Surface (100% CSP-Safe: zero inline styles) */}
      <div className="rounded-[12px] border border-line bg-ink/80 p-3">
        <div className="mb-1 flex items-center justify-between px-1 font-mono text-[10.5px] text-faint">
          <span>左轴 · Loss 损失</span>
          {hasKl && <span>右轴 · KL 散度</span>}
        </div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-[224px] w-full select-none"
          role="img"
          aria-label="训练损失与 KL 变化曲线"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#C6FF3D" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#C6FF3D" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={klGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#FFB547" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#FFB547" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Horizontal Gridlines & Left Y Ticks (Loss) */}
          {lossTicks.map((tick) => {
            const y = toLossY(tick)
            return (
              <g key={`l-${tick}`}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="#1F2833"
                  strokeDasharray={tick === 0 ? undefined : '3 4'}
                  strokeWidth="1"
                />
                <text
                  x={padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill={showLoss ? '#8B98A8' : '#5A6675'}
                  fontSize="11"
                  fontFamily="JetBrains Mono, ui-monospace, monospace"
                >
                  {formatAxisTick(tick, lossMax)}
                </text>
              </g>
            )
          })}

          {/* Right Y Ticks (KL) */}
          {hasKl &&
            klTicks.map((tick) => {
              const y = toKlY(tick)
              return (
                <text
                  key={`r-${tick}`}
                  x={W - padR + 8}
                  y={y + 4}
                  textAnchor="start"
                  fill={showKl ? '#FFB547' : '#5A6675'}
                  fillOpacity={showKl ? '0.75' : '0.45'}
                  fontSize="10.5"
                  fontFamily="JetBrains Mono, ui-monospace, monospace"
                >
                  {formatAxisTick(tick, klMax)}
                </text>
              )
            })}

          {/* X Axis Ticks */}
          {stepTicks.map((idx) => (
            <text
              key={idx}
              x={toX(idx)}
              y={H - 8}
              textAnchor={
                idx === 0 ? 'start' : idx === history.length - 1 ? 'end' : 'middle'
              }
              fill="#5A6675"
              fontSize="11"
              fontFamily="JetBrains Mono, ui-monospace, monospace"
            >
              S{idx + 1}
            </text>
          ))}

          {/* KL Area & Spline */}
          {showKl && hasKl && history.length >= 2 && (
            <>
              <path d={klArea} fill={`url(#${klGradId})`} />
              <path
                d={klLine}
                fill="none"
                stroke="#FFB547"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          )}

          {/* Loss Area & Spline */}
          {showLoss && history.length >= 2 && (
            <>
              <path d={lossArea} fill={`url(#${gradId})`} />
              <path
                d={lossLine}
                fill="none"
                stroke="#C6FF3D"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          )}

          {/* Active Crosshair */}
          <line
            x1={toX(activeIdx)}
            y1={padT}
            x2={toX(activeIdx)}
            y2={baselineY}
            stroke="#2A3542"
            strokeDasharray="3 3"
            strokeWidth="1"
          />

          {/* Point Nodes */}
          {history.map((_, i) => {
            const isActive = i === activeIdx
            const showDot = history.length <= 24 || isActive || i === 0 || i === history.length - 1
            if (!showDot) return null
            return (
              <g key={i}>
                {showKl && hasKl && (
                  <circle
                    cx={klPts[i].x}
                    cy={klPts[i].y}
                    r={isActive ? 4.5 : 2.5}
                    fill={isActive ? '#FFB547' : '#11161D'}
                    stroke="#FFB547"
                    strokeWidth="1.75"
                  />
                )}
                {showLoss && (
                  <circle
                    cx={lossPts[i].x}
                    cy={lossPts[i].y}
                    r={isActive ? 5 : 3}
                    fill={isActive ? '#C6FF3D' : '#11161D'}
                    stroke="#C6FF3D"
                    strokeWidth="2"
                  />
                )}
              </g>
            )
          })}

          {/* Invisible Hover Hit Columns */}
          {history.map((h, i) => {
            const colW = history.length === 1 ? plotW : plotW / (history.length - 1)
            const x = Math.max(padL, toX(i) - colW / 2)
            const w = Math.min(W - padR - x, colW)
            return (
              <rect
                key={i}
                x={x}
                y={padT}
                width={Math.max(w, 6)}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
              >
                <title>
                  第 {i + 1} 步 · Loss {h.loss.toFixed(4)}
                  {hasKl ? ` · KL ${h.kl.toFixed(4)}` : ''}
                </title>
              </rect>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

export function TrainingView({
  state,
  health,
  busy,
  train,
  act,
  notify,
}: {
  state: State
  health?: Health
  busy: boolean
  train: (opts: { steps: number; parent?: string; device: 'cpu' | 'cuda'; bf16: boolean }) => void
  act: ActionFn
  notify: (text: string, tone?: 'lime' | 'amber') => void
}) {
  const [steps, setSteps] = useState(12)
  const [selection, setSelection] = useState('')
  const [parentModel, setParentModel] = useState('')
  const [device, setDevice] = useState<'cpu' | 'cuda'>('cpu')
  const [showDigest, setShowDigest] = useState(false)
  const [copied, setCopied] = useState(false)
  const [benchmark, setBenchmark] = useState<BenchmarkResult | null>(null)
  const [benchIters, setBenchIters] = useState(200)

  const cudaAvailable = Boolean(health?.compute?.cuda)
  const effectiveDevice: 'cpu' | 'cuda' = cudaAvailable ? device : 'cpu'
  const names = Object.keys(state.models)
  const active = selection && state.models[selection] ? selection : names.at(-1) || ''
  const model = active ? state.models[active] : undefined
  const ablation: AblationReport | null = state.ablation ?? null

  const usableCount = state.records.filter(
    (r) =>
      r.split === 'train' &&
      (state.synthetic ? Boolean(r.proposals.teacher) : r.receipt?.status === 'confirmed'),
  ).length

  const firstLoss = model?.history[0]?.loss
  const lastLoss = model?.history.at(-1)?.loss
  const lossDropPct =
    firstLoss && lastLoss !== undefined && firstLoss > 0
      ? Math.round(((firstLoss - lastLoss) / firstLoss) * 1000) / 10
      : null

  const copyDigest = async () => {
    if (!model) return
    try {
      await navigator.clipboard.writeText(model.candidate_digest)
      setCopied(true)
      notify('已复制候选模型摘要')
      setTimeout(() => setCopied(false), 1600)
    } catch {
      notify('当前环境不支持剪贴板复制', 'amber')
    }
  }

  return (
    <div className="space-y-4">
      {/* Top KPI Row */}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <KpiCard
          label="可用示范"
          value={usableCount}
          unit="条"
          icon={Database}
          badge={usableCount > 0 ? '就绪' : '不足'}
          badgeTone={usableCount > 0 ? 'lime' : 'amber'}
          caption={state.synthetic ? '合成库教练标注样本' : '实机回执已确认训练示范'}
        />
        <KpiCard
          label="训练集准确率"
          value={model?.train_after ? formatPct(model.train_after.accuracy) : '—'}
          icon={Target}
          badge={
            model?.train_before && model?.train_after
              ? formatDeltaPct(model.train_before.accuracy, model.train_after.accuracy)
              : undefined
          }
          badgeTone={
            model?.train_before &&
            model?.train_after &&
            model.train_after.accuracy >= model.train_before.accuracy
              ? 'lime'
              : 'amber'
          }
          caption={
            model?.train_after
              ? `${model.train_after.count} 条样本 · NLL ${model.train_after.nll.toFixed(3)}`
              : '训练后查看拟合表现'
          }
        />
        <KpiCard
          label="留出集准确率"
          value={model?.dev_after ? formatPct(model.dev_after.accuracy) : '未测'}
          icon={Sparkles}
          badge={
            model?.dev_before && model?.dev_after
              ? formatDeltaPct(model.dev_before.accuracy, model.dev_after.accuracy)
              : undefined
          }
          badgeTone={
            model?.dev_before &&
            model?.dev_after &&
            model.dev_after.accuracy >= model.dev_before.accuracy
              ? 'lime'
              : 'amber'
          }
          caption={
            model?.dev_after
              ? `${model.dev_after.count} 条留出样本 · NLL ${model.dev_after.nll.toFixed(3)}`
              : '需在开发验证分区标注局面'
          }
        />
        <KpiCard
          label="最终训练损失"
          value={lastLoss !== undefined ? lastLoss : '—'}
          decimals={3}
          icon={Activity}
          badge={
            lossDropPct !== null
              ? `${lossDropPct >= 0 ? '↓' : '↑'}${Math.abs(lossDropPct).toFixed(1)}%`
              : undefined
          }
          badgeTone={lossDropPct !== null && lossDropPct >= 0 ? 'lime' : 'amber'}
          caption={
            firstLoss !== undefined ? `初始 ${firstLoss.toFixed(3)} · ${model?.steps} 步` : '暂无训练曲线'
          }
          sparkData={model?.history.map((h) => h.loss)}
        />
      </div>

      {/* Main Two-Column Grid */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.55fr)_360px]">
        {/* Left: Training Curves & Evaluation Breakdown */}
        <section className="rounded-[16px] border border-line bg-panel p-5 space-y-5">
          {model ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="font-display text-[17px] font-semibold tracking-tight text-text">
                    模仿学习 · 训练损失曲线
                  </h2>
                  <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-[11px] text-text">
                    {active}
                  </span>
                </div>
                <span className="rounded-full border border-[rgba(198,255,61,0.30)] bg-[rgba(198,255,61,0.08)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-lime num">
                  {model.steps} 次更新
                </span>
              </div>

              <LossCurveChart model={model} />

              {/* Before / After Comparison Table */}
              <div className="overflow-x-auto rounded-[12px] border border-line bg-ink/50">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-[11.5px] font-medium uppercase tracking-wider text-faint">
                      <th className="px-4 py-3">动作预测集</th>
                      <th className="px-4 py-3">样本</th>
                      <th className="px-4 py-3">初始准确率</th>
                      <th className="px-4 py-3">训练后</th>
                      <th className="px-4 py-3">增益 Δ</th>
                      <th className="px-4 py-3 text-right">训练后 NLL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {(
                      [
                        ['训练集', model.train_before, model.train_after],
                        ['留出集', model.dev_before, model.dev_after],
                      ] as const
                    ).map(([name, before, after]) => {
                      const improved =
                        before && after ? after.accuracy >= before.accuracy : null
                      return (
                        <tr key={name} className="transition-colors hover:bg-raised/40">
                          <td className="px-4 py-3 font-medium text-text">{name}</td>
                          <td className="px-4 py-3 font-mono text-muted num">
                            {before?.count ?? '—'}
                          </td>
                          <td className="px-4 py-3 font-mono text-muted num">
                            {before ? formatPct(before.accuracy) : '未测'}
                          </td>
                          <td className="px-4 py-3 font-mono font-semibold text-text num">
                            {after ? formatPct(after.accuracy) : '未测'}
                          </td>
                          <td className="px-4 py-3">
                            {before && after ? (
                              <span
                                className={`inline-flex rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium num ${
                                  improved
                                    ? 'border-[rgba(198,255,61,0.32)] bg-[rgba(198,255,61,0.10)] text-lime'
                                    : 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.10)] text-amber'
                                }`}
                              >
                                {formatDeltaPct(before.accuracy, after.accuracy)}
                              </span>
                            ) : (
                              <span className="font-mono text-faint">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-muted num">
                            {after ? after.nll.toFixed(3) : '—'}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Digest & Raw Step History */}
              <div className="rounded-[12px] border border-line bg-ink/60">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => setShowDigest((v) => !v)}
                    className="flex items-center gap-2 text-[13px] font-medium text-text hover:text-lime transition-colors"
                  >
                    {showDigest ? (
                      <ChevronDown className="h-4 w-4 text-lime" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-muted" />
                    )}
                    <span>模型摘要与逐步指标</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyDigest()}
                    className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-line bg-panel px-2.5 font-mono text-[11px] text-muted transition-colors hover:border-line-strong hover:text-text"
                  >
                    {copied ? (
                      <Check className="h-3 w-3 text-lime" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{model.candidate_digest.slice(0, 12)}…</span>
                  </button>
                </div>
                {showDigest && (
                  <div className="border-t border-line p-3 space-y-2">
                    <div className="rounded-[8px] border border-line bg-panel px-3 py-2 font-mono text-[11px] text-lime break-all">
                      SHA-256 · {model.candidate_digest}
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-[8px] bg-ink p-3 font-mono text-[11.5px] leading-relaxed text-text/90">
                      {JSON.stringify(model.history, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex min-h-[340px] flex-col items-center justify-center gap-3 py-10 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-line bg-raised text-lime">
                <ChartNoAxesCombined className="h-5 w-5" strokeWidth={1.75} />
              </div>
              <div className="space-y-1">
                <h3 className="text-[15px] font-semibold text-text">等待第一版学生模型</h3>
                <p className="max-w-[320px] text-[12.5px] leading-relaxed text-muted">
                  在右侧启动行为克隆训练后，这里会展示逐轮训练损失、KL 散度曲线与留出集准确率变化。
                </p>
              </div>
            </div>
          )}
        </section>

        {/* Right: Behavior Cloning Controls & Version Picker */}
        <div className="space-y-4">
          <section className="rounded-[16px] border border-line bg-panel p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
                  <Cpu className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div>
                  <h2 className="font-display text-[16px] font-semibold text-text">行为克隆</h2>
                  <p className="text-[12px] text-muted">持久 AdamW · 支持父权重续训</p>
                </div>
              </div>
              <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-[11px] text-lime">
                {effectiveDevice === 'cuda' ? 'CUDA · BF16' : 'CPU'}
              </span>
            </div>

            <div className="divide-y divide-line rounded-[12px] border border-line bg-ink/60 px-3.5 text-[13px]">
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted">可用示范</span>
                <span className="font-mono font-semibold text-text num">{usableCount} 条</span>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted">硬件环境</span>
                <span className="truncate max-w-[190px] font-mono text-[12px] text-text">
                  {cudaAvailable && effectiveDevice === 'cuda'
                    ? health?.compute?.device || 'CUDA GPU'
                    : '本机 CPU · 2 线程'}
                </span>
              </div>
            </div>

            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault()
                setSelection('')
                train({
                  steps,
                  parent: parentModel || undefined,
                  device: effectiveDevice,
                  bf16: effectiveDevice === 'cuda',
                })
              }}
            >
              {cudaAvailable && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-medium text-muted">训练设备</span>
                    {health?.coach.ready && effectiveDevice === 'cuda' && (
                      <span className="text-[11px] text-amber">Qwen 占显存时请先卸载或用 CPU</span>
                    )}
                  </div>
                  <SegmentedControl
                    size="sm"
                    fullWidth
                    ariaLabel="训练设备"
                    value={effectiveDevice}
                    onChange={setDevice}
                    options={[
                      { id: 'cpu', label: 'CPU（安全）' },
                      { id: 'cuda', label: 'CUDA BF16' },
                    ]}
                  />
                </div>
              )}

              {names.length > 0 && (
                <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                  <span>初始化方式 / 父权重续训</span>
                  <select
                    value={parentModel}
                    onChange={(e) => setParentModel(e.target.value)}
                    className="w-full rounded-[10px] border border-line bg-ink px-3 py-2 font-mono text-[12px] text-text focus:border-lime focus:outline-none"
                  >
                    <option value="" className="bg-panel text-text">
                      从零随机初始化
                    </option>
                    {[...names].reverse().map((n) => (
                      <option key={n} value={n} className="bg-panel text-text">
                        续训父版 · {n}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                <span>更新步数（1 – 100）</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  required
                  value={steps}
                  onChange={(e) => setSteps(Number(e.target.value))}
                  className="w-full rounded-[10px] border border-line bg-ink px-3 py-2 font-mono text-[13px] text-text focus:border-lime focus:outline-none num"
                />
              </label>

              <div className="grid grid-cols-4 gap-1.5">
                {[6, 12, 24, 50].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setSteps(preset)}
                    className={`h-8 rounded-[8px] border font-mono text-[12px] transition-colors num ${
                      steps === preset
                        ? 'border-lime bg-[rgba(198,255,61,0.10)] text-lime'
                        : 'border-line bg-ink text-muted hover:border-line-strong hover:text-text'
                    }`}
                  >
                    {preset} 步
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={busy || !usableCount}
                className="flex h-10 w-full items-center justify-center gap-2 rounded-[10px] bg-lime px-4 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Play className="h-4 w-4" strokeWidth={2.2} />
                {parentModel ? '基于父权重续训候选' : '训练新候选'}
              </button>
            </form>

            {!usableCount && (
              <p className="rounded-[10px] border border-[rgba(255,181,71,0.30)] bg-[rgba(255,181,71,0.06)] px-3 py-2.5 text-[12px] text-amber">
                确认至少一条实机示范后即可启动行为克隆训练。
              </p>
            )}
          </section>

          {/* Offline Diagnostics: Latency Benchmark & Plan/Memory Ablation */}
          <section className="rounded-[16px] border border-line bg-panel p-5 space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
                <Gauge className="h-4 w-4" strokeWidth={1.75} />
              </div>
              <div>
                <h3 className="font-display text-[15px] font-semibold text-text">离线诊断工具</h3>
                <p className="text-[12px] text-muted">本地推理测速与计划记忆消融</p>
              </div>
            </div>

            {active && (
              <div className="space-y-2.5 rounded-[12px] border border-line bg-ink/60 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-semibold text-text">本地前向测速 (P95)</span>
                  <div className="flex items-center gap-1">
                    {[200, 1000].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setBenchIters(n)}
                        className={`rounded-md border px-2 py-0.5 font-mono text-[11px] num ${
                          benchIters === n
                            ? 'border-lime bg-[rgba(198,255,61,0.10)] text-lime'
                            : 'border-line bg-panel text-muted'
                        }`}
                      >
                        {n} 次
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    const res = (await act('benchmark', {
                      model: active,
                      iterations: benchIters,
                      device: effectiveDevice,
                    })) as BenchmarkResult | undefined
                    if (res) setBenchmark(res)
                  }}
                  className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[8px] border border-line bg-raised text-[12px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime disabled:opacity-40"
                >
                  <Gauge className="h-3.5 w-3.5 text-lime" />
                  测试 {active} ({effectiveDevice.toUpperCase()})
                </button>
                {benchmark && (
                  <div className="space-y-2 pt-1">
                    <div className="grid grid-cols-3 gap-1.5 text-center font-mono">
                      {[
                        ['P50', `${benchmark.p50_ms.toFixed(2)}ms`],
                        ['P95', `${benchmark.p95_ms.toFixed(2)}ms`],
                        ['P99', `${benchmark.p99_ms.toFixed(2)}ms`],
                      ].map(([k, v]) => (
                        <div key={k} className="rounded-[8px] border border-line bg-panel py-1.5">
                          <div className="text-[10px] text-faint">{k}</div>
                          <div className="text-[12px] font-semibold text-text num">{v}</div>
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px]">
                      <span className="text-muted">
                        {benchmark.iterations} 次 · {benchmark.device}
                      </span>
                      <span
                        className={
                          benchmark.meets_250ms_target ? 'text-lime font-semibold' : 'text-amber'
                        }
                      >
                        {benchmark.meets_250ms_target ? '≤ 250ms 达标' : '> 250ms 超标'}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-2.5 rounded-[12px] border border-line bg-ink/60 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold text-text">计划记忆消融</span>
                <span className="rounded-full border border-line bg-panel px-2 py-0.5 font-mono text-[10px] text-muted">
                  局部模仿测试
                </span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void act('ablation', { steps: 6, device: effectiveDevice })}
                className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[8px] border border-line bg-raised text-[12px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime disabled:opacity-40"
              >
                <FlaskConical className="h-3.5 w-3.5 text-lime" />
                对比 with_plan vs without_plan
              </button>
              {ablation && (
                <div className="space-y-1.5 pt-1 font-mono text-[11.5px]">
                  <div className="flex items-center justify-between">
                    <span className="text-muted">留出 NLL 差 (有 − 无)</span>
                    <span
                      className={`font-semibold num ${
                        ablation.mean_nll_delta <= 0 ? 'text-lime' : 'text-amber'
                      }`}
                    >
                      {ablation.mean_nll_delta >= 0 ? '+' : ''}
                      {ablation.mean_nll_delta.toFixed(4)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-muted">
                    <span>有计划留出准确率</span>
                    <span className="text-text num">
                      {ablation.variants.with_plan.dev_after
                        ? formatPct(ablation.variants.with_plan.dev_after.accuracy)
                        : '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-muted">
                    <span>无计划留出准确率</span>
                    <span className="text-text num">
                      {ablation.variants.without_plan.dev_after
                        ? formatPct(ablation.variants.without_plan.dev_after.accuracy)
                        : '—'}
                    </span>
                  </div>
                  <p className="text-[11px] font-sans text-faint">
                    {ablation.held_out_maps} 张留出地图族 · 仅局部模仿对比，不可推断实机胜率
                  </p>
                </div>
              )}
            </div>
          </section>

          {/* Candidate Version List */}
          {names.length > 0 && (
            <section className="rounded-[16px] border border-line bg-panel p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[14px] font-semibold text-text">候选版本</h3>
                <span className="font-mono text-[11px] text-muted num">{names.length} 个</span>
              </div>
              <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                {[...names].reverse().map((name) => {
                  const m = state.models[name]
                  const isActive = name === active
                  const headlineAcc = m.dev_after ?? m.train_after
                  return (
                    <button
                      key={name}
                      type="button"
                      onClick={() => setSelection(name)}
                      className={`flex w-full items-center justify-between gap-2 rounded-[10px] border px-3 py-2.5 text-left transition-colors ${
                        isActive
                          ? 'border-lime/60 bg-[rgba(198,255,61,0.06)]'
                          : 'border-line bg-ink/50 hover:border-line-strong hover:bg-raised/60'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[12.5px] font-semibold text-text">
                          {name}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-muted num">
                          {m.steps} 步 · Loss {m.history.at(-1)?.loss.toFixed(3) ?? '—'}
                        </div>
                      </div>
                      {headlineAcc && (
                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium num ${
                            isActive
                              ? 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.12)] text-lime'
                              : 'border-line bg-raised text-muted'
                          }`}
                        >
                          {formatPct(headlineAcc.accuracy)}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
