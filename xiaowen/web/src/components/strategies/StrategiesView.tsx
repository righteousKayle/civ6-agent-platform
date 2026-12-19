import { useEffect, useMemo, useState } from 'react'
import { Layers, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react'
import { STRATEGY_CATEGORIES } from '../../content'
import type { StrategyItem } from '../../types'
import { LibraryTransfer } from '../LibraryTransfer'
import { Pagination } from '../Pagination'
import { Switch } from '../Switch'

interface StrategiesViewProps {
  strategies: StrategyItem[]
  onImported: () => Promise<void>
  notify: (message: string, tone?: 'lime' | 'amber') => void
  onToggleStrategy: (id: string, enabled: boolean) => Promise<void>
  onCreateStrategy: (payload: Partial<StrategyItem>) => Promise<void>
  onDeleteStrategy: (id: string) => Promise<void>
}

export function StrategiesView({
  strategies,
  onImported,
  notify,
  onToggleStrategy,
  onCreateStrategy,
  onDeleteStrategy,
}: StrategiesViewProps) {
  const [category, setCategory] = useState('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(12)
  const [selected, setSelected] = useState<StrategyItem | null>(null)
  const [createOpen, setCreateOpen] = useState(false)

  const [title, setTitle] = useState('')
  const [newCategory, setNewCategory] = useState('defense')
  const [priority, setPriority] = useState(80)
  const [trigger, setTrigger] = useState('')
  const [stepsText, setStepsText] = useState('')
  const [abandon, setAbandon] = useState('')
  const [desc, setDesc] = useState('')

  const filtered = useMemo(() => {
    return strategies.filter((s) => {
      if (category !== 'all' && s.category !== category) return false
      if (query.trim()) {
        const q = query.trim().toLowerCase()
        return (
          s.title.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.trigger_condition.toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [strategies, category, query])

  useEffect(() => {
    setPage(1)
  }, [category, query, pageSize])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pagedStrategies = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const enabledCount = strategies.filter((s) => s.enabled).length

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim()) return
    await onCreateStrategy({
      title: title.trim(),
      category: newCategory,
      priority,
      trigger_condition: trigger.trim(),
      steps: stepsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      abandon_condition: abandon.trim(),
      description: desc.trim(),
      scope: 'global',
      enabled: true,
    })
    setTitle('')
    setTrigger('')
    setStepsText('')
    setAbandon('')
    setDesc('')
    setCreateOpen(false)
  }

  return (
    <div className="flex flex-col gap-4 md:h-full md:min-h-0 md:overflow-hidden">
      {/* Header Controls */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-4 rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-raised text-lime">
            <Layers className="h-5 w-5" strokeWidth={1.75} />
          </div>
          <div>
            <h2 className="font-display text-[18px] font-semibold text-text">策略库管理</h2>
            <p className="text-[12px] text-muted">
              当前已启用 <span className="font-mono text-lime num">{enabledCount}</span> / {strategies.length} 条策略 · 新建对局默认可按需选用
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <LibraryTransfer kind="strategies" onImported={onImported} notify={notify} />
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-2 rounded-[10px] bg-lime px-4 py-2 text-[13px] font-semibold text-ink hover:opacity-90"
          >
            <Plus className="h-4 w-4" strokeWidth={2} />
            新增策略
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5">
          {STRATEGY_CATEGORIES.map((cat) => {
            const active = category === cat.id
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={`rounded-[9px] border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                  active
                    ? 'border-lime bg-lime text-ink'
                    : 'border-line bg-panel text-muted hover:border-line-strong hover:text-text'
                }`}
              >
                {cat.label}
              </button>
            )
          })}
        </div>

        <div className="relative w-full sm:w-[260px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="检索策略名称或触发条件..."
            className="w-full rounded-[10px] border border-line bg-panel py-2 pl-9 pr-3 text-[13px] text-text placeholder:text-faint"
          />
        </div>
      </div>

      {/* Strategy List */}
      <div className="flex flex-col overflow-hidden rounded-[16px] border border-line bg-panel md:flex-1 md:min-h-0">
        {filtered.length === 0 ? (
          <div className="px-5 py-10 text-center text-[13px] text-muted">
            当前筛选条件下没有匹配的策略条目。
          </div>
        ) : (
          <>
            <div className="md:flex-1 md:min-h-0 md:overflow-y-auto">
            {pagedStrategies.map((s, idx) => (
              <div
                key={s.id}
                className={`flex flex-col gap-3 px-5 py-4 transition-colors hover:bg-raised/40 md:flex-row md:items-center md:justify-between ${
                  idx > 0 ? 'border-t border-line' : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelected(s)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] rounded-md bg-raised px-2 py-0.5 text-lime num">
                      P{s.priority}
                    </span>
                    <span className="text-[14px] font-semibold text-text hover:text-lime transition-colors">
                      {s.title}
                    </span>
                    <span className="rounded-full border border-line bg-ink px-2 py-0.5 text-[11px] text-muted">
                      {STRATEGY_CATEGORIES.find((c) => c.id === s.category)?.label || s.category}
                    </span>
                    <span className="font-mono text-[11px] text-faint num">
                      可信度 {Math.round(s.confidence * 100)}%
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-1 text-[12px] text-muted">{s.description}</p>
                  <p className="mt-1 line-clamp-1 text-[11px] text-faint">
                    触发时机：{s.trigger_condition || '未填写'}
                  </p>
                </button>

                <div className="flex shrink-0 items-center gap-4">
                  <button
                    type="button"
                    onClick={() => setSelected(s)}
                    className="text-[12px] text-muted hover:text-lime"
                  >
                    详情
                  </button>
                  <Switch
                    checked={s.enabled}
                    onChange={(next) => onToggleStrategy(s.id, next)}
                    label={`启用或停用策略 ${s.title}`}
                  />
                </div>
              </div>
            ))}
            </div>
            <div className="shrink-0 border-t border-line bg-ink/40 px-5 py-3">
              <Pagination
                page={safePage}
                pageSize={pageSize}
                totalItems={filtered.length}
                onPageChange={setPage}
                onPageSizeChange={setPageSize}
                pageSizeOptions={[12, 24, 50]}
                itemLabel="条策略"
              />
            </div>
          </>
        )}
      </div>

      {/* Strategy Detail Drawer */}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div className="fixed inset-0 bg-black/55" onClick={() => setSelected(null)} />
          <aside className="relative z-10 flex h-full w-full max-w-[460px] flex-col overflow-hidden border-l border-line bg-raised">
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-6 py-5">
              <div>
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-lime" />
                  <span className="font-mono text-[11px] text-lime">优先级 P{selected.priority}</span>
                </div>
                <h3 className="mt-1 font-display text-[18px] font-semibold text-text">
                  {selected.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="flex h-8 w-8 items-center justify-center rounded-[8px] border border-line bg-panel text-muted hover:text-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-4 text-[13px]">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-faint">策略说明</div>
                <p className="mt-1 leading-relaxed text-text">{selected.description}</p>
              </div>
              <div className="rounded-[12px] border border-line bg-panel p-3.5">
                <div className="text-[11px] uppercase tracking-wider text-lime">触发条件</div>
                <p className="mt-1 text-text">{selected.trigger_condition || '—'}</p>
              </div>
              <div className="rounded-[12px] border border-line bg-panel p-3.5">
                <div className="text-[11px] uppercase tracking-wider text-faint">执行步骤</div>
                <ol className="mt-2 list-decimal space-y-1 pl-4 text-text">
                  {(selected.steps || []).map((st, i) => (
                    <li key={i}>{st}</li>
                  ))}
                </ol>
              </div>
              <div className="rounded-[12px] border border-[rgba(255,181,71,0.3)] bg-[rgba(255,181,71,0.06)] p-3.5">
                <div className="text-[11px] uppercase tracking-wider text-amber">放弃条件</div>
                <p className="mt-1 text-text">{selected.abandon_condition || '—'}</p>
              </div>
            </div>

            <div className="flex shrink-0 items-center justify-between border-t border-line px-6 py-4">
              <button
                type="button"
                onClick={async () => {
                  await onDeleteStrategy(selected.id)
                  setSelected(null)
                }}
                className="inline-flex items-center gap-1.5 rounded-[10px] border border-line-strong bg-panel px-3 py-2 text-[12px] text-amber hover:bg-ink"
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除策略
              </button>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="rounded-[10px] bg-lime px-4 py-2 text-[12px] font-semibold text-ink"
              >
                关闭
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Create Strategy Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/60" onClick={() => setCreateOpen(false)} />
          <form
            onSubmit={handleCreate}
            className="relative z-10 flex max-h-[90dvh] w-full max-w-[480px] flex-col overflow-hidden rounded-[16px] border border-line-strong bg-raised shadow-xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-line px-6 py-4">
              <h3 className="font-display text-[17px] font-semibold text-text">新增策略条目</h3>
              <button type="button" onClick={() => setCreateOpen(false)} className="text-muted hover:text-text">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto px-6 py-4 text-[13px]">
              <div>
                <label className="mb-1 block text-muted">策略名称</label>
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：古典共和切殖民卡暴铺"
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-muted">类别</label>
                  <select
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  >
                    {STRATEGY_CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-muted">优先级 (1-100)</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={priority}
                    onChange={(e) => setPriority(Number(e.target.value))}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-muted">触发条件</label>
                <input
                  value={trigger}
                  onChange={(e) => setTrigger(e.target.value)}
                  placeholder="例如：解锁政治哲学且当前城市 <= 4"
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                />
              </div>
              <div>
                <label className="mb-1 block text-muted">步骤（每行一步）</label>
                <textarea
                  rows={2}
                  value={stepsText}
                  onChange={(e) => setStepsText(e.target.value)}
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                />
              </div>
              <div>
                <label className="mb-1 block text-muted">放弃条件</label>
                <input
                  value={abandon}
                  onChange={(e) => setAbandon(e.target.value)}
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                />
              </div>
              <div>
                <label className="mb-1 block text-muted">简要描述</label>
                <input
                  value={desc}
                  onChange={(e) => setDesc(e.target.value)}
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                />
              </div>
            </div>

            <div className="flex shrink-0 justify-end gap-2.5 border-t border-line px-6 py-4">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-[10px] border border-line-strong bg-panel px-4 py-2 text-[13px] text-muted"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-[10px] bg-lime px-4 py-2 text-[13px] font-semibold text-ink"
              >
                保存到 PostgreSQL
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
