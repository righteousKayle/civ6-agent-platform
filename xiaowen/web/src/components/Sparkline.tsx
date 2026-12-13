import { useId } from 'react'
import { buildAreaPath, buildMonotonePath } from '../lib/chart'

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
  width = 112,
  height = 36,
  className = '',
}: SparklineProps) {
  const gradId = useId()
  const stroke = color === 'amber' ? '#FFB547' : '#C6FF3D'
  const ptsInput = data.length >= 2 ? data : [0, ...(data.length ? data : [0])]
  const min = Math.min(...ptsInput)
  const max = Math.max(...ptsInput)
  const span = max - min || 1
  const padX = 4
  const padY = 5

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
          <stop offset="0%" stopColor={stroke} stopOpacity="0.22" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" />
      <circle
        cx={last.x}
        cy={last.y}
        r="3"
        fill={stroke}
        style={{ filter: `drop-shadow(0 0 6px ${stroke})` }}
      />
    </svg>
  )
}
