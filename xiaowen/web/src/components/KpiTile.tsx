import type { LucideIcon } from 'lucide-react'
import { ArrowDownRight, ArrowUpRight } from 'lucide-react'
import { useCountUp } from '../hooks/useCountUp'
import { Sparkline } from './Sparkline'

interface KpiTileProps {
  label: string
  value: number
  unit?: string
  decimals?: number
  caption: string
  delta?: string
  deltaTone?: 'good' | 'bad' | 'neutral'
  icon: LucideIcon
  sparkData: number[]
  sparkColor?: 'lime' | 'amber'
  animate?: boolean
  delayMs?: number
}

export function KpiTile({
  label,
  value,
  unit = '',
  decimals = 0,
  caption,
  delta,
  deltaTone = 'good',
  icon: Icon,
  sparkData,
  sparkColor = 'lime',
  animate = true,
  delayMs = 0,
}: KpiTileProps) {
  const animatedVal = useCountUp(value, animate, 750)
  const displayVal = decimals > 0 ? animatedVal.toFixed(decimals) : Math.round(animatedVal).toLocaleString()

  const chipStyle =
    deltaTone === 'bad'
      ? 'text-amber bg-[rgba(255,181,71,0.12)]'
      : deltaTone === 'neutral'
      ? 'text-muted bg-raised'
      : 'text-lime bg-[rgba(198,255,61,0.10)]'

  return (
    <div
      className="group relative flex min-h-[156px] flex-col justify-between rounded-[16px] border border-line bg-panel p-5 transition-all duration-200 hover:-translate-y-0.5 hover:border-line-strong animate-fade-up"
      style={{ animationDelay: `${delayMs}ms` }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
            <Icon className="h-4 w-4" strokeWidth={1.75} />
          </div>
          <span className="text-[13px] font-medium text-muted">{label}</span>
        </div>
        {delta && (
          <span className={`inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${chipStyle}`}>
            {deltaTone === 'bad' ? (
              <ArrowUpRight className="h-3 w-3" strokeWidth={1.75} />
            ) : deltaTone === 'good' ? (
              <ArrowDownRight className="h-3 w-3" strokeWidth={1.75} />
            ) : null}
            {delta}
          </span>
        )}
      </div>

      <div className="mt-4 flex items-baseline gap-1.5">
        <span className="font-display text-[30px] font-semibold leading-none tracking-tight text-text num">
          {displayVal}
        </span>
        {unit && <span className="text-[13px] text-muted">{unit}</span>}
      </div>

      <div className="mt-3 flex items-end justify-between gap-2">
        <span className="text-[12px] text-faint truncate">{caption}</span>
        <Sparkline data={sparkData} color={sparkColor} width={96} height={32} className="shrink-0" />
      </div>
    </div>
  )
}
