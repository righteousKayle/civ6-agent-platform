import type { ReactNode } from 'react'
import {
  History,
  BookOpen,
  Layers,
  Settings,
  Swords,
} from 'lucide-react'
import { BRAND } from '../content'
import type { NavSection } from '../types'

interface AppShellProps {
  activeNav: NavSection
  onSelectNav: (nav: NavSection) => void
  pageTitle: string
  pageSubtitle: string
  ongoingCount: number
  strategyCount: number
  wikiCount: number
  onOpenSettings: () => void
  children: ReactNode
}

export function AppShell({
  activeNav,
  onSelectNav,
  pageTitle,
  pageSubtitle,
  ongoingCount,
  strategyCount,
  wikiCount,
  onOpenSettings,
  children,
}: AppShellProps) {
  const navItems: Array<{
    id: NavSection
    label: string
    icon: typeof Swords
    badge?: string
  }> = [
    { id: 'matches', label: '对局记录', icon: Swords, badge: String(ongoingCount) },
    { id: 'learning', label: '复盘与学习', icon: History },
    { id: 'strategies', label: '策略库', icon: Layers, badge: String(strategyCount) },
    { id: 'wiki', label: '文明 6 知识', icon: BookOpen, badge: String(wikiCount) },
  ]

  return (
    <div className="min-h-screen bg-ink text-text lg:grid lg:grid-cols-[248px_1fr] md:grid md:grid-cols-[72px_1fr]">
      {/* Desktop / Tablet Sidebar */}
      <aside className="hidden md:flex sticky top-0 h-screen flex-col border-r border-line bg-ink px-3 lg:px-4 py-5 select-none">
        {/* Brand mark */}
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
              {BRAND.name}
            </span>
            <span className="font-mono text-[11px] text-lime">AI</span>
          </div>
        </div>

        {/* Navigation Groups */}
        <div className="mt-7 flex-1">
          <div className="hidden lg:block px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-faint">
            助手工作台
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
                    <span className="hidden lg:inline-flex rounded-full bg-panel px-2 py-0.5 font-mono text-[11px] text-muted num">
                      {item.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>
        </div>

        {/* Bottom System Control */}
        <div className="mt-auto border-t border-line pt-4">
          <div className="hidden lg:block px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-faint">
            系统控制
          </div>
          <button
            type="button"
            onClick={onOpenSettings}
            title="显示设置"
            className="flex h-10 w-full items-center justify-center lg:justify-start gap-3 rounded-[10px] px-2 lg:px-3 text-[14px] font-medium text-muted transition-colors hover:bg-raised/60 hover:text-text"
          >
            <Settings className="h-[18px] w-[18px] shrink-0" strokeWidth={1.75} />
            <span className="hidden lg:inline">显示设置</span>
          </button>
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="flex min-w-0 flex-col pb-20 md:pb-0">
        {/* Sticky 72px Frosted TopBar */}
        <header className="sticky top-0 z-30 flex min-h-[72px] items-center justify-between gap-4 border-b border-line bg-[rgba(11,15,20,0.78)] px-4 md:px-8 backdrop-blur-md">
          <div className="min-w-0 py-2">
            <div className="flex items-center gap-2.5">
              <h1 className="truncate font-display text-[20px] md:text-[22px] font-semibold tracking-tight text-text">
                {pageTitle}
              </h1>
              <span className="hidden sm:inline-flex items-center rounded-full border border-line bg-panel px-2.5 py-0.5 font-mono text-[11px] text-muted">
                {BRAND.name} · {BRAND.subtitle}
              </span>
            </div>
            <p className="truncate text-[12px] md:text-[13px] text-muted">{pageSubtitle}</p>
          </div>
        </header>

        {/* Main Workspace Container */}
        <main className="mx-auto w-full max-w-[1320px] flex-1 px-4 py-5 md:px-8 md:py-7">
          {children}

          {/* Footer Strip */}
          <footer className="mt-8 flex flex-col gap-2 border-t border-line pt-4 text-[12px] text-faint sm:flex-row sm:items-center sm:justify-between">
            <div>
              {BRAND.name} · {BRAND.subtitle} · 数据存储于 PostgreSQL
            </div>
            <div className="flex items-center gap-3 font-mono">
              <span>{BRAND.version}</span>
              <a
                href={BRAND.creditUrl}
                target="_blank"
                rel="noreferrer"
                className="text-muted hover:text-lime transition-colors"
              >
                {BRAND.creditLabel}
              </a>
            </div>
          </footer>
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="移动端导航"
        className="fixed bottom-0 left-0 right-0 z-40 grid h-16 grid-cols-5 border-t border-line bg-[rgba(11,15,20,0.92)] backdrop-blur-md md:hidden"
      >
        {navItems.map((item) => {
          const Icon = item.icon
          const active = activeNav === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectNav(item.id)}
              className={`flex flex-col items-center justify-center gap-1 ${
                active ? 'text-text' : 'text-faint'
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? 'text-lime' : ''}`} strokeWidth={1.75} />
              <span className="text-[11px]">{item.label}</span>
            </button>
          )
        })}
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex flex-col items-center justify-center gap-1 text-faint"
        >
          <Settings className="h-4 w-4" strokeWidth={1.75} />
          <span className="text-[11px]">设置</span>
        </button>
      </nav>
    </div>
  )
}
