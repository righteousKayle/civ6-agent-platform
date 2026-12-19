import { useEffect } from 'react'
import { X } from 'lucide-react'
import type { DisplaySettings } from '../types'
import { Switch } from './Switch'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
  settings: DisplaySettings
  onChange: (next: DisplaySettings) => void
  onReset: () => void
}

export function SettingsDrawer({
  open,
  onClose,
  settings,
  onChange,
  onReset,
}: SettingsDrawerProps) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/55 transition-opacity"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="界面显示设置"
        className="relative z-10 flex h-full w-full max-w-[380px] flex-col border-l border-line bg-raised p-6 shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
      >
        <div className="flex items-center justify-between border-b border-line pb-4">
          <div>
            <h2 className="font-display text-[18px] font-semibold text-text">显示设置</h2>
            <p className="text-[12px] text-muted">管理小文控制台的动效与信息密度</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="flex h-8 w-8 items-center justify-center rounded-[10px] border border-line bg-panel text-muted hover:border-line-strong hover:text-text"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="mt-5 flex-1 space-y-5 overflow-y-auto pr-1">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[14px] font-medium text-text">图表与数字动画</div>
              <div className="text-[12px] text-muted">开启 KPI 数字递增与 SVG 曲线过渡</div>
            </div>
            <Switch
              checked={settings.animateCharts}
              onChange={(v) => onChange({ ...settings, animateCharts: v })}
              label="图表与数字动画"
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[14px] font-medium text-text">默认展开工具载荷</div>
              <div className="text-[12px] text-muted">在思考链路中默认展开工具调用的 JSON 明细</div>
            </div>
            <Switch
              checked={settings.showToolPayloadsByDefault}
              onChange={(v) => onChange({ ...settings, showToolPayloadsByDefault: v })}
              label="默认展开工具载荷"
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[14px] font-medium text-text">紧凑回合列表</div>
              <div className="text-[12px] text-muted">减小回合行高以同屏查看更多回合记录</div>
            </div>
            <Switch
              checked={settings.compactRows}
              onChange={(v) => onChange({ ...settings, compactRows: v })}
              label="紧凑回合列表"
            />
          </div>
        </div>

        <div className="border-t border-line pt-4">
          <button
            type="button"
            onClick={onReset}
            className="w-full rounded-[10px] border border-line-strong bg-panel py-2.5 text-[13px] font-medium text-text hover:bg-ink"
          >
            恢复默认显示设置
          </button>
        </div>
      </aside>
    </div>
  )
}
