import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'

interface PaginationProps {
  page: number
  pageSize: number
  totalItems: number
  onPageChange: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
  pageSizeOptions?: number[]
  itemLabel?: string
  compact?: boolean
}

function buildPageNumbers(current: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }
  const pages: Array<number | 'ellipsis'> = [1]
  const start = Math.max(2, current - 1)
  const end = Math.min(totalPages - 1, current + 1)

  if (start > 2) pages.push('ellipsis')
  for (let p = start; p <= end; p++) pages.push(p)
  if (end < totalPages - 1) pages.push('ellipsis')
  pages.push(totalPages)
  return pages
}

export function Pagination({
  page,
  pageSize,
  totalItems,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = [10, 20, 50],
  itemLabel = '条',
  compact = false,
}: PaginationProps) {
  const totalPages = Math.max(1, Math.ceil(totalItems / Math.max(1, pageSize)))
  const safePage = Math.min(Math.max(1, page), totalPages)
  const startItem = totalItems === 0 ? 0 : (safePage - 1) * pageSize + 1
  const endItem = Math.min(totalItems, safePage * pageSize)

  if (totalItems === 0) return null

  const pages = buildPageNumbers(safePage, totalPages)
  const btnBase = compact
    ? 'inline-flex h-7 min-w-[28px] items-center justify-center rounded-[8px] border px-2 text-[11px] font-mono transition-colors disabled:opacity-35'
    : 'inline-flex h-8 min-w-[32px] items-center justify-center rounded-[9px] border px-2.5 text-[12px] font-mono transition-colors disabled:opacity-35'

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 ${
        compact ? 'text-[11px]' : 'text-[12px]'
      } text-muted`}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono num">
          第 <strong className="text-text">{startItem}</strong>–
          <strong className="text-text">{endItem}</strong> {itemLabel} / 共{' '}
          <strong className="text-text">{totalItems}</strong> {itemLabel}
        </span>

        {onPageSizeChange && pageSizeOptions.length > 1 && (
          <label className="inline-flex items-center gap-1.5 text-faint">
            <span>每页</span>
            <select
              aria-label="每页条数"
              value={pageSize}
              onChange={(e) => {
                const nextSize = Number(e.target.value)
                onPageSizeChange(nextSize)
                onPageChange(1)
              }}
              className={`rounded-[8px] border border-line bg-ink font-mono text-text focus:border-lime focus:outline-none ${
                compact ? 'h-7 px-1.5 text-[11px]' : 'h-8 px-2 text-[12px]'
              }`}
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {totalPages > 1 && (
        <nav aria-label="分页导航" className="flex items-center gap-1">
          {!compact && (
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => onPageChange(1)}
              aria-label="第一页"
              className={`${btnBase} border-line bg-panel text-muted hover:border-line-strong hover:text-text`}
            >
              <ChevronsLeft className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            aria-label="上一页"
            className={`${btnBase} border-line bg-panel text-muted hover:border-line-strong hover:text-text`}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>

          {pages.map((p, idx) =>
            p === 'ellipsis' ? (
              <span key={`e-${idx}`} className="px-1 text-faint select-none">
                …
              </span>
            ) : (
              <button
                key={p}
                type="button"
                aria-current={p === safePage ? 'page' : undefined}
                onClick={() => onPageChange(p)}
                className={`${btnBase} num ${
                  p === safePage
                    ? 'border-lime bg-lime font-semibold text-ink'
                    : 'border-line bg-panel text-muted hover:border-line-strong hover:text-text'
                }`}
              >
                {p}
              </button>
            )
          )}

          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
            aria-label="下一页"
            className={`${btnBase} border-line bg-panel text-muted hover:border-line-strong hover:text-text`}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
          {!compact && (
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => onPageChange(totalPages)}
              aria-label="最后一页"
              className={`${btnBase} border-line bg-panel text-muted hover:border-line-strong hover:text-text`}
            >
              <ChevronsRight className="h-3.5 w-3.5" />
            </button>
          )}
        </nav>
      )}
    </div>
  )
}
