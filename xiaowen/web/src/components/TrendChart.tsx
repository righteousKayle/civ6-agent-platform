import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useElementSize } from '../hooks/useElementSize'
import { buildMonotonePath, niceTicks } from '../lib/chart'

export interface TrendSeries {
  key: string
  label: string
  color: string
  axis?: 'left' | 'right'
  kind?: 'line' | 'bar'
  dashed?: boolean
  unit?: string
  defaultVisible?: boolean
  formatValue?: (val: number) => string
  formatDelta?: (delta: number) => string
}

export interface TrendDatum {
  label: string
  values: Record<string, number>
  alertLevel?: 'high' | 'elevated' | 'normal' | string
  meta?: {
    note?: string
    tag?: string
  }
}

interface TrendChartProps {
  title?: string
  subtitle?: string
  series: TrendSeries[]
  data: TrendDatum[]
  rangeStart?: number
  rangeEnd?: number
  onRangeChange?: (start: number, end: number) => void
  showRangeBrush?: boolean
  leftAxisLabel?: string
  rightAxisLabel?: string
  height?: number
  onSelectIndex?: (globalIndex: number) => void
  renderTooltipFooter?: (globalIndex: number, datum: TrendDatum) => ReactNode
  headerExtra?: ReactNode
  statsStrip?: ReactNode
  borderless?: boolean
  focusedKeys?: string[]
  onFocusKeysChange?: (keys: string[]) => void
}

function defaultFormat(val: number): string {
  if (!Number.isFinite(val)) return '0'
  if (Math.abs(val) >= 1000) return `${(val / 1000).toFixed(1)}k`
  if (Number.isInteger(val)) return String(val)
  return val.toFixed(1)
}

function defaultDelta(delta: number, unit = ''): string {
  const sign = delta > 0 ? '+' : ''
  return `${sign}${defaultFormat(delta)}${unit}`
}

export function TrendChart({
  title,
  subtitle,
  series,
  data,
  rangeStart,
  rangeEnd,
  onRangeChange,
  showRangeBrush = false,
  leftAxisLabel,
  rightAxisLabel,
  height = 264,
  onSelectIndex,
  renderTooltipFooter,
  headerExtra,
  statsStrip,
  borderless = false,
  focusedKeys,
  onFocusKeysChange,
}: TrendChartProps) {
  const { ref, width } = useElementSize<HTMLDivElement>()
  const brushTrackRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    mode: 'left' | 'right' | 'window'
    startX: number
    initStart: number
    initEnd: number
    moved: boolean
  } | null>(null)

  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [internalFocusedKeys, setInternalFocusedKeys] = useState<string[]>([])
  const activeFocusKeys = focusedKeys !== undefined ? focusedKeys : internalFocusedKeys
  const focusSet = useMemo(() => new Set(activeFocusKeys), [activeFocusKeys])
  const hasFocus = activeFocusKeys.length > 0

  const setFocusKeys = (next: string[]) => {
    setInternalFocusedKeys(next)
    onFocusKeysChange?.(next)
  }

  const [hiddenKeys, setHiddenKeys] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const s of series) {
      if (s.defaultVisible === false) init[s.key] = true
    }
    return init
  })

  const maxIdx = Math.max(0, data.length - 1)
  const effStart = Math.max(0, Math.min(rangeStart ?? 0, maxIdx))
  const effEnd = Math.max(effStart, Math.min(rangeEnd ?? maxIdx, maxIdx))

  const sliceData = useMemo(
    () => data.slice(effStart, effEnd + 1),
    [data, effStart, effEnd]
  )

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenKeys[s.key]),
    [series, hiddenKeys]
  )

  const leftSeries = visibleSeries.filter((s) => (s.axis ?? 'left') === 'left')
  const rightSeries = visibleSeries.filter((s) => s.axis === 'right')
  const hasLeftAxis = leftSeries.length > 0
  const hasRightAxis = rightSeries.length > 0

  const padLeft = hasLeftAxis ? 44 : 16
  const padRight = hasRightAxis ? 44 : 16
  const padTop = leftAxisLabel || rightAxisLabel ? 28 : 20
  const padBottom = 26

  const chartW = Math.max(260, width || 680)
  const innerW = chartW - padLeft - padRight
  const innerH = height - padTop - padBottom

  const leftTicks = useMemo(() => {
    const vals = leftSeries.flatMap((s) => sliceData.map((d) => d.values[s.key] ?? 0))
    const maxRaw = Math.max(1, ...(vals.length ? vals : [10]))
    const hasNeg = vals.some((v) => v < 0)
    const minVal = hasNeg ? Math.min(...vals) : 0
    return niceTicks(minVal < 0 ? minVal * 1.15 : 0, maxRaw * 1.12, 4)
  }, [leftSeries, sliceData])

  const rightTicks = useMemo(() => {
    if (!hasRightAxis) return [0, 10]
    const vals = rightSeries.flatMap((s) => sliceData.map((d) => d.values[s.key] ?? 0))
    const maxRaw = Math.max(1, ...(vals.length ? vals : [10]))
    return niceTicks(0, maxRaw * 1.18, 4)
  }, [hasRightAxis, rightSeries, sliceData])

  const leftMin = leftTicks[0] ?? 0
  const leftMax = leftTicks[leftTicks.length - 1] || 10
  const rightMin = rightTicks[0] ?? 0
  const rightMax = rightTicks[rightTicks.length - 1] || 10

  const toX = (localIdx: number) =>
    sliceData.length <= 1
      ? padLeft + innerW / 2
      : padLeft + (localIdx / (sliceData.length - 1)) * innerW
  const toYLeft = (val: number) =>
    padTop + innerH - ((val - leftMin) / Math.max(1e-6, leftMax - leftMin)) * innerH
  const toYRight = (val: number) =>
    padTop + innerH - ((val - rightMin) / Math.max(1e-6, rightMax - rightMin)) * innerH
  const toYForSeries = (s: TrendSeries, val: number) =>
    s.axis === 'right' ? toYRight(val) : toYLeft(val)

  const baselineY = padTop + innerH
  const barWidth = Math.max(3, Math.min(9, (innerW / Math.max(1, sliceData.length)) * 0.36))

  const xTickStep = useMemo(() => {
    const maxLabels = Math.max(4, Math.floor(innerW / 48))
    return Math.max(1, Math.ceil(sliceData.length / maxLabels))
  }, [sliceData.length, innerW])

  const activeLocalIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < sliceData.length ? hoverIdx : null
  const activeGlobalIdx = activeLocalIdx !== null ? effStart + activeLocalIdx : null
  const activeDatum = activeLocalIdx !== null ? sliceData[activeLocalIdx] : null
  const prevDatum =
    activeGlobalIdx !== null && activeGlobalIdx > 0 ? data[activeGlobalIdx - 1] : null
  const activeX = activeLocalIdx !== null ? toX(activeLocalIdx) : 0

  const toggleSeries = (key: string) => {
    setHiddenKeys((prev) => {
      const currentlyHidden = !!prev[key]
      const visibleCount = series.filter((s) => !prev[s.key]).length
      if (!currentlyHidden && visibleCount <= 1) return prev
      return { ...prev, [key]: !currentlyHidden }
    })
  }

  const soloSeries = (key: string) => {
    setHiddenKeys((prev) => {
      const onlyThisVisible = series.every((s) => (s.key === key ? !prev[s.key] : !!prev[s.key]))
      if (onlyThisVisible) {
        return {}
      }
      const next: Record<string, boolean> = {}
      for (const s of series) {
        if (s.key !== key) next[s.key] = true
      }
      return next
    })
  }

  const hasHiddenSeries = useMemo(
    () => series.some((s) => !!hiddenKeys[s.key]),
    [series, hiddenKeys]
  )

  const resetVisibleSeries = () => {
    setHiddenKeys({})
    setFocusKeys([])
  }

  // Neutral dual-thumb range brush math (no separate mini gold chart!)
  const startPct = maxIdx > 0 ? (effStart / maxIdx) * 100 : 0
  const endPct = maxIdx > 0 ? (effEnd / maxIdx) * 100 : 100

  const brushRulerTicks = useMemo(() => {
    if (data.length < 2) return []
    const step = Math.max(1, Math.ceil(data.length / 28))
    const out: Array<{ idx: number; pct: number; major: boolean; label: string }> = []
    for (let i = 0; i < data.length; i += step) {
      out.push({
        idx: i,
        pct: (i / Math.max(1, maxIdx)) * 100,
        major: i === 0 || i % (step * 4) === 0,
        label: data[i].label,
      })
    }
    if (out[out.length - 1]?.idx !== maxIdx) {
      out.push({ idx: maxIdx, pct: 100, major: true, label: data[maxIdx].label })
    }
    return out
  }, [data, maxIdx])

  const handleBrushPointerDown = (
    e: React.PointerEvent,
    mode: 'left' | 'right' | 'window'
  ) => {
    if (!onRangeChange || maxIdx < 1) return
    e.stopPropagation()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    dragRef.current = {
      mode,
      startX: e.clientX,
      initStart: effStart,
      initEnd: effEnd,
      moved: false,
    }
  }

  const handleBrushPointerMove = (e: React.PointerEvent) => {
    if (!dragRef.current || !onRangeChange || !brushTrackRef.current || maxIdx < 1) return
    const trackW = Math.max(1, brushTrackRef.current.getBoundingClientRect().width)
    const dx = e.clientX - dragRef.current.startX
    if (Math.abs(dx) > 2) dragRef.current.moved = true
    const deltaIdx = Math.round((dx / trackW) * maxIdx)
    const { mode, initStart, initEnd } = dragRef.current

    if (mode === 'left') {
      const nextStart = Math.max(0, Math.min(initEnd - 1, initStart + deltaIdx))
      if (nextStart !== effStart) onRangeChange(nextStart, effEnd)
    } else if (mode === 'right') {
      const nextEnd = Math.min(maxIdx, Math.max(initStart + 1, initEnd + deltaIdx))
      if (nextEnd !== effEnd) onRangeChange(effStart, nextEnd)
    } else {
      const span = initEnd - initStart
      const nextStart = Math.max(0, Math.min(maxIdx - span, initStart + deltaIdx))
      const nextEnd = nextStart + span
      if (nextStart !== effStart || nextEnd !== effEnd) onRangeChange(nextStart, nextEnd)
    }
  }

  const handleBrushPointerUp = () => {
    dragRef.current = null
  }

  const handleBrushTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onRangeChange || maxIdx < 1 || !brushTrackRef.current) return
    if (dragRef.current?.moved) return
    const rect = brushTrackRef.current.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
    const centerIdx = Math.round(ratio * maxIdx)
    const span = effEnd - effStart
    if (span >= maxIdx) return
    const nextStart = Math.max(0, Math.min(maxIdx - span, centerIdx - Math.floor(span / 2)))
    onRangeChange(nextStart, nextStart + span)
  }

  const lastInRange = sliceData[sliceData.length - 1]
  const gridTicks = hasLeftAxis ? leftTicks : rightTicks
  const toGridY = hasLeftAxis ? toYLeft : toYRight

  return (
    <div
      className={
        borderless
          ? 'relative'
          : 'relative rounded-[16px] border border-line bg-panel p-5'
      }
    >
      {(title || subtitle || headerExtra) && (
        <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title && (
              <h3 className="font-display text-[15px] font-semibold text-text">{title}</h3>
            )}
            {subtitle && <p className="mt-0.5 text-[12px] text-muted">{subtitle}</p>}
          </div>
          {headerExtra}
        </div>
      )}

      {statsStrip && <div className="mb-4">{statsStrip}</div>}

      {/* Unified Legend Pills (hover to isolate, click to toggle, double-click to solo) */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-1.5"
          onMouseLeave={() => setFocusKeys([])}
        >
          {series.map((s) => {
            const isHidden = !!hiddenKeys[s.key]
            const isFocused = focusSet.has(s.key)
            const latestVal = lastInRange?.values[s.key] ?? 0
            const displayVal = s.formatValue
              ? s.formatValue(latestVal)
              : `${defaultFormat(latestVal)}${s.unit ?? ''}`
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                onDoubleClick={() => soloSeries(s.key)}
                onMouseEnter={() => {
                  if (!isHidden) setFocusKeys([s.key])
                }}
                title={
                  isHidden
                    ? `点击显示「${s.label}」 · 双击仅看该项`
                    : `悬停高亮 · 点击隐藏「${s.label}」 · 双击仅看该项`
                }
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-all duration-150 ${
                  isHidden
                    ? 'border-line/60 bg-ink/35 text-faint opacity-45 hover:border-line-strong hover:opacity-80'
                    : isFocused
                      ? 'border-line-strong bg-raised text-text shadow-[0_0_0_1px_rgba(255,255,255,0.06)]'
                      : 'border-line/90 bg-ink/60 text-muted hover:border-line-strong hover:bg-raised/60 hover:text-text'
                }`}
              >
                {s.kind === 'bar' ? (
                  <span
                    className="inline-block h-2.5 w-1.5 rounded-[2px] transition-transform"
                    style={{
                      backgroundColor: s.color,
                      opacity: isHidden ? 0.3 : 0.85,
                      transform: isFocused ? 'scale(1.2)' : 'scale(1)',
                    }}
                  />
                ) : (
                  <span
                    className="inline-block h-2 w-2 rounded-full transition-transform"
                    style={{
                      backgroundColor: s.color,
                      opacity: isHidden ? 0.3 : 1,
                      boxShadow: isFocused ? `0 0 8px ${s.color}88` : undefined,
                      transform: isFocused ? 'scale(1.25)' : 'scale(1)',
                    }}
                  />
                )}
                <span>{s.label}</span>
                {!isHidden && (
                  <span className="font-mono text-[10px] text-faint num">{displayVal}</span>
                )}
              </button>
            )
          })}
          {hasHiddenSeries && (
            <button
              type="button"
              onClick={resetVisibleSeries}
              className="inline-flex items-center rounded-full border border-lime/25 bg-[rgba(198,255,61,0.06)] px-2.5 py-1 text-[11px] text-lime/90 transition-colors hover:border-lime/50 hover:bg-[rgba(198,255,61,0.12)]"
            >
              全部显示
            </button>
          )}
        </div>
        {onSelectIndex && (
          <span className="hidden text-[11px] text-faint sm:inline">
            双击图例单看 · 点击或方向键切换回合
          </span>
        )}
      </div>

      <div ref={ref} className="relative w-full">
        <svg
          width={chartW}
          height={height}
          tabIndex={0}
          role="img"
          aria-label={title || '趋势图'}
          className={`block w-full select-none overflow-visible rounded-[8px] outline-none focus-visible:ring-1 focus-visible:ring-lime/40 ${
            onSelectIndex ? 'cursor-pointer' : ''
          }`}
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            if (!sliceData.length) return
            const rect = e.currentTarget.getBoundingClientRect()
            const relX = e.clientX - rect.left - padLeft
            const ratio = Math.max(0, Math.min(1, relX / Math.max(1, innerW)))
            const idx = Math.round(ratio * (sliceData.length - 1))
            setHoverIdx(idx)
          }}
          onKeyDown={(e) => {
            if (!sliceData.length) return
            if (e.key === 'ArrowRight') {
              e.preventDefault()
              setHoverIdx((prev) =>
                prev === null ? 0 : Math.min(sliceData.length - 1, prev + 1)
              )
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault()
              setHoverIdx((prev) =>
                prev === null ? sliceData.length - 1 : Math.max(0, prev - 1)
              )
            } else if (e.key === 'Escape') {
              setHoverIdx(null)
            } else if (
              e.key === 'Enter' &&
              onSelectIndex &&
              activeGlobalIdx !== null &&
              data[activeGlobalIdx]
            ) {
              e.preventDefault()
              onSelectIndex(activeGlobalIdx)
            }
          }}
          onClick={() => {
            if (onSelectIndex && activeGlobalIdx !== null && data[activeGlobalIdx]) {
              onSelectIndex(activeGlobalIdx)
            }
          }}
        >
          {/* Subtle axis role hints */}
          {hasLeftAxis && leftAxisLabel && (
            <text
              x={padLeft}
              y={11}
              textAnchor="start"
              className="font-mono text-[10px] fill-faint"
            >
              {leftAxisLabel}
            </text>
          )}
          {hasRightAxis && rightAxisLabel && (
            <text
              x={padLeft + innerW}
              y={11}
              textAnchor="end"
              className="font-mono text-[10px] fill-faint"
            >
              {rightAxisLabel}
            </text>
          )}

          {/* Horizontal grid lines */}
          {gridTicks.map((t) => {
            const y = toGridY(t)
            return (
              <line
                key={`grid-${t}`}
                x1={padLeft}
                y1={y}
                x2={padLeft + innerW}
                y2={y}
                stroke="#1C242E"
                strokeDasharray={t === 0 ? undefined : '2 4'}
                strokeWidth={1}
              />
            )
          })}

          {/* Left Y-axis ticks */}
          {hasLeftAxis &&
            leftTicks.map((t) => (
              <text
                key={`l-${t}`}
                x={padLeft - 8}
                y={toYLeft(t) + 3.5}
                textAnchor="end"
                className="font-mono text-[10.5px] fill-faint"
              >
                {defaultFormat(t)}
              </text>
            ))}

          {/* Right Y-axis ticks */}
          {hasRightAxis &&
            rightTicks.map((t) => (
              <text
                key={`r-${t}`}
                x={padLeft + innerW + 8}
                y={toYRight(t) + 3.5}
                textAnchor="start"
                className="font-mono text-[10.5px] fill-faint"
              >
                {defaultFormat(t)}
              </text>
            ))}

          {/* Bar series (subtle slim bars behind lines) */}
          {visibleSeries
            .filter((s) => s.kind === 'bar')
            .map((s) => {
              const isFocused = focusSet.has(s.key)
              const dimmed = hasFocus && !isFocused
              return sliceData.map((d, i) => {
                const v = d.values[s.key] ?? 0
                if (v <= 0) return null
                const x = toX(i)
                const y = toYForSeries(s, v)
                const h = Math.max(1.5, baselineY - y)
                return (
                  <rect
                    key={`${s.key}-${i}`}
                    x={x - barWidth / 2}
                    y={y}
                    width={barWidth}
                    height={h}
                    rx="1.5"
                    fill={s.color}
                    fillOpacity={
                      dimmed
                        ? 0.06
                        : activeLocalIdx === i
                          ? 0.52
                          : isFocused
                            ? 0.48
                            : 0.22
                    }
                    className="transition-opacity duration-150"
                  />
                )
              })
            })}

          {/* Clean uniform smooth lines — NO area fill underneath any single line */}
          {visibleSeries
            .filter((s) => s.kind !== 'bar')
            .map((s) => {
              const isFocused = focusSet.has(s.key)
              const isDimmed = hasFocus && !isFocused
              const pts = sliceData.map((d, i) => ({
                x: toX(i),
                y: toYForSeries(s, d.values[s.key] ?? 0),
              }))
              const linePath = buildMonotonePath(pts)
              return (
                <path
                  key={`line-${s.key}`}
                  d={linePath}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={isFocused ? 2.5 : 1.85}
                  strokeDasharray={s.dashed ? '4 3' : undefined}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={isDimmed ? 0.14 : isFocused ? 1 : 0.9}
                  className="transition-opacity duration-150"
                />
              )
            })}

          {/* X-axis labels */}
          {sliceData.map((d, i) => {
            const show = i === 0 || i === sliceData.length - 1 || i % xTickStep === 0
            if (!show) return null
            if (
              i !== sliceData.length - 1 &&
              sliceData.length - 1 - i < Math.max(1, Math.floor(xTickStep * 0.65))
            ) {
              return null
            }
            return (
              <text
                key={`${d.label}-${i}`}
                x={toX(i)}
                y={height - 6}
                textAnchor="middle"
                className="font-mono text-[10.5px]"
                fill={activeLocalIdx === i ? '#E6EDF3' : '#5A6675'}
                fontWeight={activeLocalIdx === i ? 600 : 400}
              >
                {d.label}
              </text>
            )
          })}

          {/* Hover crosshair & dots */}
          {activeLocalIdx !== null && activeDatum && (
            <g>
              <line
                x1={activeX}
                y1={padTop - 4}
                x2={activeX}
                y2={baselineY}
                stroke="#475569"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              {/* Floating turn badge */}
              <g transform={`translate(${activeX}, ${padTop - 13})`}>
                <rect
                  x="-18"
                  y="-9"
                  width="36"
                  height="16"
                  rx="8"
                  fill="#182230"
                  stroke="#334155"
                  strokeWidth="1"
                />
                <text
                  x="0"
                  y="2.5"
                  textAnchor="middle"
                  className="font-mono text-[9.5px] font-semibold fill-lime"
                >
                  {activeDatum.label}
                </text>
              </g>
              {visibleSeries
                .filter((s) => s.kind !== 'bar')
                .map((s) => {
                  const isFocused = focusSet.has(s.key)
                  const dimmed = hasFocus && !isFocused
                  const y = toYForSeries(s, activeDatum.values[s.key] ?? 0)
                  return (
                    <g key={`dot-${s.key}`} opacity={dimmed ? 0.16 : 1}>
                      {isFocused && (
                        <circle cx={activeX} cy={y} r="7" fill={s.color} fillOpacity="0.22" />
                      )}
                      <circle
                        cx={activeX}
                        cy={y}
                        r={isFocused ? 4.4 : 3.2}
                        fill={s.color}
                        stroke="#11161D"
                        strokeWidth="1.5"
                      />
                    </g>
                  )
                })}
            </g>
          )}
        </svg>

        {/* Glass Hover Tooltip */}
        {activeDatum && activeGlobalIdx !== null && (
          <div
            className="pointer-events-none absolute top-2 z-20 w-[240px] rounded-[12px] border border-line-strong/90 bg-[#0F141B]/95 p-3 shadow-[0_16px_36px_rgba(0,0,0,0.58)] backdrop-blur-md transition-[left] duration-75"
            style={{
              left:
                activeX > chartW * 0.56
                  ? Math.max(8, activeX - 252)
                  : Math.min(chartW - 248, activeX + 14),
            }}
          >
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-line/80 pb-1.5">
              <span className="font-mono text-[12px] font-semibold text-lime">
                {activeDatum.label}
              </span>
              {activeDatum.meta?.tag && (
                <span className="max-w-[140px] truncate rounded bg-raised px-1.5 py-0.5 font-mono text-[9.5px] text-muted">
                  {activeDatum.meta.tag}
                </span>
              )}
            </div>

            <div className="space-y-1">
              {visibleSeries.map((s) => {
                const val = activeDatum.values[s.key] ?? 0
                const prevVal = prevDatum ? (prevDatum.values[s.key] ?? 0) : null
                const delta = prevVal !== null ? val - prevVal : null
                const formatted = s.formatValue
                  ? s.formatValue(val)
                  : `${defaultFormat(val)}${s.unit ?? ''}`
                const deltaText =
                  delta !== null && Math.abs(delta) > 1e-6
                    ? s.formatDelta
                      ? s.formatDelta(delta)
                      : defaultDelta(delta, s.unit ?? '')
                    : null
                const rowFocused = focusSet.has(s.key)
                return (
                  <div
                    key={s.key}
                    className={`flex items-center justify-between gap-2 rounded-[6px] px-1.5 py-0.5 text-[11.5px] transition-colors ${
                      rowFocused ? 'bg-raised/85' : ''
                    }`}
                  >
                    <span
                      className={`flex items-center gap-1.5 ${rowFocused ? 'text-text' : 'text-muted'}`}
                    >
                      <span
                        className="inline-block h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: s.color }}
                      />
                      {s.label}
                    </span>
                    <span className="flex items-center gap-1.5 font-mono num">
                      <span className="font-medium text-text">{formatted}</span>
                      {deltaText && (
                        <span
                          className={`text-[10px] ${
                            delta! > 0 ? 'text-lime/85' : 'text-[#FF8585]/90'
                          }`}
                        >
                          {deltaText}
                        </span>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>

            {renderTooltipFooter && renderTooltipFooter(activeGlobalIdx, activeDatum)}
          </div>
        )}
      </div>

      {/* Clean Neutral Turn Range Slider (no separate single-series mini chart) */}
      {showRangeBrush && onRangeChange && data.length >= 3 && (
        <div className="mt-3.5 border-t border-line/80 pt-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px]">
            <span className="font-mono text-muted num">
              回合范围：{data[effStart]?.label} – {data[effEnd]?.label}
              <span className="ml-1.5 text-faint">
                （{effEnd - effStart + 1} / {data.length} 回合）
              </span>
            </span>
            <div className="flex items-center gap-1">
              {data.length > 10 && (
                <button
                  type="button"
                  onClick={() => onRangeChange(Math.max(0, maxIdx - 9), maxIdx)}
                  className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                    effEnd === maxIdx && effEnd - effStart === 9
                      ? 'bg-raised text-lime'
                      : 'text-faint hover:bg-raised hover:text-text'
                  }`}
                >
                  近10
                </button>
              )}
              {data.length > 20 && (
                <button
                  type="button"
                  onClick={() => onRangeChange(Math.max(0, maxIdx - 19), maxIdx)}
                  className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                    effEnd === maxIdx && effEnd - effStart === 19
                      ? 'bg-raised text-lime'
                      : 'text-faint hover:bg-raised hover:text-text'
                  }`}
                >
                  近20
                </button>
              )}
              <button
                type="button"
                onClick={() => onRangeChange(0, maxIdx)}
                className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                  effStart === 0 && effEnd === maxIdx
                    ? 'bg-raised text-lime'
                    : 'text-faint hover:bg-raised hover:text-text'
                }`}
              >
                全部
              </button>
            </div>
          </div>

          <div
            ref={brushTrackRef}
            className="relative h-[26px] w-full cursor-pointer touch-none select-none overflow-hidden rounded-[8px] border border-line/90 bg-ink/80"
            onClick={handleBrushTrackClick}
            onDoubleClick={() => onRangeChange(0, maxIdx)}
            onPointerMove={handleBrushPointerMove}
            onPointerUp={handleBrushPointerUp}
            onPointerCancel={handleBrushPointerUp}
            title="拖动滑块缩放 · 点击轨道定位 · 双击重置全部"
          >
            {/* Subtle horizontal ruler baseline + evenly spaced turn tick marks */}
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-line/70" />
            {brushRulerTicks.map((tick) => (
              <span
                key={tick.idx}
                className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                  tick.major ? 'h-3 w-[1.5px] bg-line-strong/80' : 'h-1.5 w-px bg-line/80'
                }`}
                style={{ left: `${tick.pct}%` }}
              />
            ))}

            {/* Dimmed outside masks */}
            <div
              className="pointer-events-none absolute inset-y-0 left-0 bg-ink/55"
              style={{ width: `${startPct}%` }}
            />
            <div
              className="pointer-events-none absolute inset-y-0 right-0 bg-ink/55"
              style={{ width: `${Math.max(0, 100 - endPct)}%` }}
            />

            {/* Active draggable selection window */}
            <div
              className="absolute inset-y-0 cursor-grab border-y border-lime/45 bg-lime/[0.08] active:cursor-grabbing"
              style={{
                left: `${startPct}%`,
                width: `${Math.max(2, endPct - startPct)}%`,
              }}
              onPointerDown={(e) => handleBrushPointerDown(e, 'window')}
            >
              {/* Left drag handle */}
              <div
                onPointerDown={(e) => handleBrushPointerDown(e, 'left')}
                className="group absolute -left-1.5 inset-y-0 flex w-3.5 cursor-ew-resize items-center justify-center"
                title="拖动调整起始回合"
              >
                <span className="h-3.5 w-1.5 rounded-full bg-lime/85 shadow-[0_0_6px_rgba(198,255,61,0.35)] transition-transform group-hover:scale-110" />
              </div>

              {/* Right drag handle */}
              <div
                onPointerDown={(e) => handleBrushPointerDown(e, 'right')}
                className="group absolute -right-1.5 inset-y-0 flex w-3.5 cursor-ew-resize items-center justify-center"
                title="拖动调整结束回合"
              >
                <span className="h-3.5 w-1.5 rounded-full bg-lime/85 shadow-[0_0_6px_rgba(198,255,61,0.35)] transition-transform group-hover:scale-110" />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
