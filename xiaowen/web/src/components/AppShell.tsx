import { useState, type ReactNode } from 'react'
import {
  ArrowRight,
  BookOpen,
  ChartNoAxesCombined,
  Check,
  Database,
  FolderPlus,
  RefreshCw,
  Scale,
  ShieldAlert,
  X,
} from 'lucide-react'
import type { Book, Health, State } from '../api'

export type NavTab = 'workspace' | 'training' | 'evaluation'

interface AppShellProps {
  activeNav: NavTab
  onSelectNav: (nav: NavTab) => void
  books: Book[]
  selectedBook: string
  onSelectBook: (name: string) => void
  onCreateBook: (name: string) => Promise<void>
  state?: State
  health?: Health
  busy: boolean
  checking: boolean
  onRefresh: () => void
  children: ReactNode
}

const PAGE_META: Record<
  NavTab,
  { title: string; subtitle: string; nextNav?: { id: NavTab; label: string } }
> = {
  workspace: {
    title: '教学工作台',
    subtitle: '实时采集文明 VI 多选局面、记录人工与教练示范并核验实机回执',
    nextNav: { id: 'training', label: '查看训练' },
  },
  training: {
    title: '模型训练',
    subtitle: '基于已确认实机示范运行行为克隆，跟踪训练损失、KL 散度与留出集准确率',
    nextNav: { id: 'evaluation', label: '查看评测' },
  },
  evaluation: {
    title: '独立评测',
    subtitle: '查看独立裁判配对晋级、自主完赛与神级 60 局验收记录及门槛状态',
  },
}

export function AppShell({
  activeNav,
  onSelectNav,
  books,
  selectedBook,
  onSelectBook,
  onCreateBook,
  state,
  health,
  busy,
  checking,
  onRefresh,
  children,
}: AppShellProps) {
  const [creating, setCreating] = useState(false)
  const [newBookName, setNewBookName] = useState('')
  const navItems: Array<{
    id: NavTab
    label: string
    icon: typeof BookOpen
    badge?: string
  }> = [
    {
      id: 'workspace',
      label: '教学工作台',
      icon: BookOpen,
      badge: state ? String(state.records.length) : undefined,
    },
    {
      id: 'training',
      label: '模型训练',
      icon: ChartNoAxesCombined,
      badge: state ? String(Object.keys(state.models).length) : undefined,
    },
    {
      id: 'evaluation',
      label: '独立评测',
      icon: Scale,
      badge: state ? String(state.trials.length) : undefined,
    },
  ]

  const meta = PAGE_META[activeNav]

  return (
    <div className="min-h-screen md:h-screen md:overflow-hidden bg-ink text-text lg:grid lg:grid-cols-[248px_1fr] md:grid md:grid-cols-[72px_1fr]">
      {/* Desktop / Tablet Sidebar */}
      <aside className="hidden md:flex h-full flex-col overflow-y-auto border-r border-line bg-ink px-3 lg:px-4 py-5 select-none">
        {/* Brand Mark */}
        <div className="flex items-center gap-2.5 px-1">
          <svg width="28" height="28" viewBox="0 0 28 28" fill="none" className="shrink-0">
            <rect width="28" height="28" rx="8" fill="#C6FF3D" />
            <polyline
              points="5,15 10,15 12,9 16,19 18,13 23,13"
              stroke="#0B0F14"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <div className="hidden lg:flex items-baseline gap-2">
            <span className="font-display text-[18px] font-semibold tracking-tight text-text">
              小文
            </span>
            <span className="font-mono text-[11px] font-medium text-lime">V1</span>
          </div>
        </div>

        {/* Navigation Group */}
        <div className="mt-7 flex-1">
          <div className="hidden lg:block px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-faint">
            学习工作台
          </div>
          <nav className="space-y-1" aria-label="主导航">
            {navItems.map((item) => {
              const Icon = item.icon
              const active = activeNav === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectNav(item.id)}
                  title={item.label}
                  className={`relative flex h-10 w-full items-center justify-center lg:justify-between rounded-[10px] px-2 lg:px-3 text-[14px] font-medium transition-colors duration-200 ${
                    active
                      ? 'bg-raised text-text'
                      : 'text-muted hover:bg-raised/60 hover:text-text'
                  }`}
                >
                  {active && (
                    <span className="absolute left-0 top-1/2 h-[18px] w-[2px] -translate-y-1/2 rounded-r bg-lime" />
                  )}
                  <span className="flex items-center gap-3">
                    <Icon
                      className={`h-[18px] w-[18px] shrink-0 ${active ? 'text-lime' : 'text-muted'}`}
                      strokeWidth={1.75}
                    />
                    <span className="hidden lg:inline">{item.label}</span>
                  </span>
                  {item.badge !== undefined && (
                    <span
                      className={`hidden lg:inline-flex rounded-full px-2 py-0.5 font-mono text-[11px] num ${
                        active ? 'bg-ink text-lime' : 'bg-panel text-muted'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          {/* Compact Runtime Diagnostics in Sidebar (Desktop) */}
          <div className="mt-7 hidden lg:block">
            <div className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-faint">
              服务链路
            </div>
            <div className="space-y-1.5 rounded-[12px] border border-line bg-panel/70 p-3 text-[12px]">
              {[
                ['日志采集', health?.collector.connected],
                ['FireTuner', health?.game.ready],
                ['Qwen 35B', health?.coach.ready],
              ].map(([name, ok]) => (
                <div key={String(name)} className="flex items-center justify-between">
                  <span className="text-muted">{name}</span>
                  <span className="flex items-center gap-1.5 font-mono text-[11px]">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        health ? (ok ? 'bg-lime' : 'bg-amber') : 'bg-faint'
                      }`}
                    />
                    <span className={ok ? 'text-lime' : health ? 'text-amber' : 'text-faint'}>
                      {health ? (ok ? '在线' : '离线') : '检测中'}
                    </span>
                  </span>
                </div>
              ))}
              {health?.compute && (
                <div className="flex items-center justify-between border-t border-line pt-1.5">
                  <span className="text-muted">算力</span>
                  <span
                    className={`truncate max-w-[125px] font-mono text-[11px] ${
                      health.compute.cuda ? 'text-lime' : 'text-muted'
                    }`}
                    title={health.compute.device || 'CPU'}
                  >
                    {health.compute.cuda ? 'CUDA 就绪' : 'CPU 模式'}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Bottom Runtime Status */}
        <div className="mt-auto border-t border-line pt-4">
          <div className="hidden lg:block space-y-2 px-1">
            {state && (
              <div
                className={`flex items-center gap-2 rounded-[10px] border px-2.5 py-2 text-[12px] ${
                  state.synthetic
                    ? 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.08)] text-amber'
                    : state.allowSubmit
                      ? 'border-[rgba(198,255,61,0.3)] bg-[rgba(198,255,61,0.06)] text-lime'
                      : 'border-line bg-panel text-muted'
                }`}
              >
                {state.synthetic ? (
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate font-medium">
                  {state.synthetic
                    ? '合成试验 · 仅开发验证'
                    : state.allowSubmit
                      ? '已开放实机教学提交'
                      : '实机只读观察模式'}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between px-1 font-mono text-[11px] text-faint">
              <span>协议</span>
              <span>xw.agent.v1.0</span>
            </div>
          </div>
          <div className="flex justify-center lg:hidden">
            <span
              title={
                state?.synthetic
                  ? '合成试验'
                  : state?.allowSubmit
                    ? '已开放教学提交'
                    : '实机观察模式'
              }
              className={`h-2.5 w-2.5 rounded-full ${
                state?.synthetic ? 'bg-amber' : state?.allowSubmit ? 'bg-lime' : 'bg-muted'
              }`}
            />
          </div>
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="flex min-w-0 flex-col md:h-full md:overflow-hidden pb-20 md:pb-0">
        {/* Sticky / Fixed 72px Frosted TopBar */}
        <header className="sticky top-0 md:static shrink-0 z-30 flex min-h-[72px] flex-wrap items-center justify-between gap-3 border-b border-line bg-[rgba(11,15,20,0.86)] px-4 py-2.5 md:px-8 backdrop-blur-md">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-display text-[20px] md:text-[22px] font-semibold tracking-tight text-text">
                {meta.title}
              </h1>
              <span className="hidden sm:inline-flex items-center rounded-full border border-line bg-panel px-2.5 py-0.5 font-mono text-[11px] text-muted">
                小文 · Agent V1
              </span>
              {state?.synthetic && (
                <span className="inline-flex items-center rounded-full border border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.12)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-amber">
                  合成数据
                </span>
              )}
              {state && !state.synthetic && state.allowSubmit && (
                <span className="inline-flex items-center rounded-full border border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.10)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-lime">
                  实机提交已开放
                </span>
              )}
            </div>
            <p className="truncate text-[12px] md:text-[13px] text-muted">{meta.subtitle}</p>
          </div>

          {/* Right Action Controls */}
          <div className="flex flex-wrap items-center gap-2">
            {books.length > 0 && (
              <div className="flex items-center gap-1.5 rounded-[10px] border border-line bg-panel px-2.5 py-1.5">
                <Database className="h-3.5 w-3.5 shrink-0 text-lime" strokeWidth={1.75} />
                <select
                  aria-label="教学库"
                  disabled={busy}
                  value={selectedBook}
                  onChange={(e) => onSelectBook(e.target.value)}
                  className="max-w-[160px] sm:max-w-[200px] truncate bg-panel text-[13px] font-medium text-text focus:outline-none disabled:opacity-50"
                >
                  {books.map((b) => (
                    <option key={b.name} value={b.name} className="bg-panel text-text">
                      {b.synthetic ? '合成' : '实机'} · {b.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {creating ? (
              <form
                className="flex items-center gap-1.5 rounded-[10px] border border-lime/50 bg-panel px-2 py-1"
                onSubmit={(e) => {
                  e.preventDefault()
                  const trimmed = newBookName.trim()
                  if (!trimmed) return
                  void onCreateBook(trimmed).then(() => {
                    setNewBookName('')
                    setCreating(false)
                  })
                }}
              >
                <input
                  value={newBookName}
                  onChange={(e) => setNewBookName(e.target.value)}
                  placeholder="新库名，如 dev-02"
                  pattern="[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}"
                  required
                  className="w-32 bg-ink rounded-[6px] border border-line px-2 py-1 text-[12px] text-text placeholder:text-faint focus:border-lime focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={busy || !newBookName.trim()}
                  className="h-7 rounded-[6px] bg-lime px-2 text-[12px] font-semibold text-ink disabled:opacity-40"
                >
                  创建
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCreating(false)
                    setNewBookName('')
                  }}
                  aria-label="取消新建库"
                  className="h-7 rounded-[6px] px-1.5 text-muted hover:text-text"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => setCreating(true)}
                title="新建独立实机教学库"
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line bg-panel px-2.5 text-[13px] font-medium text-muted transition-colors hover:border-lime/50 hover:text-lime disabled:opacity-50"
              >
                <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span className="hidden xl:inline">新建库</span>
              </button>
            )}

            <button
              type="button"
              onClick={onRefresh}
              disabled={checking}
              title="刷新状态与教学数据"
              className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line bg-panel px-3 text-[13px] font-medium text-muted transition-colors hover:border-line-strong hover:text-text disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${checking ? 'animate-spin text-lime' : ''}`}
                strokeWidth={1.75}
              />
              <span className="hidden sm:inline">刷新</span>
            </button>

            {meta.nextNav && (
              <button
                type="button"
                onClick={() => onSelectNav(meta.nextNav!.id)}
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line bg-raised px-3 text-[13px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime"
              >
                <span>{meta.nextNav.label}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>
        </header>

        {/* Scrollable Workspace Content */}
        <main className="flex flex-1 min-h-0 flex-col md:overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[1360px] flex-1 flex-col gap-4 px-4 py-5 md:px-8 md:py-5">
            {children}

            {/* Mobile Footer */}
            {state && (
              <footer className="mt-4 flex items-center justify-between border-t border-line pt-4 text-[12px] text-faint md:hidden">
                <span>
                  {state.synthetic
                    ? '合成试验 · 仅用于开发验证'
                    : state.allowSubmit
                      ? '已开放教学提交'
                      : '实机观察模式'}
                </span>
                <span className="font-mono">xw.agent.v1.0</span>
              </footer>
            )}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="移动端导航"
        className="fixed bottom-0 left-0 right-0 z-40 grid h-16 grid-cols-3 border-t border-line bg-[rgba(11,15,20,0.94)] backdrop-blur-md md:hidden"
      >
        {navItems.map((item) => {
          const Icon = item.icon
          const active = activeNav === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectNav(item.id)}
              className={`flex flex-col items-center justify-center gap-1 transition-colors ${
                active ? 'text-text' : 'text-faint'
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? 'text-lime' : ''}`} strokeWidth={1.75} />
              <span className="text-[11px] font-medium">{item.label}</span>
            </button>
          )
        })}
      </nav>
    </div>
  )
}
