interface Option<T extends string> {
  id: T
  label: string
  count?: number
}

interface SegmentedControlProps<T extends string> {
  options: Array<Option<T>>
  value: T
  onChange: (next: T) => void
  variant?: 'lime' | 'raised'
  size?: 'sm' | 'md'
  fullWidth?: boolean
  ariaLabel?: string
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  variant = 'lime',
  size = 'md',
  fullWidth = false,
  ariaLabel = '分段切换',
}: SegmentedControlProps<T>) {
  const heightCls = size === 'sm' ? 'h-8 px-3 text-[12px]' : 'h-9 px-3.5 text-[13px]'
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`${fullWidth ? 'grid w-full grid-flow-col auto-cols-fr' : 'inline-flex'} items-center gap-1 rounded-[12px] border border-line bg-ink p-1`}
    >
      {options.map((opt) => {
        const active = opt.id === value
        const activeClasses =
          variant === 'lime'
            ? 'bg-lime text-ink shadow-sm'
            : 'bg-raised text-text border border-line-strong'
        const inactiveClasses = 'text-muted hover:text-text border border-transparent'
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(opt.id)}
            className={`${heightCls} inline-flex items-center justify-center gap-1.5 rounded-[9px] font-semibold transition-all duration-200 whitespace-nowrap ${
              active ? activeClasses : inactiveClasses
            }`}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span
                className={`font-mono text-[11px] num ${
                  active && variant === 'lime' ? 'text-ink/75' : 'text-faint'
                }`}
              >
                {opt.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
