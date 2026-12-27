import { useEffect, useState } from 'react'
import {
  BrainCircuit,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Layers,
  Plus,
  RefreshCw,
  ScanEye,
  Send,
  Sparkles,
  TriangleAlert,
  UserCheck,
} from 'lucide-react'
import {
  choiceLabel,
  scopes,
  statuses,
  type DaggerItem,
  type DaggerResult,
  type Decision,
  type Entry,
  type Health,
  type State,
} from '../api'
import { KpiCard } from './KpiCard'
import { SegmentedControl } from './SegmentedControl'

export type ActionFn = (op: string, body: object) => Promise<any>

const INPUT_CLS =
  'w-full min-w-0 rounded-[10px] border border-line bg-ink px-3 py-2 text-[13px] text-text placeholder:text-faint transition-colors focus:border-lime focus:outline-none disabled:opacity-50'

function statusTone(row: Entry): { label: string; cls: string } {
  if (row.receipt) {
    const s = row.receipt.status
    const label = statuses[s] || s
    if (s === 'confirmed') {
      return {
        label,
        cls: 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.10)] text-lime',
      }
    }
    if (s === 'rejected' || s === 'blocked') {
      return {
        label,
        cls: 'border-[rgba(255,181,71,0.40)] bg-[rgba(255,181,71,0.12)] text-amber',
      }
    }
    return {
      label,
      cls: 'border-[rgba(255,181,71,0.30)] bg-[rgba(255,181,71,0.08)] text-amber',
    }
  }
  if (row.proposals.teacher) {
    return {
      label: '教练已标',
      cls: 'border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.08)] text-lime',
    }
  }
  if (row.proposals.human) {
    return {
      label: '人工已标',
      cls: 'border-line-strong bg-raised text-text',
    }
  }
  return {
    label: '待标注',
    cls: 'border-line bg-raised text-muted',
  }
}

function CapturePanel({
  health,
  act,
  busy,
  collapsible = false,
}: {
  health?: Health
  act: ActionFn
  busy: boolean
  collapsible?: boolean
}) {
  const [scope, setScope] = useState('research')
  const [split, setSplit] = useState<'train' | 'dev'>('train')
  const [expanded, setExpanded] = useState(true)
  const available = health?.game.choices
  const choices = available?.[scope] ?? []

  useEffect(() => {
    if (available && !available[scope] && Object.keys(available).length) {
      setScope(Object.keys(available)[0])
    }
  }, [available, scope])

  const needsSubject = !['research', 'civic'].includes(scope)

  return (
    <section className="rounded-[16px] border border-line bg-panel p-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
            <Plus className="h-4 w-4" strokeWidth={2} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-text">采集局面</h2>
              <span className="rounded-full border border-[rgba(198,255,61,0.30)] bg-[rgba(198,255,61,0.08)] px-2 py-0.5 font-mono text-[11px] text-lime">
                单步教学
              </span>
            </div>
            <p className="text-[12px] text-muted">从当前实机回合抓取合法候选与可见上下文</p>
          </div>
        </div>
        {collapsible && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-[8px] border border-line bg-ink px-2.5 text-[12px] text-muted transition-colors hover:border-line-strong hover:text-text"
          >
            <span>{expanded ? '收起' : '展开'}</span>
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {expanded && (
        <div className="mt-4 space-y-4">
          <form
            className="space-y-3.5"
            onSubmit={(e) => {
              e.preventDefault()
              const data = Object.fromEntries(new FormData(e.currentTarget))
              void act('capture', {
                ...data,
                scope,
                split,
                subject: needsSubject ? Number(data.subject) : null,
              })
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                <span>决策范围</span>
                <select
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  className={INPUT_CLS}
                >
                  {Object.entries(scopes).map(([k, v]) => {
                    const availCount = available?.[k]?.length
                    return (
                      <option
                        key={k}
                        value={k}
                        disabled={!!available && !available[k]}
                        className="bg-panel text-text"
                      >
                        {v}
                        {availCount ? ` (${availCount})` : ''}
                      </option>
                    )
                  })}
                </select>
              </label>

              {needsSubject ? (
                <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                  <span>
                    {scope === 'policy'
                      ? '槽位编号'
                      : scope === 'production'
                        ? '城市编号'
                        : '单位编号'}
                  </span>
                  {available ? (
                    <select name="subject" required className={INPUT_CLS}>
                      {choices.map((c) => (
                        <option
                          key={String(c.subject)}
                          value={c.subject ?? ''}
                          className="bg-panel text-text"
                        >
                          #{c.subject} · {c.count} 个候选
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      name="subject"
                      type="number"
                      min="0"
                      required
                      placeholder="对象 ID"
                      className={INPUT_CLS}
                    />
                  )}
                </label>
              ) : (
                <div className="space-y-1.5">
                  <span className="block text-[12px] font-medium text-muted">数据分区</span>
                  <SegmentedControl
                    size="sm"
                    fullWidth
                    ariaLabel="数据分区"
                    value={split}
                    onChange={setSplit}
                    options={[
                      { id: 'train', label: '训练示范' },
                      { id: 'dev', label: '开发验证' },
                    ]}
                  />
                </div>
              )}
            </div>

            {needsSubject && (
              <div className="space-y-1.5">
                <span className="block text-[12px] font-medium text-muted">数据分区</span>
                <SegmentedControl
                  size="sm"
                  fullWidth
                  ariaLabel="数据分区"
                  value={split}
                  onChange={setSplit}
                  options={[
                    { id: 'train', label: '训练示范' },
                    { id: 'dev', label: '开发验证' },
                  ]}
                />
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                <span>地图族</span>
                <input name="family" placeholder="例如 map-01" required className={INPUT_CLS} />
              </label>
              <label className="block space-y-1.5 text-[12px] font-medium text-muted">
                <span>局号</span>
                <input name="episode" placeholder="例如 game-01" required className={INPUT_CLS} />
              </label>
            </div>

            <label className="block space-y-1.5 text-[12px] font-medium text-muted">
              <span>环境版本</span>
              <input
                name="environment"
                placeholder="游戏与规则版本标识，例如 gs-standard-v1"
                required
                className={INPUT_CLS}
              />
            </label>

            <button
              type="submit"
              disabled={busy || !health?.game.ready || !choices.length}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-[10px] bg-lime px-4 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" strokeWidth={2.2} />
              采集当前局面
            </button>
          </form>

          {available && !choices.length && (
            <p className="rounded-[10px] border border-line bg-ink px-3 py-2.5 text-[12px] text-muted">
              当前回合暂无可标注的多选局面。推进游戏或切换可操作单位后点右上角「刷新」。
            </p>
          )}

          {health && !health.game.ready && (
            <div className="flex items-start gap-2.5 rounded-[10px] border border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.08)] px-3.5 py-3 text-[12px] text-amber">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span className="leading-5">
                {health.game.detail?.includes('4318')
                  ? 'Windows 端口 4318 无法连接。打开 FireTuner 后点击「重新检测」即可恢复采集。'
                  : health.game.detail || health.game.error || '等待游戏连接后可采集局面。'}
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function RecordDetail({
  row,
  state,
  health,
  busy,
  act,
}: {
  row: Entry
  state: State
  health?: Health
  busy: boolean
  act: ActionFn
}) {
  const [choice, setChoice] = useState('')
  const [shadow, setShadow] = useState<Decision>()
  const [model, setModel] = useState(Object.keys(state.models).at(-1) || '')
  const [source, setSource] = useState('')
  const [showStateJson, setShowStateJson] = useState(false)

  const qid = row.id
  const list = row.input.actions.items
  const legalList = list.filter((c) => c.legal)
  const proposals = row.proposals
  const lockedHuman = Boolean(proposals.human) || Boolean(row.receipt)

  const label = (d: Decision) => {
    const item = list.find((c) => c.key === d.key)
    return item ? choiceLabel(item) : d.key
  }

  const canWrite =
    state.allowSubmit &&
    !state.synthetic &&
    row.scope !== 'attack' &&
    row.split === 'train' &&
    !row.receipt

  const modelNames = Object.keys(state.models)
  const badge = statusTone(row)
  const entityCount = row.input.state.entities?.length ?? 0
  const shadowValuePct = Math.max(0, Math.min(100, Math.round((shadow?.value ?? 0) * 1000) / 10))
  const shadowMatchesTeacher =
    shadow && proposals.teacher ? shadow.key === proposals.teacher.key : null

  return (
    <section className="rounded-[16px] border border-line bg-panel p-5 space-y-5">
      {/* Detail Header */}
      <div className="space-y-2.5 border-b border-line pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-[7px] bg-lime px-2 py-0.5 font-mono text-[12px] font-semibold text-ink num">
              T{row.input.state.turn}
            </span>
            <h2 className="font-display text-[18px] font-semibold tracking-tight text-text">
              {scopes[row.scope] || row.scope}
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-[11px] font-medium text-muted">
              {row.split === 'dev' ? '开发验证' : '训练示范'}
            </span>
            <span
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.cls}`}
            >
              {badge.label}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted">
          <span className="rounded-md border border-line bg-ink px-2 py-0.5">
            地图族 {row.map_family}
          </span>
          {row.episode_id && (
            <span className="rounded-md border border-line bg-ink px-2 py-0.5">
              局号 {row.episode_id}
            </span>
          )}
          {row.subject !== null && (
            <span className="rounded-md border border-line bg-ink px-2 py-0.5">
              对象 #{row.subject}
            </span>
          )}
          <span className="rounded-md border border-line bg-ink px-2 py-0.5">
            实体 {entityCount}
          </span>
        </div>
      </div>

      {/* Collapsible Visible State & Memory Inspector */}
      <div className="rounded-[12px] border border-line bg-ink/60">
        <button
          type="button"
          onClick={() => setShowStateJson((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[13px] font-medium text-text transition-colors hover:bg-raised/40 rounded-[12px]"
        >
          <span className="flex items-center gap-2">
            <Code2 className="h-4 w-4 text-lime" strokeWidth={1.75} />
            <span>可见状态与记忆快照</span>
          </span>
          <span className="flex items-center gap-2 font-mono text-[11px] text-muted">
            <span>{showStateJson ? '收起 JSON' : '展开查看'}</span>
            {showStateJson ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        </button>
        {showStateJson && (
          <div className="border-t border-line p-3">
            <pre className="max-h-72 overflow-auto rounded-[8px] bg-ink p-3 font-mono text-[11.5px] leading-relaxed text-text/90 whitespace-pre-wrap break-all">
              {JSON.stringify(
                { state: row.input.state, memory: row.input.memory },
                null,
                2,
              )}
            </pre>
          </div>
        )}
      </div>

      {/* Legal Candidate Cards */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-semibold text-text">合法候选</h3>
          <span className="font-mono text-[11px] text-muted num">
            共 {legalList.length} 项可选
          </span>
        </div>
        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
          {legalList.map((c) => {
            const selected = choice === c.key
            const isHuman = proposals.human?.key === c.key
            const isTeacher = proposals.teacher?.key === c.key
            const isShadow = shadow?.key === c.key
            const friendly = choiceLabel(c)
            const argSummary = Object.entries(c.args || {})
              .filter(([k]) => k !== 'item')
              .map(([k, v]) => `${k}=${v}`)
              .join(' · ')
            const subtitle = [c.verb, argSummary].filter(Boolean).join(' · ')
            return (
              <button
                key={c.key}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={lockedHuman}
                onClick={() => setChoice(c.key)}
                className={`group flex w-full items-center justify-between gap-3 rounded-[10px] border px-3.5 py-2.5 text-left transition-all ${
                  selected
                    ? 'border-lime bg-[rgba(198,255,61,0.08)] text-text'
                    : isTeacher
                      ? 'border-[rgba(198,255,61,0.28)] bg-ink/80 text-text hover:border-line-strong'
                      : 'border-line bg-ink/50 text-text hover:border-line-strong hover:bg-raised/60'
                } disabled:cursor-default disabled:opacity-85`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      selected
                        ? 'border-lime bg-lime text-ink'
                        : 'border-line-strong bg-panel'
                    }`}
                  >
                    {selected && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium text-text">
                      {friendly}
                    </span>
                    {subtitle && (
                      <span className="block truncate font-mono text-[11px] text-faint">
                        {subtitle}
                      </span>
                    )}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                  {isTeacher && (
                    <span className="rounded-full border border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.12)] px-2 py-0.5 text-[10px] font-semibold text-lime">
                      教练
                    </span>
                  )}
                  {isHuman && (
                    <span className="rounded-full border border-line-strong bg-raised px-2 py-0.5 text-[10px] font-semibold text-text">
                      人工
                    </span>
                  )}
                  {isShadow && (
                    <span className="rounded-full border border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.12)] px-2 py-0.5 text-[10px] font-semibold text-amber">
                      学生
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>

        {/* Annotation Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={busy || !choice || lockedHuman}
            onClick={() => void act('human', { qid, key: choice })}
            className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-lime px-3.5 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <UserCheck className="h-4 w-4" strokeWidth={2} />
            记录我的选择
          </button>
          <button
            type="button"
            disabled={
              busy || Boolean(proposals.teacher) || Boolean(row.receipt) || !health?.coach.ready
            }
            onClick={() => void act('teach', { qid })}
            className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line bg-raised px-3.5 text-[13px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime disabled:cursor-not-allowed disabled:opacity-40"
          >
            <BrainCircuit className="h-4 w-4 text-lime" strokeWidth={1.75} />
            请教练标注
          </button>
        </div>
      </div>

      {/* Recorded Proposals */}
      {Object.keys(proposals).length > 0 && (
        <div className="space-y-2.5">
          <h3 className="text-[13px] font-semibold text-text">事前标注记录</h3>
          <div className="space-y-2">
            {Object.entries(proposals).map(([key, p]) => {
              const isTeacher = key === 'teacher'
              return (
                <div
                  key={key}
                  className={`rounded-[12px] border p-3.5 space-y-2 ${
                    isTeacher
                      ? 'border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.04)]'
                      : 'border-line bg-ink/70'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          isTeacher
                            ? 'bg-[rgba(198,255,61,0.14)] text-lime'
                            : 'bg-raised text-text'
                        }`}
                      >
                        {isTeacher ? '教练建议' : '我的选择'}
                      </span>
                      <span className="text-[13px] font-semibold text-text">{label(p)}</span>
                    </div>
                    {canWrite && (
                      <button
                        type="button"
                        disabled={busy || !health?.game.ready}
                        onClick={() => setSource(key)}
                        className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line-strong bg-panel px-2.5 text-[12px] font-medium text-lime transition-colors hover:border-lime disabled:opacity-40"
                      >
                        <Send className="h-3 w-3" />
                        提交该示范
                      </button>
                    )}
                  </div>

                  {p.plan && (
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                      <span className="rounded bg-raised px-2 py-0.5 text-muted">
                        计划 {p.plan.op}
                      </span>
                      <span className="rounded bg-raised px-2 py-0.5 text-muted">
                        指标 {p.plan.metric}
                      </span>
                      <span className="rounded bg-raised px-2 py-0.5 text-lime">
                        T{p.plan.review_turn} 复查
                      </span>
                    </div>
                  )}

                  {(p.expectation || p.condition) && (
                    <p className="text-[12px] leading-relaxed text-muted">
                      {[p.expectation, p.condition].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Submit Confirmation Guard */}
      {source && canWrite && proposals[source] && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[rgba(255,181,71,0.45)] bg-[rgba(255,181,71,0.08)] p-3.5">
          <div className="flex min-w-0 items-center gap-2 text-[13px] text-amber">
            <TriangleAlert className="h-4 w-4 shrink-0" />
            <span className="break-words">
              确认在实机游戏中执行 <strong className="text-text">{label(proposals[source])}</strong>？
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSource('')}
              className="h-8 rounded-[8px] border border-line bg-ink px-3 text-[12px] font-medium text-muted hover:text-text"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const chosenSource = source
                setSource('')
                void act('submit', { qid, source: chosenSource })
              }}
              className="h-8 rounded-[8px] bg-amber px-3 text-[12px] font-semibold text-ink hover:opacity-90 disabled:opacity-40"
            >
              确认执行
            </button>
          </div>
        </div>
      )}

      {/* Live Receipt */}
      {row.receipt && (
        <div
          className={`rounded-[12px] border border-l-[3px] bg-ink/80 p-3.5 space-y-2 ${
            row.receipt.status === 'confirmed'
              ? 'border-line border-l-lime'
              : 'border-line border-l-amber'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-semibold text-text">实机回执</span>
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}
              >
                {statuses[row.receipt.status] || row.receipt.status}
              </span>
            </div>
            {!['confirmed', 'rejected'].includes(row.receipt.status) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void act('reconcile', { qid })}
                className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-[rgba(255,181,71,0.4)] bg-[rgba(255,181,71,0.10)] px-2.5 text-[12px] font-medium text-amber hover:bg-[rgba(255,181,71,0.16)] disabled:opacity-40"
              >
                <RefreshCw className="h-3 w-3" />
                核验原请求
              </button>
            )}
          </div>
          <p className="break-all font-mono text-[11.5px] text-muted">{row.receipt.request}</p>
        </div>
      )}

      {/* Shadow Inference */}
      {modelNames.length > 0 && (
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="影子模型"
              value={model}
              onChange={(e) => {
                setModel(e.target.value)
                setShadow(undefined)
              }}
              className="h-9 min-w-0 flex-1 rounded-[10px] border border-line bg-ink px-3 font-mono text-[12px] text-text focus:border-lime focus:outline-none"
            >
              {modelNames.map((k) => (
                <option key={k} value={k} className="bg-panel text-text">
                  {k}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || !model}
              onClick={async () => setShadow(await act('shadow', { qid, model }))}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[10px] border border-line bg-raised px-3.5 text-[13px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime disabled:opacity-40"
            >
              <ScanEye className="h-4 w-4 text-lime" strokeWidth={1.75} />
              影子推理
            </button>
          </div>

          {shadow && (
            <div className="rounded-[12px] border border-line bg-ink/80 p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-raised px-2 py-0.5 text-[11px] font-semibold text-amber">
                    学生预测
                  </span>
                  <span className="text-[13px] font-semibold text-text">{label(shadow)}</span>
                </div>
                {shadowMatchesTeacher !== null && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                      shadowMatchesTeacher
                        ? 'border-[rgba(198,255,61,0.35)] bg-[rgba(198,255,61,0.10)] text-lime'
                        : 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.10)] text-amber'
                    }`}
                  >
                    {shadowMatchesTeacher ? '与教练一致' : '与教练分歧'}
                  </span>
                )}
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px] text-muted">
                  <span>价值预测（未校准）</span>
                  <span className="text-text num">{shadowValuePct.toFixed(1)}%</span>
                </div>
                <svg
                  viewBox="0 0 100 5"
                  preserveAspectRatio="none"
                  className="h-1.5 w-full overflow-hidden rounded-full"
                  aria-hidden="true"
                >
                  <rect x="0" y="0" width="100" height="5" rx="2.5" fill="#1F2833" />
                  <rect
                    x="0"
                    y="0"
                    width={shadowValuePct}
                    height="5"
                    rx="2.5"
                    fill="#C6FF3D"
                  />
                </svg>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function WorkspaceView({
  state,
  health,
  selected,
  setSelected,
  act,
  busy,
}: {
  state: State
  health?: Health
  selected: string
  setSelected: (v: string) => void
  act: ActionFn
  busy: boolean
}) {
  const rows = state.records
  const [splitFilter, setSplitFilter] = useState<'all' | 'train' | 'dev'>('all')
  const [scopeFilter, setScopeFilter] = useState<string>('all')
  const [dagger, setDagger] = useState<DaggerResult | null>(null)
  const [onlyDagger, setOnlyDagger] = useState(false)

  const trainCount = rows.filter((r) => r.split === 'train').length
  const devCount = rows.filter((r) => r.split === 'dev').length
  const teacherCount = rows.filter((r) => Boolean(r.proposals.teacher)).length
  const confirmedCount = rows.filter((r) => r.receipt?.status === 'confirmed').length
  const modelNames = Object.keys(state.models)
  const modelCount = modelNames.length
  const latestModel = modelNames.at(-1) || ''

  const daggerMap = new Map<string, DaggerItem>(
    (dagger?.items ?? []).map((item) => [item.qid, item]),
  )

  const presentScopes = Array.from(new Set(rows.map((r) => r.scope)))

  const filtered = rows.filter(
    (r) =>
      (splitFilter === 'all' || r.split === splitFilter) &&
      (scopeFilter === 'all' || r.scope === scopeFilter) &&
      (!onlyDagger || daggerMap.has(r.id)),
  )
  const chosen = filtered.find((r) => r.id === selected) ?? filtered[0]

  const runDaggerScan = async () => {
    if (!latestModel) return
    const res = (await act('dagger', { model: latestModel, limit: 12 })) as DaggerResult | undefined
    if (res && res.items) {
      setDagger(res)
      if (res.items[0]) setSelected(res.items[0].qid)
    }
  }

  const teacherPct = rows.length ? `${Math.round((teacherCount / rows.length) * 100)}%` : undefined
  const turnSpark = rows
    .slice(0, 12)
    .reverse()
    .map((r) => r.input.state.turn)

  return (
    <div className="space-y-4">
      {/* KPI Row */}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <KpiCard
          label="已采集局面"
          value={rows.length}
          icon={Layers}
          caption={`训练 ${trainCount} · 验证 ${devCount}`}
          sparkData={turnSpark.length >= 2 ? turnSpark : undefined}
        />
        <KpiCard
          label="教练标注"
          value={teacherCount}
          icon={BrainCircuit}
          badge={teacherPct}
          badgeTone={teacherCount > 0 ? 'lime' : 'neutral'}
          caption="Qwen 35B 事前示范建议"
        />
        <KpiCard
          label="确认示范"
          value={confirmedCount}
          icon={CheckCircle2}
          badge={confirmedCount > 0 ? '可训练' : '待确认'}
          badgeTone={confirmedCount > 0 ? 'lime' : 'amber'}
          caption="实机回执 status = confirmed"
        />
        <KpiCard
          label="候选模型"
          value={modelCount}
          icon={Sparkles}
          badge={modelCount > 0 ? '已就绪' : undefined}
          badgeTone={modelCount > 0 ? 'lime' : 'neutral'}
          caption="当前教学库行为克隆版本"
        />
      </div>

      {/* Main Split Grid */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(400px,1fr)]">
        {/* Left: Records List */}
        <section className="flex flex-col rounded-[16px] border border-line bg-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <h2 className="font-display text-[17px] font-semibold tracking-tight text-text">
                局面记录
              </h2>
              <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-[11px] text-muted num">
                {filtered.length} / {rows.length}
              </span>
            </div>

            <SegmentedControl
              size="sm"
              ariaLabel="局面分区筛选"
              value={splitFilter}
              onChange={setSplitFilter}
              options={[
                { id: 'all', label: '全部', count: rows.length },
                { id: 'train', label: '训练', count: trainCount },
                { id: 'dev', label: '验证', count: devCount },
              ]}
            />
          </div>

          {/* Scope & DAgger Filter Chips */}
          {(presentScopes.length > 1 || modelCount > 0) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {presentScopes.length > 1 && (
                  <>
                    <button
                      type="button"
                      onClick={() => setScopeFilter('all')}
                      className={`rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                        scopeFilter === 'all'
                          ? 'border-lime bg-[rgba(198,255,61,0.10)] text-lime'
                          : 'border-line bg-ink text-muted hover:border-line-strong hover:text-text'
                      }`}
                    >
                      全部范围
                    </button>
                    {presentScopes.map((sc) => {
                      const active = scopeFilter === sc
                      return (
                        <button
                          key={sc}
                          type="button"
                          onClick={() => setScopeFilter(sc)}
                          className={`rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                            active
                              ? 'border-lime bg-[rgba(198,255,61,0.10)] text-lime'
                              : 'border-line bg-ink text-muted hover:border-line-strong hover:text-text'
                          }`}
                        >
                          {scopes[sc] || sc}
                        </button>
                      )
                    })}
                  </>
                )}
              </div>

              {modelCount > 0 && (
                <div className="flex items-center gap-1.5">
                  {dagger && (
                    <button
                      type="button"
                      onClick={() => setOnlyDagger((v) => !v)}
                      className={`rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                        onlyDagger
                          ? 'border-amber bg-[rgba(255,181,71,0.12)] text-amber'
                          : 'border-line bg-ink text-muted hover:text-text'
                      }`}
                    >
                      仅看优先补标 ({dagger.items.length})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runDaggerScan()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-1 text-[11.5px] font-medium text-text transition-colors hover:border-lime/50 hover:text-lime disabled:opacity-40"
                  >
                    <ScanEye className="h-3.5 w-3.5 text-lime" />
                    DAgger 优先补标扫描
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Records Body */}
          {filtered.length === 0 ? (
            <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 py-10 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-line bg-raised text-lime">
                <Layers className="h-5 w-5" strokeWidth={1.75} />
              </div>
              <div className="space-y-1">
                <h3 className="text-[15px] font-semibold text-text">
                  {rows.length ? '此筛选条件下暂无记录' : '等待首个局面'}
                </h3>
                <p className="max-w-[300px] text-[12.5px] leading-relaxed text-muted">
                  {rows.length
                    ? '切换顶部分区或范围标签即可查看其余局面。'
                    : '连接文明 VI 游戏后，在右侧按决策范围采集多选局面。完成标注并确认回执后即可训练学生模型。'}
                </p>
              </div>
            </div>
          ) : (
            <div className="mt-4 max-h-[620px] space-y-1.5 overflow-y-auto pr-1">
              {filtered.map((r) => {
                const isSelected = r.id === chosen?.id
                const st = statusTone(r)
                const dag = daggerMap.get(r.id)
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setSelected(r.id)}
                    className={`group flex w-full items-center gap-3 rounded-[12px] border px-3.5 py-3 text-left transition-all ${
                      isSelected
                        ? 'border-lime/60 bg-[rgba(198,255,61,0.06)]'
                        : 'border-line/70 bg-ink/40 hover:border-line-strong hover:bg-raised/60'
                    }`}
                  >
                    <span
                      className={`inline-flex w-12 shrink-0 items-center justify-center rounded-[7px] py-1 font-mono text-[12px] font-semibold num ${
                        isSelected
                          ? 'bg-lime text-ink'
                          : 'border border-line bg-raised text-text'
                      }`}
                    >
                      T{r.input.state.turn}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13.5px] font-semibold text-text">
                          {scopes[r.scope] || r.scope}
                        </span>
                        {r.subject !== null && (
                          <span className="font-mono text-[11px] text-faint">#{r.subject}</span>
                        )}
                        {dag && (
                          <span
                            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium num ${
                              dag.disagree
                                ? 'border-[rgba(255,181,71,0.4)] bg-[rgba(255,181,71,0.12)] text-amber'
                                : 'border-line-strong bg-raised text-muted'
                            }`}
                          >
                            {dag.reasons[0]} · Δp {(dag.margin * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-muted">
                        {r.map_family}
                        {r.episode_id ? ` · ${r.episode_id}` : ''} ·{' '}
                        {r.split === 'train' ? '训练示范' : '开发验证'}
                      </div>
                    </div>

                    <span
                      className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${st.cls}`}
                    >
                      {st.label}
                    </span>

                    <ChevronRight
                      className={`h-4 w-4 shrink-0 transition-transform ${
                        isSelected
                          ? 'translate-x-0.5 text-lime'
                          : 'text-faint group-hover:text-muted'
                      }`}
                    />
                  </button>
                )
              })}
            </div>
          )}
        </section>

        {/* Right: Detail + Capture */}
        <div className="space-y-4">
          {chosen ? (
            <>
              <RecordDetail
                key={chosen.id}
                row={chosen}
                state={state}
                health={health}
                busy={busy}
                act={act}
              />
              {!state.synthetic && (
                <CapturePanel health={health} act={act} busy={busy} collapsible />
              )}
            </>
          ) : !state.synthetic ? (
            <CapturePanel health={health} act={act} busy={busy} />
          ) : (
            <section className="rounded-[16px] border border-line bg-panel p-6 text-center">
              <p className="text-[13px] text-muted">合成试验库为只读示范集，请选择左侧局面查看详情。</p>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
