interface Option<T extends string> {
  id: T
  label: string
}

interface SegmentedControlProps<T extends string> {
  options: Array<Option<T>>
  value: T
  onChange: (next: T) => void
  variant?: 'lime' | 'raised'
  ariaLabel?: string
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  variant = 'lime',
  ariaLabel = '分段切换',
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex items-center gap-1 rounded-[12px] border border-line bg-panel p-1"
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
            className={`h-9 px-3.5 rounded-[9px] text-[13px] font-semibold transition-all duration-200 whitespace-nowrap ${
              active ? activeClasses : inactiveClasses
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
