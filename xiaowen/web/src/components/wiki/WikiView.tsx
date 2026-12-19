import { useEffect, useMemo, useState } from 'react'
import { BookOpen, ExternalLink, RefreshCw, Search, X } from 'lucide-react'
import { api } from '../../api'
import { WIKI_CATEGORIES } from '../../content'
import type { WikiEntry } from '../../types'
import { Pagination } from '../Pagination'

interface WikiViewProps {
  onSyncWiki: (pullRemote?: boolean) => Promise<void>
}

function renderMarkdownBlocks(md: string) {
  const lines = md.split('\n')
  const nodes: JSX.Element[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('## ')) {
      nodes.push(
        <h4 key={`h-${i}`} className="pt-2 font-display text-[15px] font-semibold text-lime">
          {line.replace(/^##\s+/, '')}
        </h4>
      )
      i++
      continue
    }

    // Markdown table block
    if (
      (line.trim().startsWith('|') && i + 1 < lines.length && lines[i + 1].trim().startsWith('|---')) ||
      (line.trim().startsWith('|') && i + 1 < lines.length && /^\|\s*-+/.test(lines[i + 1].trim()))
    ) {
      const headers = line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((c) => c.trim())
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(
          lines[i]
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim())
        )
        i++
      }
      nodes.push(
        <div key={`tbl-${i}`} className="overflow-x-auto rounded-[10px] border border-line bg-panel">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-line bg-ink/40 text-left text-faint">
                {headers.map((h, idx) => (
                  <th key={idx} className="px-3 py-2 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b border-line/60 last:border-b-0">
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      className={`px-3 py-2 align-top ${cIdx % 2 === 0 ? 'text-faint whitespace-nowrap' : 'text-text'}`}
                    >
                      {cell.replace(/\*\*/g, '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    if (line.startsWith('- ')) {
      const body = line.replace(/^-\s+/, '')
      const boldMatch = body.match(/^\*\*([^*]+)\*\*：?(.*)$/)
      nodes.push(
        <div key={`li-${i}`} className="flex gap-2 pl-1 text-text/90">
          <span className="text-lime">•</span>
          <span>
            {boldMatch ? (
              <>
                <strong className="font-semibold text-text">{boldMatch[1]}</strong>
                {boldMatch[2] ? `：${boldMatch[2].replace(/\*\*/g, '')}` : ''}
              </>
            ) : (
              body.replace(/\*\*/g, '')
            )}
          </span>
        </div>
      )
      i++
      continue
    }

    if (line.trim()) {
      nodes.push(
        <p key={`p-${i}`} className="text-text/85">
          {line.replace(/\*\*/g, '')}
        </p>
      )
    }
    i++
  }

  return nodes
}

export function WikiView({ onSyncWiki }: WikiViewProps) {
  const [category, setCategory] = useState('all')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(18)
  const [reloadTick, setReloadTick] = useState(0)

  const [items, setItems] = useState<WikiEntry[]>([])
  const [total, setTotal] = useState(0)
  const [categories, setCategories] = useState<Array<{ category: string; count: number }>>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  const [syncing, setSyncing] = useState(false)
  const [selected, setSelected] = useState<WikiEntry | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailCache, setDetailCache] = useState<Record<number, WikiEntry>>({})

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 200)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    setPage(1)
  }, [category, debouncedQuery, pageSize])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    api
      .getWiki(
        {
          brief: true,
          category,
          q: debouncedQuery || undefined,
          page,
          page_size: pageSize,
        },
        controller.signal
      )
      .then((res) => {
        if (controller.signal.aborted) return
        setItems(res.items)
        setTotal(res.total ?? res.items.length)
        setCategories(res.categories || [])
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(err instanceof Error ? err.message : '加载知识库失败')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [category, debouncedQuery, page, pageSize, reloadTick])

  const categoryCounts = useMemo(() => {
    const map: Record<string, number> = { all: 0 }
    for (const row of categories) {
      map[row.category] = row.count
      map.all += row.count
    }
    return map
  }, [categories])

  const handleSelectEntry = async (entry: WikiEntry) => {
    const cached = detailCache[entry.id]
    if (cached) {
      setSelected(cached)
      return
    }
    setSelected(entry)
    if (!entry.content_md) {
      setLoadingDetail(true)
      try {
        const res = await api.getWikiEntry(entry.id)
        setDetailCache((prev) => ({ ...prev, [entry.id]: res.item }))
        setSelected((cur) => (cur?.id === entry.id ? res.item : cur))
      } finally {
        setLoadingDetail(false)
      }
    }
  }

  const handleSync = async () => {
    setSyncing(true)
    try {
      await onSyncWiki(false)
      setDetailCache({})
      setReloadTick((t) => t + 1)
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="flex flex-col gap-4 md:h-full md:min-h-0 md:overflow-hidden">
      {/* Header Card */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-4 rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-raised text-lime">
            <BookOpen className="h-5 w-5" strokeWidth={1.75} />
          </div>
          <div>
            <h2 className="font-display text-[18px] font-semibold text-text">文明 6 知识与百科全书</h2>
            <p className="text-[12px] text-muted">
              覆盖官方《风云变幻》及全 DLC 单位、世界与自然奇观、文明领袖、科技市政、区域建筑、政策政体、城邦、资源、总督与伟人（共 {categoryCounts.all} 篇词条）
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleSync}
          disabled={syncing}
          className="inline-flex items-center gap-2 rounded-[10px] border border-line-strong bg-raised px-4 py-2 text-[13px] font-medium text-text hover:border-lime hover:text-lime disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          {syncing ? '同步官方数据中...' : '刷新官方百科'}
        </button>
      </div>

      {/* Category Tabs + Search */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5">
          {WIKI_CATEGORIES.map((cat) => {
            const active = category === cat.id
            const count = categoryCounts[cat.id] ?? 0
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={`inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                  active
                    ? 'border-lime bg-lime text-ink'
                    : 'border-line bg-panel text-muted hover:border-line-strong hover:text-text'
                }`}
              >
                <span>{cat.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] font-mono ${
                    active ? 'bg-ink/15 text-ink' : 'bg-raised text-faint'
                  }`}
                >
                  {count}
                </span>
              </button>
            )
          })}
        </div>

        <div className="relative w-full sm:w-[280px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索单位、奇观、科技、枚举代码..."
            className="w-full rounded-[10px] border border-line bg-panel py-2 pl-9 pr-3 text-[13px] text-text placeholder:text-faint"
          />
        </div>
      </div>

      {/* Result Count Hint */}
      <div className="shrink-0 flex items-center justify-between text-[12px] text-faint">
        <span>
          当前匹配 <strong className="font-mono text-text">{total}</strong> 篇词条
          {loading ? '（加载中…）' : ''}
        </span>
        {(query || category !== 'all') && (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setCategory('all')
            }}
            className="text-lime hover:underline"
          >
            清除筛选
          </button>
        )}
      </div>

      {loadError && (
        <div className="shrink-0 rounded-[12px] border border-amber/40 bg-amber/10 px-4 py-3 text-[13px] text-amber">
          {loadError}
        </div>
      )}

      {/* Encyclopedia Cards Grid (Scrollable List Area) */}
      <div className="md:flex-1 md:min-h-0 md:overflow-y-auto md:pr-1">
      {!loading && items.length === 0 ? (
        <div className="rounded-[16px] border border-line bg-panel px-6 py-12 text-center text-[13px] text-muted">
          当前筛选条件下没有匹配的百科词条。
        </div>
      ) : (
        <div
          className={`grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 transition-opacity ${
            loading ? 'opacity-60' : 'opacity-100'
          }`}
        >
          {items.map((entry) => {
            const catLabel = WIKI_CATEGORIES.find((c) => c.id === entry.category)?.label || entry.category
            const isCurated = entry.source_kind === 'curated'
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => handleSelectEntry(entry)}
                className="group flex flex-col justify-between rounded-[16px] border border-line bg-panel p-5 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-lime/50"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="rounded-full bg-raised px-2.5 py-0.5 text-[11px] text-lime">
                      {catLabel}
                    </span>
                    <span className="font-mono text-[10px] text-faint truncate max-w-[160px]">
                      {isCurated ? '玩法导览' : entry.entity_code || '官方规则库'}
                    </span>
                  </div>
                  <h3 className="mt-3 font-display text-[16px] font-semibold text-text group-hover:text-lime transition-colors">
                    {entry.title}
                  </h3>
                  <p className="mt-2 line-clamp-3 text-[13px] leading-relaxed text-muted">
                    {entry.summary}
                  </p>
                </div>

                <div className="mt-4 flex flex-wrap gap-1.5 border-t border-line pt-3">
                  {(entry.tags || []).slice(0, 3).map((tag) => (
                    <span
                      key={tag}
                      className="rounded-md border border-line bg-ink px-2 py-0.5 text-[11px] text-faint"
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              </button>
            )
          })}
        </div>
      )}
      </div>

      {/* Standard Pagination Bar */}
      {total > 0 && (
        <div className="shrink-0 rounded-[14px] border border-line bg-panel px-5 py-3">
          <Pagination
            page={page}
            pageSize={pageSize}
            totalItems={total}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            pageSizeOptions={[18, 36, 72]}
            itemLabel="篇词条"
          />
        </div>
      )}

      {/* Encyclopedia Reader Drawer (Fixed Header & Footer, Scrollable Body) */}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div className="fixed inset-0 bg-black/60" onClick={() => setSelected(null)} />
          <aside className="relative z-10 flex h-full w-full max-w-[600px] flex-col overflow-hidden border-l border-line bg-raised">
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-6 py-5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-[rgba(198,255,61,0.12)] px-2.5 py-0.5 text-[11px] text-lime">
                    {WIKI_CATEGORIES.find((c) => c.id === selected.category)?.label || selected.category}
                  </span>
                  {selected.entity_code && (
                    <span className="rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-[11px] text-faint">
                      {selected.entity_code}
                    </span>
                  )}
                </div>
                <h3 className="mt-2 font-display text-[20px] font-semibold text-text">
                  {selected.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel text-muted hover:text-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-4">
              <p className="rounded-[12px] border border-line bg-panel p-3.5 text-[13px] leading-relaxed text-text">
                {selected.summary}
              </p>

              {loadingDetail && !selected.content_md ? (
                <div className="py-8 text-center text-[13px] text-faint">正在加载完整规则详情...</div>
              ) : (
                <div className="space-y-3 text-[13px] leading-relaxed text-muted">
                  {renderMarkdownBlocks(selected.content_md || '')}
                </div>
              )}
            </div>

            {selected.source_url && (
              <div className="shrink-0 border-t border-line px-6 py-4">
                <a
                  href={selected.source_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-[12px] text-lime hover:underline"
                >
                  查看原始参考资料
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  )
}
