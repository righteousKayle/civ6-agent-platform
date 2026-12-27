import { useId } from 'react'
import type { LucideIcon } from 'lucide-react'
import { buildAreaPath, buildMonotonePath } from '../lib/chart'
import { useCountUp } from '../hooks/useCountUp'

interface SparklineProps {
  data: number[]
  color?: 'lime' | 'amber'
  width?: number
  height?: number
  className?: string
}

export function Sparkline({
  data,
  color = 'lime',
  width = 88,
  height = 28,
  className = '',
}: SparklineProps) {
  const gradId = useId()
  const stroke = color === 'amber' ? '#FFB547' : '#C6FF3D'
  const ptsInput = data.length >= 2 ? data : [0, ...(data.length ? data : [0])]
  const min = Math.min(...ptsInput)
  const max = Math.max(...ptsInput)
  const span = max - min || 1
  const padX = 3
  const padY = 4

  const points = ptsInput.map((val, i) => ({
    x: padX + (i / (ptsInput.length - 1)) * (width - padX * 2),
    y: height - padY - ((val - min) / span) * (height - padY * 2),
  }))

  const linePath = buildMonotonePath(points)
  const areaPath = buildAreaPath(points, height)
  const last = points[points.length - 1]

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={`overflow-visible ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.24" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" />
      <circle cx={last.x} cy={last.y} r="2.75" fill={stroke} />
    </svg>
  )
}

interface KpiCardProps {
  label: string
  value: number | string
  unit?: string
  decimals?: number
  caption: string
  badge?: string
  badgeTone?: 'lime' | 'amber' | 'neutral'
  icon: LucideIcon
  sparkData?: number[]
  sparkColor?: 'lime' | 'amber'
}

export function KpiCard({
  label,
  value,
  unit = '',
  decimals = 0,
  caption,
  badge,
  badgeTone = 'neutral',
  icon: Icon,
  sparkData,
  sparkColor = 'lime',
}: KpiCardProps) {
  const isNumeric = typeof value === 'number' && Number.isFinite(value)
  const animatedVal = useCountUp(isNumeric ? value : 0, isNumeric, 550)
  const displayVal = isNumeric
    ? decimals > 0
      ? animatedVal.toFixed(decimals)
      : Math.round(animatedVal).toLocaleString()
    : value

  const chipStyle =
    badgeTone === 'amber'
      ? 'text-amber bg-[rgba(255,181,71,0.12)] border border-[rgba(255,181,71,0.28)]'
      : badgeTone === 'lime'
        ? 'text-lime bg-[rgba(198,255,61,0.10)] border border-[rgba(198,255,61,0.28)]'
        : 'text-muted bg-raised border border-line'

  return (
    <div className="group relative flex min-h-[128px] flex-col justify-between rounded-[16px] border border-line bg-panel p-4 md:p-5 transition-all duration-200 hover:-translate-y-0.5 hover:border-line-strong animate-fade-up">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-raised text-lime">
            <Icon className="h-4 w-4" strokeWidth={1.75} />
          </div>
          <span className="truncate text-[13px] font-medium text-muted">{label}</span>
        </div>
        {badge && (
          <span
            className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono text-[11px] font-medium num ${chipStyle}`}
          >
            {badge}
          </span>
        )}
      </div>

      <div className="mt-3 flex items-baseline gap-1.5">
        <span className="font-display text-[28px] font-semibold leading-none tracking-tight text-text num">
          {displayVal}
        </span>
        {unit && <span className="text-[12px] text-muted">{unit}</span>}
      </div>

      <div className="mt-2.5 flex items-end justify-between gap-2">
        <span className="truncate text-[12px] text-faint">{caption}</span>
        {sparkData && sparkData.length >= 2 && (
          <Sparkline data={sparkData} color={sparkColor} width={76} height={24} className="shrink-0" />
        )}
      </div>
    </div>
  )
}
