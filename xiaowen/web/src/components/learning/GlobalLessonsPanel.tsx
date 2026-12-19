import { request } from '../../api'
import { useEffect, useMemo, useState } from 'react'
import {
  ChevronRight,
  GitBranch,
  Globe,
  History,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from 'lucide-react'
import { LibraryTransfer } from '../LibraryTransfer'
import { Pagination } from '../Pagination'
import {
  buttonCls,
  categoryLabel,
  formatConditionTags,
  formatScopeChips,
  getStage,
  originBadge,
  panelCls,
  rulesetLabel,
  statusBadge,
  triggerLabel,
  type DynamicLesson,
  type GlobalLearningPayload,
  type LessonLineage,
  type LessonStage,
} from './types'

type StageFilter = 'all' | LessonStage
type OriginFilter = 'all' | DynamicLesson['origin']

export function GlobalLessonsPanel({
  data,
  loading,
  error,
  busy,
  rulesetFilter,
  highlightedLessonId,
  onClearHighlight,
  onChangeRuleset,
  onRefresh,
  onLessonAction,
  onOpenMatch,
  onOpenExperiment,
  notify,
}: {
  data: GlobalLearningPayload | null
  loading: boolean
  error: string
  busy: string
  rulesetFilter: string
  highlightedLessonId: string
  onClearHighlight: () => void
  onChangeRuleset: (ruleset: string) => void
  onRefresh: () => Promise<void>
  onLessonAction: (action: 'status' | 'edit' | 'delete' | 'gate' | 'rollback' | 'evolve', body: Record<string, unknown>) => Promise<void>
  onOpenMatch: (matchId: string) => void
  onOpenExperiment: (group: string) => void
  notify: (text: string, tone?: 'lime' | 'amber') => void
}) {
  const [subTab, setSubTab] = useState<'library' | 'audit'>('library')
  const [stageFilter, setStageFilter] = useState<StageFilter>('all')
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all')
  const [query, setQuery] = useState('')
  const [lessonPage, setLessonPage] = useState(1)
  const [lessonPageSize, setLessonPageSize] = useState(10)
  const [reflectionPage, setReflectionPage] = useState(1)
  const [reflectionPageSize, setReflectionPageSize] = useState(10)
  const [gatePage, setGatePage] = useState(1)
  const [gatePageSize, setGatePageSize] = useState(10)
  const [editingLessonId, setEditingLessonId] = useState('')
  const [editTitle, setEditTitle] = useState('')
  const [editAdvice, setEditAdvice] = useState('')
  const [editAnti, setEditAnti] = useState('')
  const [editExpected, setEditExpected] = useState('')
  const [editFailure, setEditFailure] = useState('')
  const [editCondJson, setEditCondJson] = useState('')
  const [lineageLessonId, setLineageLessonId] = useState('')
  const [lineageData, setLineageData] = useState<LessonLineage | null>(null)
  const [lineageLoading, setLineageLoading] = useState(false)

  async function toggleLineage(lessonId: string) {
    if (lineageLessonId === lessonId) {
      setLineageLessonId('')
      setLineageData(null)
      return
    }
    setLineageLessonId(lessonId)
    setLineageLoading(true)
    try {
      const res = await request<{ lineage: LessonLineage }>(
        `/api/learning/lessons/lineage?id=${encodeURIComponent(lessonId)}`,
      )
      setLineageData(res.lineage)
    } catch (e) {
      notify(e instanceof Error ? e.message : '读取版本历史失败', 'amber')
      setLineageLessonId('')
    } finally {
      setLineageLoading(false)
    }
  }

  const lessons = data?.dynamicLessons ?? []
  const gateRuns = data?.gateRuns ?? []
  const reflections = data?.reflections ?? []

  const stageOrder: Record<LessonStage, number> = { active_global: 0, verifying: 1, inactive: 2 }

  useEffect(() => {
    setLessonPage(1)
  }, [stageFilter, originFilter, query, lessonPageSize, rulesetFilter])

  useEffect(() => {
    setReflectionPage(1)
    setGatePage(1)
  }, [rulesetFilter])

  useEffect(() => {
    if (!highlightedLessonId) return
    setSubTab('library')
    setStageFilter('all')
    setOriginFilter('all')
    setQuery('')
    const ordered = [...lessons].sort((a, b) => stageOrder[getStage(a)] - stageOrder[getStage(b)])
    const targetIdx = ordered.findIndex((l) => l.id === highlightedLessonId)
    if (targetIdx >= 0) {
      setLessonPage(Math.floor(targetIdx / lessonPageSize) + 1)
    }
    const timer = setTimeout(() => {
      const el = document.getElementById(`lesson-card-${highlightedLessonId}`)
      if (el) {
        const parentDetails = el.closest('details')
        if (parentDetails) parentDetails.open = true
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    }, 100)
    return () => clearTimeout(timer)
  }, [highlightedLessonId, lessons, lessonPageSize])

  const lessonTitleById = useMemo(
    () => new Map(lessons.map((l) => [l.id, l.title])),
    [lessons],
  )

  const counts = useMemo(() => {
    let activeGlobal = 0
    let trial = 0
    let pendingGate = 0
    let inactive = 0
    for (const l of lessons) {
      const st = getStage(l)
      if (st === 'active_global') activeGlobal++
      else if (st === 'verifying') {
        if (l.status === 'trial') trial++
        else pendingGate++
      } else {
        inactive++
      }
    }
    return {
      total: lessons.length,
      activeGlobal,
      verifying: trial + pendingGate,
      trial,
      pendingGate,
      inactive,
      gatePass: gateRuns.filter((g) => g.verdict === 'pass').length,
      gateTotal: gateRuns.length,
    }
  }, [lessons, gateRuns])

  const filteredLessons = useMemo(() => {
    const q = query.trim().toLowerCase()
    return lessons.filter((l) => {
      if (stageFilter !== 'all' && getStage(l) !== stageFilter) return false
      if (originFilter !== 'all' && l.origin !== originFilter) return false
      if (q) {
        const haystack = [
          l.title,
          l.advice,
          l.antiPattern,
          l.id,
          ...(l.sources ?? []).flatMap((s) => [s.matchTitle, s.experimentGroup]),
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
  }, [lessons, stageFilter, originFilter, query])

  const orderedFilteredLessons = useMemo(() => {
    return [...filteredLessons].sort((a, b) => stageOrder[getStage(a)] - stageOrder[getStage(b)])
  }, [filteredLessons])

  const totalLessonPages = Math.max(1, Math.ceil(orderedFilteredLessons.length / lessonPageSize))
  const safeLessonPage = Math.min(lessonPage, totalLessonPages)
  const pagedLessons = useMemo(() => {
    const start = (safeLessonPage - 1) * lessonPageSize
    return orderedFilteredLessons.slice(start, start + lessonPageSize)
  }, [orderedFilteredLessons, safeLessonPage, lessonPageSize])

  const totalReflectionPages = Math.max(1, Math.ceil(reflections.length / reflectionPageSize))
  const safeReflectionPage = Math.min(reflectionPage, totalReflectionPages)
  const pagedReflections = useMemo(() => {
    const start = (safeReflectionPage - 1) * reflectionPageSize
    return reflections.slice(start, start + reflectionPageSize)
  }, [reflections, safeReflectionPage, reflectionPageSize])

  const totalGatePages = Math.max(1, Math.ceil(gateRuns.length / gatePageSize))
  const safeGatePage = Math.min(gatePage, totalGatePages)
  const pagedGateRuns = useMemo(() => {
    const start = (safeGatePage - 1) * gatePageSize
    return gateRuns.slice(start, start + gatePageSize)
  }, [gateRuns, safeGatePage, gatePageSize])

  function renderLessonCard(l: DynamicLesson) {
    const badge = statusBadge[l.status]
    const origin = originBadge[l.origin]
    const scopeChips = formatScopeChips(l)
    const condTags = formatConditionTags(l.condition)
    const isHighlighted = highlightedLessonId === l.id

    return (
      <article
        id={`lesson-card-${l.id}`}
        key={l.id}
        className={
          panelCls +
          ' space-y-2.5 transition-colors ' +
          (isHighlighted ? 'border-lime ring-1 ring-lime/40' : '')
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded border px-2 py-0.5 text-xs font-medium ${badge.cls}`}>{badge.label}</span>
          <span className="rounded bg-ink px-2 py-0.5 text-xs text-muted">
            {categoryLabel[l.category] || l.category}
          </span>
          <span className={`rounded px-2 py-0.5 text-xs ${origin.cls}`}>{origin.label}</span>
          <b className="text-sm text-text">{l.title}</b>
          <span className="ml-auto font-mono text-xs text-muted num">
            置信度 {(l.confidence * 100).toFixed(0)}% · 命中 {l.stats.hits} · 历史结算 {l.stats.settled}（胜{' '}
            {l.stats.wins} / 退 {l.stats.regressions} · 均分差 {l.stats.avgDelta >= 0 ? '+' : ''}
            {l.stats.avgDelta}）
          </span>
        </div>

        <div className="flex flex-wrap gap-2 text-xs text-muted">
          {(data?.evidence ?? []).filter(e => e.lessonId===l.id).map(e => (
            <span key={e.horizon} className="rounded bg-ink px-2 py-1">T+{e.horizon} 已执行 {e.confirmed}/{e.opportunities} · {e.independentMatches} 局</span>
          ))}
          <span className="rounded bg-ink px-2 py-1">独立对照 胜 {l.stats.controlledWins ?? 0} / 退 {l.stats.controlledRegressions ?? 0}</span>
        </div>
        {/* Scope & Condition Strip */}
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-ink/80 px-2.5 py-2 text-xs">
          <span className="text-faint">生效范围</span>
          {scopeChips.map((chip) => (
            <span
              key={chip.text}
              className={
                chip.accent
                  ? 'rounded border border-amber/35 bg-amber/10 px-1.5 py-0.5 text-[11px] text-amber'
                  : 'rounded border border-line bg-panel px-1.5 py-0.5 text-[11px] text-text'
              }
            >
              {chip.text}
            </span>
          ))}
          {condTags.length > 0 && (
            <>
              <span className="ml-1.5 text-faint">触发条件</span>
              {condTags.map((tag) => (
                <span key={tag} className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-muted">
                  {tag}
                </span>
              ))}
            </>
          )}
        </div>

        {editingLessonId === l.id ? (
          <div className="space-y-2 rounded-lg bg-ink p-3 text-xs">
            <input
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 text-sm text-text"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              placeholder="经验标题"
            />
            <textarea
              rows={3}
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 text-xs text-text"
              value={editAdvice}
              onChange={(e) => setEditAdvice(e.target.value)}
              placeholder="决策指导"
            />
            <input
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 text-xs text-text"
              value={editAnti}
              onChange={(e) => setEditAnti(e.target.value)}
              placeholder="失效 / 反例条件"
            />
            <input
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 text-xs text-text"
              value={editExpected}
              onChange={(e) => setEditExpected(e.target.value)}
              placeholder="预期收益（可选）"
            />
            <input
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 text-xs text-text"
              value={editFailure}
              onChange={(e) => setEditFailure(e.target.value)}
              placeholder="证伪 / 回滚条件（可选）"
            />
            <input
              className="w-full rounded border border-line bg-panel px-2.5 py-1.5 font-mono text-xs text-text"
              value={editCondJson}
              onChange={(e) => setEditCondJson(e.target.value)}
              placeholder='触发条件 JSON，如 {"min_turn":1,"leaders":["秦始皇"]}'
            />
            <div className="flex gap-2">
              <button
                type="button"
                className={buttonCls + ' border-lime/50 text-lime'}
                disabled={!!busy}
                onClick={async () => {
                  let parsedCond: Record<string, unknown> | undefined
                  try {
                    parsedCond = JSON.parse(editCondJson)
                  } catch {
                    notify('触发条件必须是合法 JSON', 'amber')
                    return
                  }
                  await onLessonAction('edit', {
                    lessonId: l.id,
                    title: editTitle,
                    advice: editAdvice,
                    antiPattern: editAnti,
                    expectedOutcome: editExpected,
                    failureCondition: editFailure,
                    condition: parsedCond,
                  })
                  setEditingLessonId('')
                }}
              >
                保存修改
              </button>
              <button type="button" className={buttonCls} onClick={() => setEditingLessonId('')}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="text-sm leading-relaxed text-text">{l.advice}</p>
            {l.antiPattern && <p className="text-xs text-muted">失效 / 反例条件：{l.antiPattern}</p>}
            {l.expectedOutcome && <p className="text-xs text-sky-300/90">预期收益：{l.expectedOutcome}</p>}
            {l.failureCondition && <p className="text-xs text-amber/90">证伪条件：{l.failureCondition}</p>}
            {l.counterExamples && l.counterExamples.length > 0 && (
              <details className="rounded bg-ink/80 px-2.5 py-1.5 text-xs text-muted">
                <summary className="cursor-pointer hover:text-text">
                  已记录反例（{l.counterExamples.length}）
                </summary>
                <ul className="mt-1 space-y-1">
                  {l.counterExamples.slice(0, 5).map((ce, idx) => (
                    <li key={idx}>
                      · [{ce.source === 'auto_gate' ? '门禁' : ce.source === 'controlled_experiment' ? '对照' : '手动'}
                      {ce.turn != null ? ` T${ce.turn}` : ''}] {ce.reason}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}

        {/* Provenance Strip */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          <span className="text-faint">提炼来源：</span>
          {l.origin === 'builtin' ? (
            <span>系统内置通用安全护栏</span>
          ) : l.sources && l.sources.length > 0 ? (
            l.sources.map((src) => (
              <span
                key={src.matchId}
                className="inline-flex flex-wrap items-center gap-1 rounded border border-line bg-ink px-2 py-0.5"
              >
                <button
                  type="button"
                  onClick={() => onOpenMatch(src.matchId)}
                  className="text-text hover:text-lime hover:underline"
                  title="查看来源对局复盘"
                >
                  {src.matchTitle}
                </button>
                {src.turns.length > 0 && (
                  <span className="font-mono text-[11px] text-faint">
                    ({src.turns.slice(0, 4).map((t) => `T${t}`).join(', ')}
                    {src.turns.length > 4 ? '…' : ''})
                  </span>
                )}
                {src.experimentGroup && (
                  <button
                    type="button"
                    onClick={() => onOpenExperiment(src.experimentGroup)}
                    className="rounded bg-sky-400/10 px-1.5 py-0.5 text-[10px] text-sky-300 hover:underline"
                    title="跳转到该实验组对照"
                  >
                    实验组：{src.experimentGroup} · 第 {src.runIndex} 轮
                  </button>
                )}
              </span>
            ))
          ) : (
            <span>跨局归纳（未关联到现存对局记录）</span>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap gap-2 pt-1">
          {l.status === 'candidate' && (
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy}
              onClick={() => void onLessonAction('gate', { lessonId: l.id })}
            >
              <Play className="mr-1 inline h-3 w-3" />
              立即跑自动门禁
            </button>
          )}
          {l.status !== 'locked_disabled' ? (
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy}
              onClick={() => void onLessonAction('status', { lessonId: l.id, status: 'locked_disabled' })}
            >
              <ShieldOff className="mr-1 inline h-3 w-3" />
              人工停用
            </button>
          ) : (
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy}
              onClick={() => void onLessonAction('status', { lessonId: l.id, status: 'trial' })}
            >
              恢复灰度验证
            </button>
          )}
          {l.status !== 'locked_active' ? (
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy}
              onClick={() => void onLessonAction('status', { lessonId: l.id, status: 'locked_active' })}
            >
              <ShieldCheck className="mr-1 inline h-3 w-3" />
              锁定全局常驻
            </button>
          ) : (
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy}
              onClick={() => void onLessonAction('status', { lessonId: l.id, status: 'active' })}
            >
              解除锁定（恢复自动）
            </button>
          )}
          <button
            type="button"
            className={buttonCls}
            disabled={!!busy}
            onClick={() => {
              setEditingLessonId(l.id)
              setEditTitle(l.title)
              setEditAdvice(l.advice)
              setEditAnti(l.antiPattern)
              setEditExpected(l.expectedOutcome || '')
              setEditFailure(l.failureCondition || '')
              setEditCondJson(JSON.stringify(l.condition))
            }}
          >
            <Pencil className="mr-1 inline h-3 w-3" />
            编辑
          </button>
          {l.origin !== 'builtin' && (
            <>
              <button
                type="button"
                className={buttonCls}
                disabled={!!busy}
                onClick={() => void toggleLineage(l.id)}
              >
                <History className="mr-1 inline h-3 w-3" />
                版本历史
              </button>
              <button
                type="button"
                className={buttonCls}
                disabled={!!busy}
                onClick={() => void onLessonAction('evolve', { lessonId: l.id })}
              >
                <GitBranch className="mr-1 inline h-3 w-3" />
                GEPA 演化候选
              </button>
              <button
                type="button"
                className={buttonCls + ' hover:border-amber hover:text-amber'}
                disabled={!!busy}
                onClick={() => void onLessonAction('delete', { lessonId: l.id })}
              >
                <Trash2 className="mr-1 inline h-3 w-3" />
                删除
              </button>
            </>
          )}
        </div>

        {lineageLessonId === l.id && (
          <div className="space-y-2 rounded-lg border border-line bg-ink p-3 text-xs">
            <div className="font-medium text-text">版本演化链与回滚</div>
            {lineageLoading ? (
              <p className="text-muted">加载中…</p>
            ) : lineageData ? (
              (() => {
                const versions = [
                  ...lineageData.ancestors.map((v) => ({ role: '父版本', lesson: v })),
                  ...lineageData.siblings.map((v) => ({ role: '同代变体', lesson: v })),
                  ...lineageData.descendants.map((v) => ({ role: '子版本', lesson: v })),
                ]
                if (!versions.length) {
                  return <p className="text-muted">暂无父/子或同代演化版本。</p>
                }
                return (
                  <div className="space-y-1.5">
                    {versions.map(({ role, lesson: v }) => (
                      <div key={v.id} className="flex flex-wrap items-center gap-2 rounded border border-line bg-panel px-2.5 py-2">
                        <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-muted">{role}</span>
                        <span className={`rounded border px-1.5 py-0.5 text-[10px] ${statusBadge[v.status].cls}`}>
                          {statusBadge[v.status].short}
                        </span>
                        <span className="font-medium text-text">{v.title}</span>
                        <span className="font-mono text-[10px] text-faint">{v.id}</span>
                        <button
                          type="button"
                          className={buttonCls + ' ml-auto py-1 text-[11px]'}
                          disabled={!!busy || v.origin === 'builtin'}
                          onClick={async () => {
                            await onLessonAction('rollback', { lessonId: l.id, targetId: v.id })
                            setLineageLessonId('')
                            setLineageData(null)
                          }}
                        >
                          <RotateCcw className="mr-1 inline h-3 w-3" />
                          回滚到此版本
                        </button>
                      </div>
                    ))}
                  </div>
                )
              })()
            ) : null}
          </div>
        )}
      </article>
    )
  }

  return (
    <div className="space-y-4">
      {/* Scope Header */}
      <div className={panelCls + ' flex flex-wrap items-center justify-between gap-3'}>
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 shrink-0 text-lime" />
            <h2 className="text-sm font-semibold text-text">全局经验库（所有对局共用）</h2>
          </div>
          <p className="text-xs text-muted">
            这里的所有经验均为全局跨局资产，不绑定单个对局或单个实验组。系统按验证成熟度划分为「正式全局生效」「实验验证中（灰度试用 / 待门禁）」「已停用 / 淘汰」。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="按规则集筛选"
            className="rounded-lg border border-line-strong bg-ink px-2.5 py-2 text-xs text-text"
            value={rulesetFilter}
            disabled={!!busy}
            onChange={(e) => onChangeRuleset(e.target.value)}
          >
            <option value="ALL">全部规则集</option>
            {(data?.rulesets ?? ['RULESET_EXPANSION_2']).map((rs) => (
              <option key={rs} value={rs}>
                {rulesetLabel(rs)}（含全规则集）
              </option>
            ))}
          </select>
          <LibraryTransfer kind="lessons" onImported={onRefresh} notify={notify} />
          <button type="button" className={buttonCls} disabled={!!busy} onClick={() => void onRefresh()}>
            <RefreshCw className="mr-1.5 inline h-3 w-3" />
            刷新
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-amber">{error}</p>}
      {loading && !data && <p className="text-sm text-muted">读取全局经验库中…</p>}

      {data && (
        <>
          {/* Global-Only KPI Cards */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className={panelCls}>
              <div className="text-xs text-muted">正式全局生效</div>
              <div className="mt-1.5 font-display text-3xl font-semibold text-lime num">
                {counts.activeGlobal}
              </div>
              <div className="mt-1 text-[11px] text-faint">已验证稳定 / 人工锁定，跨局匹配生效</div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">实验验证中（灰度 / 待门禁）</div>
              <div className="mt-1.5 font-display text-3xl font-semibold num">
                <span className="text-sky-300">{counts.trial}</span>
                <span className="mx-1 text-lg text-muted">/</span>
                <span className="text-amber">{counts.pendingGate}</span>
              </div>
              <div className="mt-1 text-[11px] text-faint">灰度实机验证中 / 等待离线盲评门禁</div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">已停用 / 已淘汰</div>
              <div className="mt-1.5 font-display text-3xl font-semibold text-muted num">
                {counts.inactive}
              </div>
              <div className="mt-1 text-[11px] text-faint">不参与任何对局的决策匹配</div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">离线门禁通过 / 总次</div>
              <div className="mt-1.5 font-display text-3xl font-semibold num">
                <span className="text-lime">{counts.gatePass}</span>
                <span className="mx-1 text-lg text-muted">/</span>
                <span className="text-text">{counts.gateTotal}</span>
              </div>
              <div className="mt-1 text-[11px] text-faint">全局盲评门禁战报累计</div>
            </div>
          </div>

          {/* Global Sub-tabs */}
          <nav className="flex flex-wrap items-center gap-1 border-b border-line">
            <button
              type="button"
              aria-pressed={subTab === 'library'}
              onClick={() => setSubTab('library')}
              className={
                'border-b-2 px-3 py-2.5 text-sm ' +
                (subTab === 'library'
                  ? 'border-lime font-medium text-lime'
                  : 'border-transparent text-muted hover:text-text')
              }
            >
              经验目录（{counts.total}）
            </button>
            <button
              type="button"
              aria-pressed={subTab === 'audit'}
              onClick={() => setSubTab('audit')}
              className={
                'border-b-2 px-3 py-2.5 text-sm ' +
                (subTab === 'audit'
                  ? 'border-lime font-medium text-lime'
                  : 'border-transparent text-muted hover:text-text')
              }
            >
              全对局进化日志（复盘 {reflections.length} · 门禁 {gateRuns.length}）
            </button>
          </nav>

          {/* Sub-tab 1: Lesson Library */}
          {subTab === 'library' && (
            <div className="space-y-4">
              {highlightedLessonId && (
                <div className="flex items-center justify-between rounded-lg border border-lime/40 bg-lime/10 px-3 py-2 text-xs text-lime">
                  <span>已定位到经验：{lessonTitleById.get(highlightedLessonId) || highlightedLessonId}</span>
                  <button type="button" onClick={onClearHighlight} className="underline">
                    清除高亮
                  </button>
                </div>
              )}

              {/* Filters */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['all', `全部 (${counts.total})`],
                      ['active_global', `正式全局生效 (${counts.activeGlobal})`],
                      ['verifying', `实验验证中 (${counts.verifying})`],
                      ['inactive', `已停用 / 淘汰 (${counts.inactive})`],
                    ] as Array<[StageFilter, string]>
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setStageFilter(key)}
                      className={
                        'rounded-lg border px-2.5 py-1.5 text-xs transition-colors ' +
                        (stageFilter === key
                          ? 'border-lime bg-lime/15 font-medium text-lime'
                          : 'border-line bg-panel text-muted hover:text-text')
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="按来源筛选"
                    value={originFilter}
                    onChange={(e) => setOriginFilter(e.target.value as OriginFilter)}
                    className="rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs text-text"
                  >
                    <option value="all">全部来源</option>
                    <option value="builtin">内置护栏</option>
                    <option value="auto_reflect">自动复盘提炼</option>
                    <option value="user_feedback">玩家偏好与纠偏</option>
                  </select>
                  <button
                    type="button"
                    aria-pressed={originFilter === 'user_feedback'}
                    onClick={() => setOriginFilter(originFilter === 'user_feedback' ? 'all' : 'user_feedback')}
                    className={
                      'rounded-lg border px-2.5 py-1.5 text-xs transition-colors ' +
                      (originFilter === 'user_feedback'
                        ? 'border-purple-400/60 bg-purple-400/15 font-medium text-purple-200'
                        : 'border-line bg-panel text-muted hover:text-text')
                    }
                  >
                    仅看玩家偏好 ({lessons.filter((l) => l.origin === 'user_feedback').length})
                  </button>
                  <div className="relative w-56">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索标题、内容或来源对局…"
                      className="w-full rounded-lg border border-line bg-panel py-1.5 pl-8 pr-2.5 text-xs text-text placeholder:text-faint"
                    />
                  </div>
                </div>
              </div>

              {orderedFilteredLessons.length === 0 ? (
                <div className={panelCls + ' py-8 text-center text-xs text-muted'}>
                  当前筛选条件下没有匹配的经验。
                </div>
              ) : (
                <div className="space-y-3">
                  {pagedLessons.map(renderLessonCard)}
                  <div className={panelCls + ' py-3'}>
                    <Pagination
                      page={safeLessonPage}
                      pageSize={lessonPageSize}
                      totalItems={orderedFilteredLessons.length}
                      onPageChange={setLessonPage}
                      onPageSizeChange={setLessonPageSize}
                      pageSizeOptions={[10, 20, 50]}
                      itemLabel="条经验"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Sub-tab 2: Global Evolution Audit Log (All Matches + All Gate Runs, Independently Paginated) */}
          {subTab === 'audit' && (
            <div className="space-y-3">
              <p className="text-xs text-muted">
                以下两栏均为全对局范围：左侧展示各对局触发的自动复盘与玩家纠偏归纳记录，右侧展示候选经验的离线门禁盲评战报。两栏支持各自独立翻页。
              </p>
              <div className="grid gap-4 lg:grid-cols-2 items-start">
                <div className="space-y-3">
                  <h3 className="text-sm font-medium">全对局复盘与意见归纳流水（{reflections.length}）</h3>
                  {!reflections.length ? (
                    <div className={panelCls + ' text-xs text-muted'}>
                      尚无归纳记录。低分/事故回合及你在回合里提出的意见会在空闲时自动归纳并记录于此。
                    </div>
                  ) : (
                    <>
                      {pagedReflections.map((rf) => (
                        <div key={rf.id} className={panelCls + ' space-y-2'}>
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-lime">{rf.turn_range}</span>
                              {rf.match_id && (
                                <button
                                  type="button"
                                  onClick={() => onOpenMatch(rf.match_id!)}
                                  className="text-text hover:text-lime hover:underline"
                                >
                                  {rf.match_title || rf.match_id}
                                </button>
                              )}
                              {rf.experiment_group && (
                                <button
                                  type="button"
                                  onClick={() => onOpenExperiment(rf.experiment_group!)}
                                  className="rounded bg-sky-400/10 px-1.5 py-0.5 text-[10px] text-sky-300 hover:underline"
                                >
                                  {rf.experiment_group} · 第 {rf.run_index ?? 1} 轮
                                </button>
                              )}
                            </div>
                            <span className={rf.trigger_kind === 'user_feedback' ? 'text-purple-300' : ''}>
                              {triggerLabel[rf.trigger_kind] || rf.trigger_kind}
                            </span>
                          </div>
                          <p className="text-sm">{rf.summary}</p>
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                            <span>产出 / 更新全局经验：</span>
                            {rf.lesson_ids.length ? (
                              rf.lesson_ids.map((lid) => (
                                <button
                                  key={lid}
                                  type="button"
                                  onClick={() => {
                                    setSubTab('library')
                                    setStageFilter('all')
                                    setOriginFilter('all')
                                    setQuery(lessonTitleById.get(lid) || lid)
                                  }}
                                  className="rounded border border-line bg-ink px-1.5 py-0.5 text-[11px] text-text hover:border-lime hover:text-lime"
                                >
                                  {lessonTitleById.get(lid) || lid}
                                </button>
                              ))
                            ) : (
                              <span>未新增（已有覆盖或一次性操作）</span>
                            )}
                          </div>
                        </div>
                      ))}
                      <div className={panelCls + ' py-2.5'}>
                        <Pagination
                          compact
                          page={safeReflectionPage}
                          pageSize={reflectionPageSize}
                          totalItems={reflections.length}
                          onPageChange={setReflectionPage}
                          onPageSizeChange={setReflectionPageSize}
                          pageSizeOptions={[10, 20, 50]}
                          itemLabel="条复盘"
                        />
                      </div>
                    </>
                  )}
                </div>

                <div className="space-y-3">
                  <h3 className="text-sm font-medium">离线门禁与盲评战报（{gateRuns.length}）</h3>
                  {!gateRuns.length ? (
                    <div className={panelCls + ' text-xs text-muted'}>
                      尚无门禁记录。自动提炼的候选经验会在空闲时抽取痛点样本与高分锚点样本进行离线回放与盲评。
                    </div>
                  ) : (
                    <>
                      {pagedGateRuns.map((g) => (
                        <details key={g.id} className={panelCls + ' group'}>
                          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm">
                            <ChevronRight className="h-4 w-4 shrink-0 text-muted group-open:rotate-90" />
                            <span
                              className={
                                'shrink-0 rounded px-1.5 py-0.5 text-xs ' +
                                (g.verdict === 'pass'
                                  ? 'bg-lime/15 text-lime'
                                  : g.verdict === 'fail'
                                    ? 'bg-amber/15 text-amber'
                                    : 'bg-ink text-muted')
                              }
                            >
                              {g.verdict === 'pass' ? '通过→灰度' : g.verdict === 'fail' ? '未过→淘汰' : '样本不足'}
                            </span>
                            <b className="min-w-0 flex-1 truncate">{g.lesson_title}</b>
                            <span className="shrink-0 text-xs text-muted num">
                              痛点 {g.pain_improved}/{g.pain_tested} · 锚点退步 {g.anchor_regressed}/{g.anchor_tested}
                            </span>
                          </summary>
                          <div className="mt-3 space-y-2 border-t border-line pt-3 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-muted">
                              <span>{g.summary}</span>
                              {g.ruleset && (
                                <span className="rounded bg-ink px-1.5 py-0.5 text-[11px]">
                                  {rulesetLabel(g.ruleset)}
                                </span>
                              )}
                            </div>
                            {(g.details_json || []).map((d, idx) => (
                              <div key={idx} className="space-y-1 rounded bg-ink p-2.5">
                                <div className="flex items-center justify-between">
                                  <span className="font-mono text-text">
                                    T{d.turn} · {d.kind === 'pain' ? '痛点样本' : '高分锚点'}
                                  </span>
                                  <span className={d.passed ? 'text-lime' : 'text-amber'}>
                                    盲评：
                                    {d.judgeWinner === 'proposed'
                                      ? '新方案胜'
                                      : d.judgeWinner === 'baseline'
                                        ? '旧方案胜'
                                        : '平局'}{' '}
                                    · 高风险 {d.baselineHighRisks}→{d.proposedHighRisks}
                                  </span>
                                </div>
                                <p className="text-muted">盲评理由：{d.judgeReason}</p>
                              </div>
                            ))}
                          </div>
                        </details>
                      ))}
                      <div className={panelCls + ' py-2.5'}>
                        <Pagination
                          compact
                          page={safeGatePage}
                          pageSize={gatePageSize}
                          totalItems={gateRuns.length}
                          onPageChange={setGatePage}
                          onPageSizeChange={setGatePageSize}
                          pageSizeOptions={[10, 20, 50]}
                          itemLabel="条战报"
                        />
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
