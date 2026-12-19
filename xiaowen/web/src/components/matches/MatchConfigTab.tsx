import { useEffect, useMemo, useState } from 'react'
import { Check, Cpu, Info, Save, Search } from 'lucide-react'
import {
  ACTION_MODES,
  BRAND,
  THINKING_INTENSITIES,
  THINKING_SCOPES,
  VICTORY_GOALS,
} from '../../content'
import type { MatchConfig, StrategyItem } from '../../types'
import { Switch } from '../Switch'

interface MatchConfigTabProps {
  config: MatchConfig
  strategies: StrategyItem[]
  modelPreset?: string
  onSave: (next: MatchConfig) => Promise<void>
  confirmingImport?: boolean
}

export function MatchConfigTab({ config, strategies, modelPreset, onSave, confirmingImport = false }: MatchConfigTabProps) {
  const [draft, setDraft] = useState<MatchConfig>(config)
  const [styleTagsInput, setStyleTagsInput] = useState(config.style_tags.join(', '))
  const [constraintsInput, setConstraintsInput] = useState(config.hard_constraints.join('\n'))
  const [strategyQuery, setStrategyQuery] = useState('')
  const [saving, setSaving] = useState(false)

  const filteredStrategies = useMemo(() => {
    const q = strategyQuery.trim().toLowerCase()
    if (!q) return strategies
    return strategies.filter(
      (st) =>
        st.title.toLowerCase().includes(q) ||
        st.trigger_condition.toLowerCase().includes(q) ||
        st.category.toLowerCase().includes(q)
    )
  }, [strategies, strategyQuery])

  useEffect(() => {
    setDraft(config)
    setStyleTagsInput(config.style_tags.join(', '))
    setConstraintsInput(config.hard_constraints.join('\n'))
  }, [config])

  const toggleScope = (scopeId: string) => {
    const exists = draft.thinking_scope.includes(scopeId)
    const next = exists
      ? draft.thinking_scope.filter((s) => s !== scopeId)
      : [...draft.thinking_scope, scopeId]
    setDraft({ ...draft, thinking_scope: next.length ? next : ['tactical'] })
  }

  const toggleStrategyForMatch = (stratId: string, active: boolean) => {
    const disabled = new Set(draft.disabled_strategy_ids)
    if (active) {
      disabled.delete(stratId)
    } else {
      disabled.add(stratId)
    }
    setDraft({ ...draft, disabled_strategy_ids: Array.from(disabled) })
  }

  const handleSave = async (override?: Partial<MatchConfig>) => {
    if (saving || (confirmingImport && !draft.victory_goal)) return
    setSaving(true)
    try {
      const payload: MatchConfig = {
        ...draft,
        ...(override || {}),
        style_tags: styleTagsInput
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        hard_constraints: constraintsInput
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      }
      await onSave(payload)
    } finally {
      setSaving(false)
    }
  }

  return (
    <fieldset disabled={saving} className="space-y-5">
      {/* Global Model Read-Only Notice (explicitly no model config here) */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-line bg-panel px-5 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
            <Cpu className="h-4 w-4" strokeWidth={1.75} />
          </div>
          <div>
            <div className="text-[13px] font-medium text-text">
              推理模型沿用全局配置：<span className="font-mono text-lime">{modelPreset || BRAND.globalModelLabel}</span>
            </div>
            <div className="text-[12px] text-muted">
              本页仅管理当前对局的策略挂载、意图风格、思考参数与执行方式，不单独覆盖模型。
            </div>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-raised px-3 py-1 font-mono text-[11px] text-muted">
          <Info className="h-3.5 w-3.5 text-lime" />
          全局预设生效中
        </span>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left column: Intent Style + Action Mode */}
        <div className="space-y-5 lg:col-span-6">
          {/* Intent & Playstyle */}
          <section className="rounded-[16px] border border-line bg-panel p-5">
            <h3 className="font-display text-[16px] font-semibold text-text">意图风格与硬约束</h3>
            <p className="mt-0.5 text-[12px] text-muted">决定小文推演时的胜利路线优先级与边界红线</p>

            <div className="mt-4 space-y-4">
              <div>
                <div className="mb-1.5 text-[12px] text-muted">胜利目标{confirmingImport && "（必选）"}</div>
                <div className="flex flex-wrap gap-2">
                  {VICTORY_GOALS.map((goal) => {
                    const active = draft.victory_goal === goal
                    return (
                      <button
                        key={goal}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setDraft({ ...draft, victory_goal: goal })}
                        className={`rounded-[9px] border px-3 py-1.5 text-[13px] font-medium transition-colors ${
                          active
                            ? 'border-lime bg-lime text-ink'
                            : 'border-line-strong bg-raised text-muted hover:text-text'
                        }`}
                      >
                        {goal}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] text-muted">意图风格描述</label>
                <input
                  value={draft.intent_style}
                  onChange={(e) => setDraft({ ...draft, intent_style: e.target.value })}
                  placeholder="例如：防守反击 · 稳步攀科"
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-[13px] text-text"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] text-muted">风格偏好标签（逗号分隔）</label>
                <input
                  value={styleTagsInput}
                  onChange={(e) => setStyleTagsInput(e.target.value)}
                  placeholder="边城优先防御, 不主动挑起早战"
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-[13px] text-text"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] text-muted">硬约束红线（每行一条）</label>
                <textarea
                  rows={3}
                  value={constraintsInput}
                  onChange={(e) => setConstraintsInput(e.target.value)}
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-[13px] text-text"
                />
              </div>
            </div>
          </section>

          {/* Action Execution Mode */}
          <section className="rounded-[16px] border border-line bg-panel p-5">
            <h3 className="font-display text-[16px] font-semibold text-text">执行动作模式</h3>
            <p className="mt-0.5 text-[12px] text-muted">控制小文在给出单位最终操作建议后如何执行</p>

            <div className="mt-4 space-y-2.5">
              {ACTION_MODES.map((mode) => {
                const active = draft.action_mode === mode.id
                return (
                  <button
                    key={mode.id}
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setDraft({ ...draft, action_mode: mode.id })
                      if (!confirmingImport) void handleSave({ action_mode: mode.id })
                    }}
                    className={`flex w-full items-start justify-between gap-3 rounded-[12px] border p-3.5 text-left transition-all ${
                      active
                        ? 'border-lime bg-[rgba(198,255,61,0.08)]'
                        : 'border-line bg-raised/50 hover:border-line-strong'
                    }`}
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className={`text-[14px] font-semibold ${active ? 'text-lime' : 'text-text'}`}>
                          {mode.label}
                        </span>
                        <span className="font-mono text-[11px] text-faint">{mode.id}</span>
                      </div>
                      <p className="mt-1 text-[12px] text-muted">{mode.desc}</p>
                    </div>
                    <div
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        active ? 'border-lime bg-lime text-ink' : 'border-line-strong bg-ink'
                      }`}
                    >
                      {active && <Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
                    </div>
                  </button>
                )
              })}
            </div>
          </section>
        </div>

        {/* Right column: Thinking Intensity/Scope + Strategy Loader */}
        <div className="space-y-5 lg:col-span-6">
          {/* Thinking Intensity & Scope */}
          <section className="rounded-[16px] border border-line bg-panel p-5">
            <h3 className="font-display text-[16px] font-semibold text-text">思考强度与思考范围</h3>
            <p className="mt-0.5 text-[12px] text-muted">调整 Agent 在每回合思考链中的检索深度与分析维度</p>

            <div className="mt-4">
              <div className="mb-2 text-[12px] text-muted">思考强度</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {THINKING_INTENSITIES.map((item) => {
                  const active = draft.thinking_intensity === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setDraft({ ...draft, thinking_intensity: item.id })}
                      className={`rounded-[12px] border p-3 text-left transition-all ${
                        active
                          ? 'border-lime bg-[rgba(198,255,61,0.08)]'
                          : 'border-line bg-raised/50 hover:border-line-strong'
                      }`}
                    >
                      <div className={`text-[14px] font-semibold ${active ? 'text-lime' : 'text-text'}`}>
                        {item.label}
                      </div>
                      <div className="mt-1 text-[11px] leading-relaxed text-muted">{item.desc}</div>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="mt-5">
              <div className="mb-2 text-[12px] text-muted">思考范围（多选）</div>
              <div className="flex flex-wrap gap-2">
                {THINKING_SCOPES.map((sc) => {
                  const active = draft.thinking_scope.includes(sc.id)
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      onClick={() => toggleScope(sc.id)}
                      className={`inline-flex items-center gap-1.5 rounded-[10px] border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        active
                          ? 'border-lime bg-[rgba(198,255,61,0.12)] text-lime'
                          : 'border-line-strong bg-raised text-muted hover:text-text'
                      }`}
                    >
                      <Check className={`h-3.5 w-3.5 ${active ? 'opacity-100' : 'opacity-25'}`} />
                      {sc.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="mt-5 flex items-center justify-between gap-4 border-t border-line pt-4">
              <div>
                <div className="text-[13px] font-medium text-text">启用本局持久化长期战略规划</div>
                <div className="mt-0.5 text-[11.5px] text-muted">
                  维护跨回合阶段目标、里程碑、资源预留与十回合承诺回流（关闭时回退为 v0.0.2 基线，便于同档 A/B 对照）
                </div>
              </div>
              <Switch
                checked={draft.enable_long_term_plan !== false}
                onChange={(checked) => setDraft({ ...draft, enable_long_term_plan: checked })}
                label="启用长期战略规划"
              />
            </div>
          </section>

          {/* Strategy Default Load All + Per-Strategy Override */}
          <section className="rounded-[16px] border border-line bg-panel p-5">
            <div className="flex items-center justify-between gap-4 border-b border-line pb-4">
              <div>
                <h3 className="font-display text-[16px] font-semibold text-text">对局策略加载</h3>
                <p className="mt-0.5 text-[12px] text-muted">
                  本局可从已启用的策略中按回合选用，也可以单独屏蔽某条策略
                </p>
              </div>
              <Switch
                checked={draft.load_all_strategies}
                onChange={(v) => setDraft({ ...draft, load_all_strategies: v })}
                label="允许按需加载策略"
              />
            </div>

            <div className="mt-3 flex items-center justify-between gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <input
                  value={strategyQuery}
                  onChange={(e) => setStrategyQuery(e.target.value)}
                  placeholder="快速筛选策略名称或触发条件…"
                  className="w-full rounded-[9px] border border-line bg-ink py-1.5 pl-8 pr-2.5 text-[12px] text-text placeholder:text-faint"
                />
              </div>
              <span className="shrink-0 font-mono text-[11px] text-faint num">
                {filteredStrategies.length} / {strategies.length}
              </span>
            </div>

            <div className="mt-2.5 max-h-[300px] space-y-2 overflow-y-auto pr-1">
              {filteredStrategies.map((st) => {
                const isDisabledInMatch = draft.disabled_strategy_ids.includes(st.id)
                const active = draft.load_all_strategies ? !isDisabledInMatch && st.enabled : false
                return (
                  <div
                    key={st.id}
                    className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-ink/60 px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-text">{st.title}</span>
                        <span className="font-mono text-[11px] text-faint">P{st.priority}</span>
                      </div>
                      <div className="truncate text-[11px] text-muted">{st.trigger_condition}</div>
                    </div>
                    <Switch
                      checked={active}
                      disabled={!draft.load_all_strategies || !st.enabled}
                      onChange={(next) => toggleStrategyForMatch(st.id, next)}
                      label={`在本局启用 ${st.title}`}
                    />
                  </div>
                )
              })}
            </div>
          </section>
        </div>
      </div>

      {/* Sticky Save Bar */}
      <div className="sticky bottom-0 z-10 -mx-1 flex justify-end rounded-[12px] border border-line/80 bg-[rgba(11,15,20,0.9)] px-4 py-3 backdrop-blur-md">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || (confirmingImport && !draft.victory_goal)}
          className="inline-flex items-center gap-2 rounded-[10px] bg-lime px-5 py-2.5 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <Save className="h-4 w-4" strokeWidth={2} />
          {confirmingImport ? (saving ? '接入实机中…' : '确认配置并接入实机') : (saving ? '保存中...' : '保存对局配置到 PostgreSQL')}
        </button>
      </div>
    </fieldset>
  )
}
