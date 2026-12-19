import { useCallback, useEffect, useState } from 'react'
import {
  Building2,
  CheckCircle2,
  Clock,
  Coins,
  Compass,
  Flag,
  History,
  Lock,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Swords,
  Unlock,
  XCircle,
} from 'lucide-react'
import { api } from '../../api'
import type { StrategicPlanRecord, StrategicPlanResponse } from '../../types'

interface StrategicPlanTabProps {
  matchId: string
  matchStatus: 'ongoing' | 'completed'
  currentTurn: number
  victoryGoal: string
  refreshToken?: number
}

const TRIGGER_LABEL: Record<string, string> = {
  initial: '开局建档',
  periodic: '定期续期（15T）',
  city_change: '城市数量变化',
  war_peace: '宣战 / 议和变动',
  era_change: '进入新时代',
  milestone_shift: '阶段里程碑切换',
  user_edit: '玩家主动修订',
  model_request: '模型申请重算',
}

const STANCE_BADGE: Record<string, { label: string; cls: string }> = {
  ally: { label: '结盟友好', cls: 'border-lime/40 bg-[rgba(198,255,61,0.1)] text-lime' },
  peace_trade: { label: '和平交易', cls: 'border-sky-400/40 bg-sky-400/10 text-sky-300' },
  cautious: { label: '保持戒备', cls: 'border-amber/40 bg-[rgba(255,181,71,0.1)] text-amber' },
  prepare_war: { label: '备战中', cls: 'border-amber/60 bg-[rgba(255,181,71,0.16)] text-amber' },
  at_war: { label: '交战状态', cls: 'border-rose-400/50 bg-rose-400/15 text-rose-300' },
}

const RESOURCE_LABEL: Record<string, string> = {
  gold: '金币',
  faith: '信仰',
  iron: '铁',
  horses: '马',
  builder_charge: '建造者劳力',
}

function milestoneStatusBadge(status: string, deferred?: boolean) {
  if (status === 'completed') {
    return { label: '已完成', cls: 'border-lime/40 bg-[rgba(198,255,61,0.12)] text-lime' }
  }
  if (status === 'abandoned') {
    return { label: '已放弃', cls: 'border-line bg-ink text-faint' }
  }
  if (status === 'paused' || deferred) {
    return {
      label: deferred ? '危机暂缓' : '已暂停',
      cls: 'border-amber/40 bg-[rgba(255,181,71,0.12)] text-amber',
    }
  }
  return { label: '推进中', cls: 'border-sky-400/40 bg-sky-400/10 text-sky-300' }
}

export function StrategicPlanTab({
  matchId,
  matchStatus,
  currentTurn,
  victoryGoal,
  refreshToken = 0,
}: StrategicPlanTabProps) {
  const [data, setData] = useState<StrategicPlanResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [userNote, setUserNote] = useState('')
  const [error, setError] = useState('')
  const [showHistory, setShowHistory] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api.getStrategicPlan(matchId)
      setData(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载长期战略失败')
    } finally {
      setLoading(false)
    }
  }, [matchId])

  useEffect(() => {
    void load()
  }, [load, currentTurn, refreshToken])

  const handleRefresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setError('')
    try {
      const res = await api.refreshStrategicPlan(matchId, userNote.trim() || undefined)
      setData(res)
      setUserNote('')
    } catch (err) {
      setError(err instanceof Error ? err.message : '重新推演长期战略失败')
    } finally {
      setRefreshing(false)
    }
  }

  const handleToggleLock = async (record: StrategicPlanRecord) => {
    setBusyAction('lock')
    setError('')
    try {
      const res = await api.patchStrategicPlan(matchId, {
        plan_id: record.id,
        locked_by_user: !record.locked_by_user,
      })
      setData((prev) => ({
        ...res,
        commitments: prev?.commitments ?? null,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换锁定状态失败')
    } finally {
      setBusyAction(null)
    }
  }

  const handleMilestoneOp = async (
    record: StrategicPlanRecord,
    milestoneId: string,
    op: 'pause' | 'resume' | 'abandon' | 'complete',
  ) => {
    setBusyAction(`${milestoneId}:${op}`)
    setError('')
    try {
      const reasonMap: Record<typeof op, string> = {
        pause: '玩家手动暂停该阶段里程碑',
        resume: '玩家手动恢复该阶段里程碑',
        abandon: '玩家手动放弃该阶段里程碑',
        complete: '玩家确认该里程碑已达成',
      }
      const res = await api.patchStrategicPlan(matchId, {
        plan_id: record.id,
        plan_updates: [
          {
            target_kind: 'milestone',
            target_id: milestoneId,
            op,
            reason: reasonMap[op],
          },
        ],
      })
      setData((prev) => ({
        ...res,
        commitments: prev?.commitments ?? null,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新里程碑状态失败')
    } finally {
      setBusyAction(null)
    }
  }

  const handleReleaseReservation = async (record: StrategicPlanRecord, reservationId: string) => {
    setBusyAction(`res:${reservationId}`)
    setError('')
    try {
      const res = await api.patchStrategicPlan(matchId, {
        plan_id: record.id,
        plan_updates: [
          {
            target_kind: 'reservation',
            target_id: reservationId,
            op: 'release_reservation',
            reason: '玩家手动释放该资源预留',
          },
        ],
      })
      setData((prev) => ({
        ...res,
        commitments: prev?.commitments ?? null,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : '释放资源预留失败')
    } finally {
      setBusyAction(null)
    }
  }

  const current = data?.current ?? null
  const doc = current?.plan_json ?? null
  const progress = current?.progress_json ?? null
  const commitments = data?.commitments ?? null

  return (
    <div className="space-y-4 pb-6">
      {/* Control & Recompute Header */}
      <div className="rounded-[16px] border border-line bg-panel p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Compass className="h-4 w-4 text-lime" />
              <h3 className="font-display text-[16px] font-semibold text-text">
                {doc ? `v${current!.version} · ${doc.phase_name}` : '本局长期战略档案'}
              </h3>
              <span className="rounded-full border border-line-strong bg-raised px-2.5 py-0.5 font-mono text-[11px] text-muted">
                目标：{victoryGoal}
              </span>
              {data && !data.enabled && (
                <span className="rounded-full border border-amber/40 bg-[rgba(255,181,71,0.1)] px-2.5 py-0.5 text-[11px] text-amber">
                  已在对局配置中关闭自动规划（基线模式）
                </span>
              )}
              {current?.locked_by_user && (
                <span className="inline-flex items-center gap-1 rounded-full border border-lime/40 bg-[rgba(198,255,61,0.1)] px-2.5 py-0.5 text-[11px] text-lime">
                  <Lock className="h-3 w-3" />
                  玩家已锁定
                </span>
              )}
            </div>
            {doc ? (
              <p className="mt-2 text-[13px] leading-relaxed text-text">{doc.grand_thesis}</p>
            ) : (
              <p className="mt-2 text-[13px] text-muted">
                尚未生成本局长期战略。进入首城后小文会自动建档，你也可以在下方补充长期指令后立即触发推演。
              </p>
            )}
            {current && (
              <div className="mt-2 flex flex-wrap items-center gap-3 font-mono text-[11px] text-faint">
                <span>制定于 T{current.turn_number}</span>
                <span>规划窗口 T{doc!.horizon_turns[0]}–T{doc!.horizon_turns[1]}</span>
                <span>触发：{TRIGGER_LABEL[current.trigger_reason] || current.trigger_reason}</span>
                {doc?.revision_reason && <span className="text-muted">说明：{doc.revision_reason}</span>}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {current && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleToggleLock(current)}
                className={`inline-flex h-9 items-center gap-1.5 rounded-[10px] border px-3 text-[12px] font-medium transition-colors disabled:opacity-50 ${
                  current.locked_by_user
                    ? 'border-lime bg-[rgba(198,255,61,0.1)] text-lime'
                    : 'border-line-strong bg-raised text-text hover:border-lime hover:text-lime'
                }`}
              >
                {current.locked_by_user ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                {current.locked_by_user ? '解除锁定' : '锁定当前战略'}
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void load()}
              className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line-strong bg-raised px-3 text-[12px] text-muted hover:text-text disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>
        </div>

        {/* Manual recompute bar */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3.5">
          <input
            type="text"
            value={userNote}
            onChange={(e) => setUserNote(e.target.value)}
            placeholder="可选：补充本局长期战略指令（例如：T50 前抢金字塔并先走双学院，不与罗马开战）..."
            className="h-9 min-w-[240px] flex-1 rounded-[10px] border border-line-strong bg-ink px-3 text-[12px] text-text placeholder:text-faint focus:border-lime focus:outline-none"
          />
          <button
            type="button"
            disabled={refreshing || matchStatus === 'completed'}
            onClick={() => void handleRefresh()}
            className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-lime px-3.5 text-[12px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
          >
            <Sparkles className={`h-3.5 w-3.5 ${refreshing ? 'animate-pulse' : ''}`} />
            {refreshing ? '推演长期战略中...' : current ? '重新推演本局战略' : '立即生成长期战略'}
          </button>
        </div>

        {error && <p className="mt-2.5 text-[12px] text-amber">{error}</p>}
      </div>

      {/* Crisis / Resume banner */}
      {progress?.crisis && (
        <div className="flex items-center gap-2 rounded-[12px] border border-amber/40 bg-[rgba(255,181,71,0.08)] px-4 py-2.5 text-[12px] text-amber">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>当前处于近城威胁/平民暴露危机，非防御类长期里程碑已自动标记为「危机暂缓」，威胁解除后将提示衔接恢复。</span>
        </div>
      )}
      {!progress?.crisis && progress?.resumable_after_crisis && progress.resumable_after_crisis.length > 0 && (
        <div className="flex items-center gap-2 rounded-[12px] border border-lime/40 bg-[rgba(198,255,61,0.08)] px-4 py-2.5 text-[12px] text-lime">
          <PlayCircle className="h-4 w-4 shrink-0" />
          <span>
            危机已解除，待恢复原计划：{progress.resumable_after_crisis.map((r) => r.title).join('、')}
          </span>
        </div>
      )}

      {doc && current && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Milestones */}
          <section className="rounded-[16px] border border-line bg-panel p-5 xl:col-span-7">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Flag className="h-4 w-4 text-lime" />
                <h4 className="font-display text-[15px] font-semibold text-text">阶段里程碑（确定性核验）</h4>
              </div>
              {progress?.counts && (
                <span className="font-mono text-[11px] text-muted">
                  完成 {progress.counts.completed} · 推进 {progress.counts.active} · 暂停 {progress.counts.paused}
                </span>
              )}
            </div>

            <div className="mt-3 space-y-2.5">
              {doc.milestones.length === 0 ? (
                <p className="text-[12px] text-faint">本版战略未设定里程碑。</p>
              ) : (
                doc.milestones.map((m) => {
                  const mp = progress?.milestones?.find((p) => p.id === m.id)
                  const badge = milestoneStatusBadge(m.status, mp?.temporarily_deferred_by_crisis)
                  return (
                    <div
                      key={m.id}
                      className="rounded-[12px] border border-line bg-raised/60 p-3.5 transition-colors hover:border-line-strong"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[13px] font-semibold text-text">{m.title}</span>
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}>
                              {badge.label}
                            </span>
                            <span className="font-mono text-[11px] text-faint">目标 T{m.due_turn}</span>
                            {mp && mp.current_value != null && mp.target_value != null && (
                              <span className="rounded bg-ink px-1.5 py-0.5 font-mono text-[10.5px] text-lime">
                                实测 {mp.current_value} / {mp.target_value}
                              </span>
                            )}
                          </div>
                          {m.pause_reason && (
                            <p className="text-[11.5px] text-amber">
                              暂停原因：{m.pause_reason}
                              {m.resume_condition ? ` · 恢复条件：${m.resume_condition}` : ''}
                            </p>
                          )}
                          {m.abandon_reason && (
                            <p className="text-[11.5px] text-faint">放弃理由：{m.abandon_reason}</p>
                          )}
                          {m.achieved_turn != null && (
                            <p className="text-[11.5px] text-lime">已于 T{m.achieved_turn} 自动核验达成</p>
                          )}
                        </div>

                        {m.status !== 'completed' && m.status !== 'abandoned' && (
                          <div className="flex items-center gap-1.5">
                            {m.status === 'active' ? (
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void handleMilestoneOp(current, m.id, 'pause')}
                                className="inline-flex items-center gap-1 rounded-[8px] border border-line-strong bg-ink px-2 py-1 text-[11px] text-muted hover:border-amber hover:text-amber"
                              >
                                <PauseCircle className="h-3 w-3" />
                                暂停
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void handleMilestoneOp(current, m.id, 'resume')}
                                className="inline-flex items-center gap-1 rounded-[8px] border border-line-strong bg-ink px-2 py-1 text-[11px] text-lime hover:border-lime"
                              >
                                <PlayCircle className="h-3 w-3" />
                                恢复
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => void handleMilestoneOp(current, m.id, 'complete')}
                              className="inline-flex items-center gap-1 rounded-[8px] border border-line-strong bg-ink px-2 py-1 text-[11px] text-muted hover:border-lime hover:text-lime"
                            >
                              <CheckCircle2 className="h-3 w-3" />
                              完成
                            </button>
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => void handleMilestoneOp(current, m.id, 'abandon')}
                              className="inline-flex items-center gap-1 rounded-[8px] border border-line-strong bg-ink px-2 py-1 text-[11px] text-muted hover:border-rose-400 hover:text-rose-300"
                            >
                              <XCircle className="h-3 w-3" />
                              放弃
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </section>

          {/* Resource Reservations (Long-term Strategic Layer) */}
          <section className="rounded-[16px] border border-line bg-panel p-5 xl:col-span-5">
            <div className="flex items-center gap-2">
              <Coins className="h-4 w-4 text-lime" />
              <h4 className="font-display text-[15px] font-semibold text-text">战略资源预留</h4>
            </div>
            <div className="mt-3 space-y-2">
              {doc.resource_reservations.length === 0 ? (
                <p className="text-[12px] text-faint">当前无资源预留，资金与信仰可自由支配。</p>
              ) : (
                doc.resource_reservations.map((r) => {
                  const rs = progress?.reservations?.find((item) => item.id === r.id)
                  return (
                    <div
                      key={r.id}
                      className="flex items-start justify-between gap-2 rounded-[10px] border border-line bg-raised/60 px-3 py-2.5"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-text">
                          <span className="font-mono text-lime">
                            {RESOURCE_LABEL[r.resource] || r.resource} {r.amount}
                          </span>
                          <span className="font-mono text-[11px] text-faint">至 T{r.until_turn}</span>
                          {rs?.current_balance != null && (
                            <span className="font-mono text-[11px] text-muted">
                              当前 {rs.current_balance} · 自由 {rs.free_balance}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-muted">{r.purpose}</p>
                      </div>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleReleaseReservation(current, r.id)}
                        className="shrink-0 rounded-[8px] border border-line-strong bg-ink px-2 py-1 text-[11px] text-muted hover:border-amber hover:text-amber"
                      >
                        释放
                      </button>
                    </div>
                  )
                })
              )}
            </div>
          </section>

          {/* Tech/Civic Focus + City Roles + Diplomacy */}
          <section className="rounded-[16px] border border-line bg-panel p-5 xl:col-span-6">
            <h4 className="font-display text-[15px] font-semibold text-text">科技与市政奔袭重点</h4>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <div className="text-[11px] font-medium uppercase tracking-wider text-faint">关键科技</div>
                {doc.tech_focus.length === 0 ? (
                  <p className="text-[12px] text-faint">未指定</p>
                ) : (
                  doc.tech_focus.map((t, i) => (
                    <div key={`${t.code}-${i}`} className="rounded-[10px] border border-line bg-raised/50 p-2.5">
                      <div className="font-mono text-[12px] font-semibold text-lime">{t.code}</div>
                      <div className="mt-0.5 text-[11.5px] text-muted">{t.reason}</div>
                      {t.eureka_plan && (
                        <div className="mt-1 text-[11px] text-sky-300">尤里卡：{t.eureka_plan}</div>
                      )}
                    </div>
                  ))
                )}
              </div>
              <div className="space-y-2">
                <div className="text-[11px] font-medium uppercase tracking-wider text-faint">关键市政</div>
                {doc.civic_focus.length === 0 ? (
                  <p className="text-[12px] text-faint">未指定</p>
                ) : (
                  doc.civic_focus.map((c, i) => (
                    <div key={`${c.code}-${i}`} className="rounded-[10px] border border-line bg-raised/50 p-2.5">
                      <div className="font-mono text-[12px] font-semibold text-lime">{c.code}</div>
                      <div className="mt-0.5 text-[11.5px] text-muted">{c.reason}</div>
                      {c.inspiration_plan && (
                        <div className="mt-1 text-[11px] text-sky-300">鼓舞：{c.inspiration_plan}</div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </section>

          <section className="rounded-[16px] border border-line bg-panel p-5 xl:col-span-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <Building2 className="h-4 w-4 text-lime" />
                  <h4 className="font-display text-[15px] font-semibold text-text">各城长期职能</h4>
                </div>
                <div className="mt-3 space-y-2">
                  {doc.city_roles.length === 0 ? (
                    <p className="text-[12px] text-faint">尚无城市职能分工</p>
                  ) : (
                    doc.city_roles.map((r) => (
                      <div key={r.city_id} className="rounded-[10px] border border-line bg-raised/50 p-2.5">
                        <div className="text-[12.5px] font-semibold text-text">{r.city_name}</div>
                        <div className="mt-0.5 text-[11.5px] text-muted">{r.role}</div>
                        {r.next_projects.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {r.next_projects.map((p, idx) => (
                              <span
                                key={`${p}-${idx}`}
                                className="rounded bg-ink px-1.5 py-0.5 font-mono text-[10px] text-faint"
                              >
                                {p}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className="flex items-center gap-1.5">
                  <Swords className="h-4 w-4 text-lime" />
                  <h4 className="font-display text-[15px] font-semibold text-text">外交立场</h4>
                </div>
                <div className="mt-3 space-y-2">
                  {doc.diplomacy_stance.length === 0 ? (
                    <p className="text-[12px] text-faint">尚未结识主要文明或无特殊立场</p>
                  ) : (
                    doc.diplomacy_stance.map((d, i) => {
                      const sb = STANCE_BADGE[d.stance] || STANCE_BADGE.cautious
                      return (
                        <div
                          key={`${d.civ_name}-${i}`}
                          className="rounded-[10px] border border-line bg-raised/50 p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12.5px] font-semibold text-text">{d.civ_name}</span>
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] ${sb.cls}`}>
                              {sb.label}
                            </span>
                          </div>
                          {d.note && <div className="mt-1 text-[11.5px] text-muted">{d.note}</div>}
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* Independent Short-Term Commitments Section (separated from 15-50T Strategic Plan) */}
      <section className="rounded-[16px] border border-line bg-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-sky-300" />
            <h4 className="font-display text-[15px] font-semibold text-text">短期承诺（10T 动作追踪）</h4>
            <span className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2 py-0.5 font-mono text-[10.5px] text-sky-300">
              待履约 {commitments?.active.length ?? 0}
            </span>
          </div>
          {commitments && (
            <span className="font-mono text-[11px] text-faint">
              近 5T 已兑现 {commitments.recently_fulfilled_count} · 近期逾期 {commitments.recently_overdue.length}
            </span>
          )}
        </div>
        <p className="mt-1 text-[11.5px] text-muted">
          与上方 15–50T 长期战略独立：短期承诺由每回合规划自动生成，用于未来 10 回合内的具体动作回流与兑现核验。
        </p>
        <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2">
          {!commitments || (commitments.active.length === 0 && commitments.recently_overdue.length === 0) ? (
            <p className="text-[12px] text-faint">当前无待履约或近期逾期的十回合承诺。</p>
          ) : (
            <>
              {commitments.active.map((c) => (
                <div
                  key={c.id}
                  className="rounded-[10px] border border-line bg-raised/60 px-3 py-2 text-[12px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-mono font-medium text-sky-300">{c.action_code}</span>
                    <span className="font-mono text-[11px] text-lime">
                      T{c.created_turn}→T{c.due_turn}（剩 {c.turns_remaining}T）
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-muted">
                    {JSON.stringify(c.parameters)}
                  </div>
                  {c.pause_reason && (
                    <div className="mt-1 text-[11px] text-amber">已暂停：{c.pause_reason}</div>
                  )}
                  {c.stale_reason && (
                    <div className="mt-1 text-[11px] text-amber">预检提示：{c.stale_reason}</div>
                  )}
                </div>
              ))}
              {commitments.recently_overdue.map((c) => (
                <div
                  key={`overdue-${c.id}`}
                  className="rounded-[10px] border border-amber/35 bg-[rgba(255,181,71,0.06)] px-3 py-2 text-[12px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-mono font-medium text-amber">{c.action_code}</span>
                    <span className="font-mono text-[11px] text-amber">
                      T{c.created_turn}→T{c.due_turn}（已逾期 {c.turns_overdue}T）
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-muted">
                    {JSON.stringify(c.parameters)}
                  </div>
                  {c.stale_reason && (
                    <div className="mt-1 text-[11px] text-amber">{c.stale_reason}</div>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      </section>

      {/* Version History */}
      {data && data.history.length > 1 && (
        <section className="rounded-[16px] border border-line bg-panel p-5">
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="flex w-full items-center justify-between text-left"
          >
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-lime" />
              <h4 className="font-display text-[15px] font-semibold text-text">
                战略演进历史（共 {data.history.length} 个版本）
              </h4>
            </div>
            <span className="text-[12px] text-muted">{showHistory ? '收起' : '展开查看'}</span>
          </button>
          {showHistory && (
            <div className="mt-3 space-y-2 border-t border-line pt-3">
              {data.history.map((h) => (
                <div
                  key={h.id}
                  className="rounded-[10px] border border-line bg-raised/40 px-3 py-2.5 text-[12px]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-ink px-1.5 py-0.5 font-mono text-[11px] text-lime">
                      v{h.version} · T{h.turn_number}
                    </span>
                    <span className="font-semibold text-text">{h.plan_json.phase_name}</span>
                    <span className="text-[11px] text-faint">
                      {TRIGGER_LABEL[h.trigger_reason] || h.trigger_reason}
                    </span>
                  </div>
                  <p className="mt-1 text-muted">{h.plan_json.grand_thesis}</p>
                  {h.plan_json.revision_reason && (
                    <p className="mt-0.5 text-[11px] text-faint">变更理由：{h.plan_json.revision_reason}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
