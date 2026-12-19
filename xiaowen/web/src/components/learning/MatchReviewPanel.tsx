import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, RefreshCw, Sparkles, Swords } from 'lucide-react'
import type { MatchSummary } from '../../types'
import { Pagination } from '../Pagination'
import {
  buttonCls,
  dimLabel,
  panelCls,
  rulesetLabel,
  scoreColor,
  statsText,
  statusBadge,
  triggerLabel,
  type MatchLearningPayload,
  type Step,
} from './types'

function Steps({ steps }: { steps: Step[] }) {
  if (!steps.length) return null
  return (
    <div className="my-2 space-y-1.5">
      {steps.map((s, i) => (
        <div key={i} className="text-xs leading-relaxed text-muted">
          <span className="font-mono text-text">
            {s.action_code} {Object.values(s.parameters).join(' · ')}
          </span>{' '}
          {s.status}
          {s.reason && <div>{s.reason}</div>}
          {s.result && <div>{s.result}</div>}
        </div>
      ))}
    </div>
  )
}

export function MatchReviewPanel({
  matches,
  selectedMatchId,
  data,
  loading,
  error,
  busy,
  stopInput,
  onChangeStopInput,
  onSelectMatch,
  onRefresh,
  onRunAutoCycle,
  onSaveLimit,
  onOpenExperiment,
  onOpenLesson,
}: {
  matches: MatchSummary[]
  selectedMatchId: string
  data: MatchLearningPayload | null
  loading: boolean
  error: string
  busy: string
  stopInput: string
  onChangeStopInput: (v: string) => void
  onSelectMatch: (matchId: string) => void
  onRefresh: () => Promise<void>
  onRunAutoCycle: () => Promise<void>
  onSaveLimit: (stop: number | null) => Promise<void>
  onOpenExperiment: (group: string) => void
  onOpenLesson: (lessonId: string) => void
}) {
  const [subTab, setSubTab] = useState<'turns' | 'reflections'>('turns')
  const [onlyLow, setOnlyLow] = useState(false)
  const [turnJump, setTurnJump] = useState('')
  const [turnPage, setTurnPage] = useState(1)
  const [turnPageSize, setTurnPageSize] = useState(15)
  const [reflectionPage, setReflectionPage] = useState(1)
  const [reflectionPageSize, setReflectionPageSize] = useState(10)

  const turnRecords = data?.turns ?? []
  const evaluatedTurns = data?.rollups ? data.rollups.map(evaluation=>({ evaluation })) : turnRecords.filter((t) => t.evaluation !== null)
  const reflections = data?.reflections ?? []
  const latest = turnRecords.at(-1)
  const timings = turnRecords.flatMap((r) => (r.duration === null ? [] : [r.duration]))

  useEffect(() => {
    setTurnPage(1)
    setReflectionPage(1)
  }, [selectedMatchId])

  useEffect(() => {
    setTurnPage(1)
  }, [onlyLow, turnPageSize])

  const filteredTurnRecords = useMemo(() => {
    return [...turnRecords]
      .reverse()
      .filter((r) => !onlyLow || (r.evaluation && (r.evaluation.overallScore < 75 || r.evaluation.severeIncident)))
  }, [turnRecords, onlyLow])

  const totalTurnPages = Math.max(1, Math.ceil(filteredTurnRecords.length / turnPageSize))
  const safeTurnPage = Math.min(turnPage, totalTurnPages)
  const pagedTurnRecords = useMemo(() => {
    const start = (safeTurnPage - 1) * turnPageSize
    return filteredTurnRecords.slice(start, start + turnPageSize)
  }, [filteredTurnRecords, safeTurnPage, turnPageSize])

  const totalReflectionPages = Math.max(1, Math.ceil(reflections.length / reflectionPageSize))
  const safeReflectionPage = Math.min(reflectionPage, totalReflectionPages)
  const pagedReflections = useMemo(() => {
    const start = (safeReflectionPage - 1) * reflectionPageSize
    return reflections.slice(start, start + reflectionPageSize)
  }, [reflections, safeReflectionPage, reflectionPageSize])

  const handleJumpTurn = (e: React.FormEvent) => {
    e.preventDefault()
    const num = Number(turnJump.trim().replace(/^t/i, ''))
    if (!Number.isFinite(num)) return
    const idx = filteredTurnRecords.findIndex((r) => r.turn === num)
    if (idx >= 0) {
      setTurnPage(Math.floor(idx / turnPageSize) + 1)
    }
  }

  const lessonById = useMemo(
    () => new Map((data?.dynamicLessons ?? []).map((l) => [l.id, l])),
    [data?.dynamicLessons],
  )

  const avgScore =
    evaluatedTurns.length > 0
      ? (
          evaluatedTurns.reduce((sum, t) => sum + (t.evaluation?.overallScore ?? 0), 0) /
          evaluatedTurns.length
        ).toFixed(1)
      : '—'
  const severeCount = evaluatedTurns.filter((t) => t.evaluation?.severeIncident).length
  const totalApplied = data?.appliedSummary?.totalApplications ?? turnRecords.reduce((s, r) => s + r.applied.length, 0)
  const uniqueApplied = data?.appliedSummary?.uniqueLessons ?? new Set(turnRecords.flatMap((r) => r.applied)).size

  const matchMeta = data?.match
  const selectedMatchSummary = matches.find((m) => m.id === selectedMatchId)

  return (
    <div className="space-y-4">
      {/* Match Selector Header */}
      <div className={panelCls + ' space-y-3'}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Swords className="h-4 w-4 shrink-0 text-lime" />
            <span className="text-sm font-semibold text-text">单局回合复盘</span>
            <select
              aria-label="复盘对局"
              className="min-w-0 max-w-full rounded-lg border border-line-strong bg-ink px-2.5 py-2 text-xs text-text"
              value={selectedMatchId}
              disabled={!!busy || matches.length === 0}
              onChange={(e) => onSelectMatch(e.target.value)}
            >
              {matches.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={buttonCls + ' border-lime/50 text-lime'}
              disabled={!!busy || !selectedMatchId}
              onClick={() => void onRunAutoCycle()}
            >
              <Sparkles className="mr-1.5 inline h-3 w-3" />
              {busy === 'auto-cycle' ? '自进化运行中…' : '立即运行本局复盘与门禁'}
            </button>
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy || !selectedMatchId}
              onClick={() => void onRefresh()}
            >
              <RefreshCw className="mr-1.5 inline h-3 w-3" />
              刷新
            </button>
          </div>
        </div>

        {(matchMeta || selectedMatchSummary) && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>
              {matchMeta?.civilization || selectedMatchSummary?.civilization} ·{' '}
              {matchMeta?.leader || selectedMatchSummary?.leader} ·{' '}
              {rulesetLabel(matchMeta?.ruleset || selectedMatchSummary?.ruleset)} · 当前 T
              {matchMeta?.currentTurn ?? selectedMatchSummary?.current_turn ?? 1}
            </span>
            {(matchMeta?.experimentGroup || selectedMatchSummary?.experiment_group) && (
              <button
                type="button"
                onClick={() =>
                  onOpenExperiment(matchMeta?.experimentGroup || selectedMatchSummary?.experiment_group || '')
                }
                className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2.5 py-0.5 text-[11px] text-sky-300 hover:border-sky-300"
              >
                实验组：{matchMeta?.experimentGroup || selectedMatchSummary?.experiment_group} · 第{' '}
                {matchMeta?.runIndex ?? selectedMatchSummary?.run_index ?? 1} 轮 → 去多轮对照
              </button>
            )}
          </div>
        )}
      </div>

      {error && <p className="text-sm text-amber">{error}</p>}
      {!selectedMatchId ? (
        <div className={panelCls + ' text-xs text-muted'}>暂无对局记录。</div>
      ) : loading && !data ? (
        <p className="text-sm text-muted">读取本局评分与复盘数据中…</p>
      ) : null}

      {data?.monitoring && (
        <div className={panelCls + ' space-y-2'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">局势监测、十回合承诺与计划连续性</h3>
            {data.strategicMilestones && (
              <span className="rounded-full border border-lime/35 bg-lime/10 px-2.5 py-0.5 text-[11px] text-lime">
                战略 v{data.strategicMilestones.version} · {data.strategicMilestones.phase_name} · 里程碑完成{' '}
                {data.strategicMilestones.counts.completed}/{data.strategicMilestones.counts.completed + data.strategicMilestones.counts.active + data.strategicMilestones.counts.paused + data.strategicMilestones.counts.abandoned}
              </span>
            )}
          </div>
          <p className="text-xs text-muted">
            监测字段为模型自报检查 / 有数据回合，承诺仅按已确认游戏动作结算（含合理取消与计划摇摆检测）。
          </p>
          <div className="flex flex-wrap gap-2 text-xs">
            {data.monitoring.domains.map((d) => (
              <span key={d.domain}>
                {({ cities: '城市', victory: '胜利', military: '军事', economy: '经济', technology: '科技', diplomacy: '外交' } as Record<string, string>)[d.domain]}{' '}
                {d.reported}/{d.available}
              </span>
            ))}
          </div>
          <p className="text-xs">
            已兑现 {data.monitoring.fulfilled} · 合理取消 {data.monitoring.cancelled ?? 0} · 逾期{' '}
            {data.monitoring.overdue} · 待验证 {data.monitoring.pending} · 有效兑现率{' '}
            {data.monitoring.fulfillmentRate == null ? '—' : Math.round(data.monitoring.fulfillmentRate * 100) + '%'}
            {data.monitoring.productionChurn != null && (
              <>
                {' '}· 无危机切产摇摆 <span className={data.monitoring.productionChurn.count > 0 ? 'text-amber' : 'text-lime'}>{data.monitoring.productionChurn.count} 次</span>
              </>
            )}
          </p>
          <div className="max-h-40 overflow-auto text-xs text-muted">
            {data.monitoring.commitments.map((c, i) => (
              <div key={c.id || i}>
                T{c.turn}→T{c.due_turn} {c.action_code} {JSON.stringify(c.parameters)} ·{' '}
                {({ fulfilled: '已兑现', cancelled: '已合理取消', overdue: '逾期', pending: '待验证' } as Record<string, string>)[c.status] || c.status}
                {c.cancel_reason ? `（${c.cancel_reason}）` : ''}
              </div>
            ))}
          </div>
        </div>
      )}
      {data && (
        <>
          {/* Single-Match-Only KPI Cards */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className={panelCls}>
              <div className="text-xs text-muted">本局平均综合分（{evaluatedTurns.length} 回合）</div>
              <div
                className={`mt-1.5 font-display text-3xl font-semibold num ${scoreColor(
                  evaluatedTurns.length ? Number(avgScore) : null,
                )}`}
              >
                {avgScore}
              </div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">本局严重事故回合</div>
              <div
                className={`mt-1.5 font-display text-3xl font-semibold num ${
                  severeCount > 0 ? 'text-amber' : 'text-lime'
                }`}
              >
                {severeCount}
              </div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">本局命中全局经验</div>
              <div className="mt-1.5 font-display text-3xl font-semibold num">
                <span className="text-lime">{totalApplied}</span>
                <span className="ml-1.5 text-sm font-normal text-muted">次（{uniqueApplied} 条）</span>
              </div>
            </div>
            <div className={panelCls}>
              <div className="text-xs text-muted">本局复盘归纳次数</div>
              <div className="mt-1.5 font-display text-3xl font-semibold text-text num">
                {reflections.length}
              </div>
            </div>
          </div>

          {/* Match Auto-Stop Turn Control (belongs to single match, not global or experiment group) */}
          <div className={panelCls + ' flex flex-wrap items-center justify-between gap-3'}>
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">
                本局实机评测暂停点：{data.limit ? <span className="font-mono text-lime">T{data.limit}</span> : '未设置'}
              </div>
              <p className="mt-0.5 text-xs text-muted">
                自动模式到达该回合后自动暂停，方便在多轮对照中对齐到同一回合（如 T30 或 T50）。保存不会启动游戏。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                aria-label="暂停回合"
                className="w-24 rounded-lg border border-line bg-ink px-2.5 py-1.5 text-xs text-text"
                placeholder="回合数"
                value={stopInput}
                onChange={(e) => onChangeStopInput(e.target.value)}
              />
              <button
                type="button"
                className={buttonCls}
                disabled={!!busy || !stopInput}
                onClick={() => void onSaveLimit(Number(stopInput))}
              >
                保存暂停点
              </button>
              <button
                type="button"
                className={buttonCls}
                disabled={!!busy || !data.limit}
                onClick={() => void onSaveLimit(null)}
              >
                清除
              </button>
            </div>
          </div>

          {/* Sub-tabs */}
          <nav className="flex flex-wrap gap-1 border-b border-line">
            <button
              type="button"
              aria-pressed={subTab === 'turns'}
              onClick={() => setSubTab('turns')}
              className={
                'border-b-2 px-3 py-2.5 text-sm ' +
                (subTab === 'turns'
                  ? 'border-lime font-medium text-lime'
                  : 'border-transparent text-muted hover:text-text')
              }
            >
              计划评分（{turnRecords.length} 份）
            </button>
            <button
              type="button"
              aria-pressed={subTab === 'reflections'}
              onClick={() => setSubTab('reflections')}
              className={
                'border-b-2 px-3 py-2.5 text-sm ' +
                (subTab === 'reflections'
                  ? 'border-lime font-medium text-lime'
                  : 'border-transparent text-muted hover:text-text')
              }
            >
              本局复盘流水（{reflections.length}）
            </button>
          </nav>

          {/* Sub-tab 1: Turn Evaluations */}
          {subTab === 'turns' && (
            <div className="space-y-3">
              {!latest ? (
                <p className="text-sm text-muted">本局暂无绑定可信观测的决策计划。</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-sm text-muted">
                      最新 T{latest.turn}　{statsText(latest.metrics)}
                    </p>
                    <div className="flex flex-wrap items-center gap-3">
                      <form onSubmit={handleJumpTurn} className="flex items-center gap-1">
                        <input
                          value={turnJump}
                          onChange={(e) => setTurnJump(e.target.value)}
                          placeholder="定位 T__"
                          aria-label="定位复盘回合号"
                          className="w-20 rounded-lg border border-line bg-ink px-2 py-1 font-mono text-xs text-text placeholder:text-faint"
                        />
                        <button
                          type="submit"
                          disabled={!turnJump.trim()}
                          className={buttonCls + ' py-1'}
                        >
                          定位
                        </button>
                      </form>
                      <label className="text-xs">
                        <input
                          type="checkbox"
                          className="mr-2 accent-lime"
                          checked={onlyLow}
                          onChange={(e) => setOnlyLow(e.target.checked)}
                        />
                        仅看低分（&lt;75）或事故回合
                      </label>
                    </div>
                  </div>
                  <p className="text-xs text-muted">
                    系统自动按执行、战术、经济与中长期节奏（T+5 / T+15 延迟回写）四维打分；低分/事故回合与你的纠偏意见会在空闲时自动沉淀到「全局经验库」。
                  </p>
                  {filteredTurnRecords.length === 0 ? (
                    <div className={panelCls + ' py-6 text-center text-xs text-muted'}>
                      当前筛选条件下没有低分或事故回合。
                    </div>
                  ) : (
                    <>
                      {pagedTurnRecords.map((r) => {
                      const ev = r.evaluation
                      return (
                        <details className={panelCls + ' group'} key={r.id}>
                          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-3">
                            <ChevronRight className="h-4 w-4 shrink-0 text-muted group-open:rotate-90" />
                            <b className="min-w-9 font-mono text-lime">T{r.turn}</b>
                            {ev && (
                              <span
                                className={`min-w-12 font-mono text-sm font-semibold num ${scoreColor(ev.overallScore)}`}
                              >
                                {ev.overallScore}分
                              </span>
                            )}
                            <span className="flex-1 text-sm">{r.summary}</span>
                            {ev && (
                              <span className="flex items-center gap-2 text-xs text-muted num">
                                <span>执 {ev.executionScore}</span>
                                <span>战 {ev.tacticalScore}</span>
                                <span>经 {ev.economyScore}</span>
                                <span>节 {ev.tempoScore ?? '待结算'}</span>
                                <span>城 {ev.decisionQuality?.cityManagement ?? '—'}</span>
                                <span>机会 {ev.decisionQuality?.opportunity ?? '—'}</span>
                                <span className="rounded bg-ink px-1.5 py-0.5">T+{ev.horizonSettled}</span>
                              </span>
                            )}
                            {ev?.severeIncident && (
                              <span className="shrink-0 rounded border border-amber/40 bg-amber/10 px-1.5 py-0.5 text-xs text-amber">
                                严重扣分
                              </span>
                            )}
                          </summary>
                          <div className="mt-4 space-y-3 border-t border-line pt-3">
                            <p className="text-xs text-muted">
                              {r.session} · {r.version} · {r.model} · {r.id}
                            </p>
                            {r.applied.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="text-faint">本回合命中全局经验：</span>
                                {r.applied.map((lid) => {
                                  const l = lessonById.get(lid)
                                  const badge = l ? statusBadge[l.status] : null
                                  return (
                                    <button
                                      key={lid}
                                      type="button"
                                      onClick={() => onOpenLesson(lid)}
                                      className="inline-flex items-center gap-1 rounded border border-line bg-ink px-2 py-0.5 text-[11px] text-text hover:border-lime hover:text-lime"
                                    >
                                      {badge && (
                                        <span className={`rounded border px-1 text-[10px] ${badge.cls}`}>
                                          {badge.short}
                                        </span>
                                      )}
                                      <span>{l?.title || lid}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                            {ev && ev.deductions.length > 0 && (
                              <div className="space-y-1.5 rounded-lg bg-ink p-3 text-xs">
                                <div className="font-medium text-text">自动扣分明细</div>
                                {ev.deductions.map((d, idx) => (
                                  <div key={idx} className="flex items-start gap-2">
                                    <span className="shrink-0 rounded bg-panel px-1.5 py-0.5 text-muted">
                                      {dimLabel[d.dim]}
                                    </span>
                                    <span className="shrink-0 font-mono text-amber num">{d.penalty}</span>
                                    <span className={d.severity === 'severe' ? 'text-amber' : 'text-muted'}>
                                      {d.detail}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                            {r.goal && (
                              <p className="text-xs text-muted">
                                阶段目标：{r.goal} · T{r.reviewBy} 前复核
                              </p>
                            )}
                            <Steps steps={r.submitted} />
                            <div className="space-y-1.5 rounded-lg bg-ink p-3 text-xs text-muted">
                              <p>决策时　{statsText(r.metrics)}</p>
                              {r.windows.map((x) => (
                                <p key={x.offset}>
                                  +{x.offset} 回合　{x.after ? statsText(x.after) : '暂无连续记录'}
                                </p>
                              ))}
                            </div>
                          </div>
                        </details>
                      )
                    })}
                      <div className={panelCls + ' py-3'}>
                        <Pagination
                          page={safeTurnPage}
                          pageSize={turnPageSize}
                          totalItems={filteredTurnRecords.length}
                          onPageChange={setTurnPage}
                          onPageSizeChange={setTurnPageSize}
                          pageSizeOptions={[15, 30, 50]}
                          itemLabel="个回合"
                        />
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {/* Sub-tab 2: This Match's Reflections */}
          {subTab === 'reflections' && (
            <div className="space-y-3">
              <p className="text-xs text-muted">
                仅显示本局触发的自动复盘与玩家纠偏记录；提炼出的经验均会写入「全局经验库」并经门禁/灰度验证。
              </p>
              {!reflections.length ? (
                <div className={panelCls + ' text-xs text-muted'}>本局尚无复盘或意见归纳记录。</div>
              ) : (
                <>
                  {pagedReflections.map((rf) => (
                    <div key={rf.id} className={panelCls + ' space-y-2'}>
                      <div className="flex items-center justify-between text-xs text-muted">
                        <span className="font-mono text-lime">{rf.turn_range}</span>
                        <span className={rf.trigger_kind === 'user_feedback' ? 'text-purple-300' : ''}>
                          {triggerLabel[rf.trigger_kind] || rf.trigger_kind}
                        </span>
                      </div>
                      <p className="text-sm">{rf.summary}</p>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                        <span>产出 / 更新全局经验：</span>
                        {rf.lesson_ids.length ? (
                          rf.lesson_ids.map((lid) => {
                            const l = lessonById.get(lid)
                            return (
                              <button
                                key={lid}
                                type="button"
                                onClick={() => onOpenLesson(lid)}
                                className="rounded border border-line bg-ink px-2 py-0.5 text-[11px] text-text hover:border-lime hover:text-lime"
                              >
                                {l?.title || lid}
                              </button>
                            )
                          })
                        ) : (
                          <span>未新增（已有覆盖或一次性操作）</span>
                        )}
                      </div>
                    </div>
                  ))}
                  <div className={panelCls + ' py-3'}>
                    <Pagination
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
          )}

          <p className="text-xs text-muted">
            本局共 {turnRecords.length} 版计划，{evaluatedTurns.length} 个已评分回合，平均综合得分 {avgScore}，引用全局经验 {totalApplied} 次。
            {timings.length
              ? '平均推理 ' +
                (timings.reduce((a, b) => a + b, 0) / timings.length / 1000).toFixed(1) +
                ' 秒。'
              : ''}
          </p>
        </>
      )}
    </div>
  )
}
