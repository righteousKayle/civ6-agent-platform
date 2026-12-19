import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Coins,
  Compass,
  Flag,
  Lock,
  PauseCircle,
  PlayCircle,
  ShieldAlert,
  Sparkles,
  Swords,
  Unlock,
  XCircle,
} from 'lucide-react'
import { api } from '../../api'
import type { StrategicPlanRecord, StrategicPlanResponse } from '../../types'

interface TurnStrategicPlanCardProps {
  matchId: string
  matchStatus: 'ongoing' | 'completed'
  turnNumber: number
  isLatestTurn: boolean
  victoryGoal?: string
  refreshToken?: number
}

const RESOURCE_LABEL: Record<string, string> = {
  gold: '金币',
  faith: '信仰',
  iron: '铁',
  horses: '马',
  builder_charge: '建造者劳力',
}

const STANCE_LABEL: Record<string, { label: string; cls: string }> = {
  ally: { label: '结盟友好', cls: 'border-lime/40 bg-[rgba(198,255,61,0.1)] text-lime' },
  peace_trade: { label: '和平交易', cls: 'border-sky-400/40 bg-sky-400/10 text-sky-300' },
  cautious: { label: '保持戒备', cls: 'border-amber/40 bg-[rgba(255,181,71,0.1)] text-amber' },
  prepare_war: { label: '备战中', cls: 'border-amber/60 bg-[rgba(255,181,71,0.16)] text-amber' },
  at_war: { label: '交战状态', cls: 'border-rose-400/50 bg-rose-400/15 text-rose-300' },
}

function milestoneBadge(status: string, deferred?: boolean) {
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

export function TurnStrategicPlanCard({
  matchId,
  matchStatus,
  turnNumber,
  isLatestTurn,
  victoryGoal,
  refreshToken = 0,
}: TurnStrategicPlanCardProps) {
  const [data, setData] = useState<StrategicPlanResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [planExpanded, setPlanExpanded] = useState(false)
  const [commitmentsExpanded, setCommitmentsExpanded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [userNote, setUserNote] = useState('')
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api.getStrategicPlan(matchId, turnNumber)
      setData(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载本回合规划数据失败')
    } finally {
      setLoading(false)
    }
  }, [matchId, turnNumber])

  useEffect(() => {
    void load()
  }, [load, refreshToken])

  const handleRefresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setError('')
    try {
      const res = await api.refreshStrategicPlan(matchId, userNote.trim() || undefined)
      setData(res)
      setUserNote('')
      setPlanExpanded(true)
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
        turn_scoped: prev?.turn_scoped,
        latest_version: prev?.latest_version,
        commitments: prev?.commitments ?? null,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换锁定失败')
    } finally {
      setBusyAction(null)
    }
  }

  const handleMilestoneOp = async (
    record: StrategicPlanRecord,
    milestoneId: string,
    op: 'pause' | 'resume' | 'complete' | 'abandon',
  ) => {
    setBusyAction(`${milestoneId}:${op}`)
    setError('')
    try {
      const reasonMap: Record<typeof op, string> = {
        pause: '玩家于回合页暂停该里程碑',
        resume: '玩家于回合页恢复该里程碑',
        complete: '玩家确认该里程碑已完成',
        abandon: '玩家于回合页放弃该里程碑',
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
        turn_scoped: prev?.turn_scoped,
        latest_version: prev?.latest_version,
        commitments: prev?.commitments ?? null,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新里程碑失败')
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
        turn_scoped: prev?.turn_scoped,
        latest_version: prev?.latest_version,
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
  const activeCommitments = commitments?.active ?? []
  const overdueCommitments = commitments?.recently_overdue ?? []
  const activeReservations = (progress?.reservations ?? []).filter((r) => !r.expired)
  const isHistoricalVersion =
    Boolean(current && data?.latest_version && current.version < data.latest_version)

  return (
    <div className="space-y-3">
      {/* 1. Long-Term Strategic Plan Card (15-50T Macro Layer, independent from 10T commitments) */}
      <section className="rounded-[16px] border border-line bg-panel px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Compass className="h-4 w-4 shrink-0 text-lime" />
              <span className="font-display text-[14px] font-semibold text-text">
                {doc
                  ? `T${turnNumber} 长期战略 · v${current!.version} ${doc.phase_name}`
                  : `T${turnNumber} 长期战略`}
              </span>
              {victoryGoal && (
                <span className="rounded-full border border-line-strong bg-raised px-2 py-0.5 font-mono text-[10.5px] text-muted">
                  {victoryGoal}
                </span>
              )}
              {doc && (
                <span className="rounded-full border border-line bg-ink px-2 py-0.5 font-mono text-[10.5px] text-faint">
                  T{doc.horizon_turns[0]}–T{doc.horizon_turns[1]}
                </span>
              )}
              {progress?.counts && doc && (
                <span className="rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2 py-0.5 font-mono text-[10.5px] text-lime">
                  里程碑 {progress.counts.completed}/{doc.milestones.length}
                </span>
              )}
              {activeReservations.length > 0 && (
                <span className="rounded-full border border-amber/35 bg-[rgba(255,181,71,0.1)] px-2 py-0.5 font-mono text-[10.5px] text-amber">
                  预留{' '}
                  {activeReservations
                    .map((r) => `${RESOURCE_LABEL[r.resource] || r.resource} ${r.amount}`)
                    .join(' · ')}
                </span>
              )}
              {progress?.crisis && (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber/50 bg-[rgba(255,181,71,0.14)] px-2 py-0.5 text-[10.5px] font-medium text-amber">
                  <ShieldAlert className="h-3 w-3" />
                  危机暂缓
                </span>
              )}
              {current?.locked_by_user && (
                <span className="inline-flex items-center gap-1 rounded-full border border-lime/40 bg-[rgba(198,255,61,0.1)] px-2 py-0.5 text-[10.5px] text-lime">
                  <Lock className="h-3 w-3" />
                  已锁定
                </span>
              )}
              {isHistoricalVersion && (
                <span className="rounded-full border border-line bg-raised px-2 py-0.5 font-mono text-[10.5px] text-faint">
                  历史快照（最新 v{data?.latest_version}）
                </span>
              )}
              {data && !data.enabled && (
                <span className="rounded-full border border-amber/40 bg-[rgba(255,181,71,0.08)] px-2 py-0.5 text-[10.5px] text-amber">
                  已关闭自动长期规划
                </span>
              )}
            </div>

            {loading && !data ? (
              <p className="mt-1.5 text-[12px] text-faint">正在读取本回合长期战略快照...</p>
            ) : doc ? (
              <div className="mt-1.5 space-y-1.5">
                <p className="text-[12.5px] leading-relaxed text-muted">{doc.grand_thesis}</p>
                {!planExpanded && progress?.milestones && progress.milestones.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {progress.milestones
                      .filter((m) => m.status !== 'abandoned')
                      .slice(0, 4)
                      .map((m) => {
                        const badge = milestoneBadge(m.status, m.temporarily_deferred_by_crisis)
                        return (
                          <span
                            key={m.id}
                            className={`inline-flex items-center gap-1 rounded-[8px] border px-2 py-0.5 text-[11px] ${badge.cls}`}
                          >
                            <Flag className="h-2.5 w-2.5 shrink-0" />
                            <span className="max-w-[200px] truncate">{m.title}</span>
                            {m.current_value != null && m.target_value != null ? (
                              <span className="font-mono text-[10px]">
                                {m.current_value}/{m.target_value}
                              </span>
                            ) : (
                              <span className="font-mono text-[10px]">T{m.due_turn}</span>
                            )}
                          </span>
                        )
                      })}
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-1.5 text-[12px] text-faint">
                截至 T{turnNumber} 尚未生成长期战略档案（下一次回合思考时将自动建档，也可点击右侧立即生成）。
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!doc && matchStatus === 'ongoing' && isLatestTurn && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
                className="inline-flex h-8 items-center gap-1 rounded-[9px] bg-lime px-2.5 text-[11.5px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
              >
                <Sparkles className={`h-3 w-3 ${refreshing ? 'animate-pulse' : ''}`} />
                {refreshing ? '生成中...' : '生成长期战略'}
              </button>
            )}
            {current && isLatestTurn && matchStatus === 'ongoing' && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleToggleLock(current)}
                className={`inline-flex h-8 items-center gap-1 rounded-[9px] border px-2.5 text-[11.5px] transition-colors disabled:opacity-50 ${
                  current.locked_by_user
                    ? 'border-lime bg-[rgba(198,255,61,0.1)] text-lime'
                    : 'border-line-strong bg-raised text-muted hover:border-lime hover:text-lime'
                }`}
                title={current.locked_by_user ? '解除长期战略锁定' : '锁定当前长期战略，防止自动重写'}
              >
                {current.locked_by_user ? <Unlock className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                {current.locked_by_user ? '解锁' : '锁定'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setPlanExpanded((v) => !v)}
              className="inline-flex h-8 items-center gap-1 rounded-[9px] border border-line-strong bg-raised px-2.5 text-[11.5px] text-text hover:border-lime hover:text-lime"
            >
              {planExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {planExpanded ? '收起战略' : '展开战略'}
            </button>
          </div>
        </div>

        {error && <p className="mt-2 text-[11.5px] text-amber">{error}</p>}

        {planExpanded && (
          <div className="mt-3.5 space-y-3.5 border-t border-line pt-3.5">
            {!progress?.crisis && progress?.resumable_after_crisis && progress.resumable_after_crisis.length > 0 && (
              <div className="flex items-center gap-2 rounded-[10px] border border-lime/40 bg-[rgba(198,255,61,0.08)] px-3 py-2 text-[11.5px] text-lime">
                <PlayCircle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  危机已解除，待恢复原计划：{progress.resumable_after_crisis.map((r) => r.title).join('、')}
                </span>
              </div>
            )}

            {doc && current && (
              <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-12">
                {/* Milestones */}
                <div className="space-y-2 rounded-[12px] border border-line bg-ink/50 p-3.5 xl:col-span-5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text">
                      <Flag className="h-3.5 w-3.5 text-lime" />
                      阶段里程碑（15–50T）
                    </span>
                    <span className="font-mono text-[10.5px] text-faint">制定于 T{current.turn_number}</span>
                  </div>
                  {doc.milestones.length === 0 ? (
                    <p className="text-[11.5px] text-faint">暂无里程碑</p>
                  ) : (
                    <div className="space-y-2">
                      {doc.milestones.map((m) => {
                        const mp = progress?.milestones?.find((p) => p.id === m.id)
                        const badge = milestoneBadge(m.status, mp?.temporarily_deferred_by_crisis)
                        return (
                          <div key={m.id} className="rounded-[9px] border border-line bg-raised/60 p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[12px] font-medium text-text">{m.title}</span>
                                <span className={`rounded-full border px-1.5 py-0.5 text-[9.5px] ${badge.cls}`}>
                                  {badge.label}
                                </span>
                              </div>
                              <span className="font-mono text-[10.5px] text-lime">
                                {mp?.current_value != null && mp?.target_value != null
                                  ? `${mp.current_value}/${mp.target_value} · T${m.due_turn}`
                                  : `目标 T${m.due_turn}`}
                              </span>
                            </div>
                            {m.pause_reason && (
                              <p className="mt-1 text-[11px] text-amber">
                                暂停：{m.pause_reason}
                                {m.resume_condition ? `（恢复：${m.resume_condition}）` : ''}
                              </p>
                            )}
                            {m.abandon_reason && (
                              <p className="mt-1 text-[11px] text-faint">放弃：{m.abandon_reason}</p>
                            )}
                            {isLatestTurn &&
                              matchStatus === 'ongoing' &&
                              m.status !== 'completed' &&
                              m.status !== 'abandoned' && (
                                <div className="mt-1.5 flex items-center gap-1.5">
                                  {m.status === 'active' ? (
                                    <button
                                      type="button"
                                      disabled={busyAction !== null}
                                      onClick={() => void handleMilestoneOp(current, m.id, 'pause')}
                                      className="inline-flex items-center gap-1 rounded border border-line-strong bg-ink px-1.5 py-0.5 text-[10.5px] text-muted hover:border-amber hover:text-amber"
                                    >
                                      <PauseCircle className="h-2.5 w-2.5" />
                                      暂停
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busyAction !== null}
                                      onClick={() => void handleMilestoneOp(current, m.id, 'resume')}
                                      className="inline-flex items-center gap-1 rounded border border-line-strong bg-ink px-1.5 py-0.5 text-[10.5px] text-lime hover:border-lime"
                                    >
                                      <PlayCircle className="h-2.5 w-2.5" />
                                      恢复
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => void handleMilestoneOp(current, m.id, 'complete')}
                                    className="inline-flex items-center gap-1 rounded border border-line-strong bg-ink px-1.5 py-0.5 text-[10.5px] text-muted hover:border-lime hover:text-lime"
                                  >
                                    <CheckCircle2 className="h-2.5 w-2.5" />
                                    完成
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => void handleMilestoneOp(current, m.id, 'abandon')}
                                    className="inline-flex items-center gap-1 rounded border border-line-strong bg-ink px-1.5 py-0.5 text-[10.5px] text-muted hover:border-rose-400 hover:text-rose-300"
                                  >
                                    <XCircle className="h-2.5 w-2.5" />
                                    放弃
                                  </button>
                                </div>
                              )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Resource Reservations + Tech/Civic */}
                <div className="space-y-3 rounded-[12px] border border-line bg-ink/50 p-3.5 xl:col-span-4">
                  <div>
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text">
                      <Coins className="h-3.5 w-3.5 text-lime" />
                      战略资源预留
                    </span>
                    <div className="mt-2 space-y-1.5">
                      {doc.resource_reservations.length === 0 ? (
                        <p className="text-[11.5px] text-faint">无资源预留</p>
                      ) : (
                        doc.resource_reservations.map((r) => {
                          const rs = progress?.reservations?.find((item) => item.id === r.id)
                          return (
                            <div
                              key={r.id}
                              className="flex items-start justify-between gap-2 rounded-[8px] border border-line bg-raised/60 px-2.5 py-1.5 text-[11px]"
                            >
                              <div>
                                <div className="font-mono text-lime">
                                  {RESOURCE_LABEL[r.resource] || r.resource} {r.amount}（至 T{r.until_turn}）
                                  {rs?.free_balance != null ? ` · 自由 ${rs.free_balance}` : ''}
                                </div>
                                <div className="text-muted">{r.purpose}</div>
                              </div>
                              {isLatestTurn && matchStatus === 'ongoing' && (
                                <button
                                  type="button"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleReleaseReservation(current, r.id)}
                                  className="shrink-0 rounded border border-line-strong bg-ink px-1.5 py-0.5 text-[10px] text-muted hover:border-amber hover:text-amber"
                                >
                                  释放
                                </button>
                              )}
                            </div>
                          )
                        })
                      )}
                    </div>
                  </div>

                  <div className="border-t border-line pt-2.5">
                    <div className="text-[12px] font-semibold text-text">科文奔袭重点</div>
                    <div className="mt-1.5 space-y-1">
                      {doc.tech_focus.map((t, i) => (
                        <div key={`t-${i}`} className="text-[11px] text-muted">
                          <span className="font-mono text-lime">{t.code}</span> · {t.reason}
                        </div>
                      ))}
                      {doc.civic_focus.map((c, i) => (
                        <div key={`c-${i}`} className="text-[11px] text-muted">
                          <span className="font-mono text-sky-300">{c.code}</span> · {c.reason}
                        </div>
                      ))}
                      {doc.tech_focus.length === 0 && doc.civic_focus.length === 0 && (
                        <div className="text-[11px] text-faint">未指定</div>
                      )}
                    </div>
                  </div>
                </div>

                {/* City Roles + Diplomacy */}
                <div className="space-y-2.5 rounded-[12px] border border-line bg-ink/50 p-3.5 xl:col-span-3">
                  <div>
                    <div className="inline-flex items-center gap-1 text-[12px] font-semibold text-text">
                      <Building2 className="h-3.5 w-3.5 text-lime" />
                      各城长期职能
                    </div>
                    <div className="mt-1.5 space-y-1">
                      {doc.city_roles.length === 0 ? (
                        <div className="text-[11px] text-faint">尚无分工</div>
                      ) : (
                        doc.city_roles.map((r) => (
                          <div key={r.city_id} className="text-[11px] text-muted">
                            <span className="font-medium text-text">{r.city_name}</span>：{r.role}
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {doc.diplomacy_stance.length > 0 && (
                    <div className="border-t border-line pt-2">
                      <div className="inline-flex items-center gap-1 text-[12px] font-semibold text-text">
                        <Swords className="h-3.5 w-3.5 text-lime" />
                        外交立场
                      </div>
                      <div className="mt-1.5 space-y-1">
                        {doc.diplomacy_stance.map((d, i) => {
                          const sb = STANCE_LABEL[d.stance] || STANCE_LABEL.cautious
                          return (
                            <div key={`d-${i}`} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="font-medium text-text">{d.civ_name}</span>
                              <span className={`rounded-full border px-1.5 py-0.5 text-[9.5px] ${sb.cls}`}>
                                {sb.label}
                              </span>
                              {d.note && <span className="text-muted">{d.note}</span>}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {matchStatus === 'ongoing' && isLatestTurn && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <input
                  type="text"
                  value={userNote}
                  onChange={(e) => setUserNote(e.target.value)}
                  placeholder="可选：补充本局长期战略调整要求（如：接下来 20T 优先抢学院与补 3 城）..."
                  className="h-8 min-w-[220px] flex-1 rounded-[9px] border border-line-strong bg-ink px-2.5 text-[11.5px] text-text placeholder:text-faint focus:border-lime focus:outline-none"
                />
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void handleRefresh()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-lime px-3 text-[11.5px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
                >
                  <Sparkles className={`h-3 w-3 ${refreshing ? 'animate-pulse' : ''}`} />
                  {refreshing ? '推演中...' : current ? '重算长期战略' : '生成长期战略'}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 2. Separate Short-Term Action Commitments Card (10T Rollover & Verification) */}
      <section className="rounded-[16px] border border-line bg-panel px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Clock className="h-4 w-4 shrink-0 text-sky-300" />
            <span className="font-display text-[13.5px] font-semibold text-text">
              T{turnNumber} 短期承诺（10T 动作追踪）
            </span>
            <span className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2 py-0.5 font-mono text-[10.5px] text-sky-300">
              待履约 {activeCommitments.length}
            </span>
            {overdueCommitments.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber/40 bg-[rgba(255,181,71,0.1)] px-2 py-0.5 font-mono text-[10.5px] text-amber">
                <AlertTriangle className="h-3 w-3" />
                近期逾期 {overdueCommitments.length}
              </span>
            )}
            {commitments && commitments.recently_fulfilled_count > 0 && (
              <span className="rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2 py-0.5 font-mono text-[10.5px] text-lime">
                近 5T 已兑现 {commitments.recently_fulfilled_count}
              </span>
            )}
          </div>

          {(activeCommitments.length > 0 || overdueCommitments.length > 0) && (
            <button
              type="button"
              onClick={() => setCommitmentsExpanded((v) => !v)}
              className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line-strong bg-raised px-2.5 text-[11px] text-muted hover:border-sky-400 hover:text-sky-300"
            >
              {commitmentsExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              {commitmentsExpanded ? '收起承诺' : '展开承诺'}
            </button>
          )}
        </div>

        {/* Inline compact preview of active commitments even when collapsed */}
        {!commitmentsExpanded && activeCommitments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {activeCommitments.slice(0, 4).map((c) => (
              <span
                key={c.id}
                className={`inline-flex items-center gap-1.5 rounded-[8px] border px-2 py-0.5 font-mono text-[11px] ${
                  c.stale_reason || c.status === 'paused'
                    ? 'border-amber/40 bg-[rgba(255,181,71,0.08)] text-amber'
                    : 'border-sky-400/30 bg-sky-400/5 text-sky-200'
                }`}
                title={`${JSON.stringify(c.parameters)}${c.stale_reason ? ` · ${c.stale_reason}` : ''}`}
              >
                <span>{c.action_code}</span>
                <span className="text-[10px] opacity-80">
                  T{c.created_turn}→T{c.due_turn}（剩{c.turns_remaining}T）
                </span>
              </span>
            ))}
          </div>
        )}

        {activeCommitments.length === 0 && overdueCommitments.length === 0 && (
          <p className="mt-1 text-[11.5px] text-faint">
            当前回合无未到期的十回合动作承诺（由每回合决策自动生成并在后续 10 回合内回流核验）。
          </p>
        )}

        {commitmentsExpanded && (activeCommitments.length > 0 || overdueCommitments.length > 0) && (
          <div className="mt-2.5 grid grid-cols-1 gap-2 border-t border-line pt-2.5 md:grid-cols-2">
            {activeCommitments.map((c) => (
              <div
                key={c.id}
                className="rounded-[9px] border border-line bg-ink/55 px-3 py-2 text-[11.5px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono font-semibold text-sky-300">{c.action_code}</span>
                  <span className="font-mono text-[10.5px] text-lime">
                    T{c.created_turn}→T{c.due_turn}（剩 {c.turns_remaining}T）
                  </span>
                </div>
                <div className="mt-0.5 font-mono text-[10.5px] text-muted">
                  {JSON.stringify(c.parameters)}
                </div>
                {c.pause_reason && (
                  <div className="mt-1 text-[10.5px] text-amber">已暂停：{c.pause_reason}</div>
                )}
                {c.stale_reason && (
                  <div className="mt-1 text-[10.5px] text-amber">预检提示：{c.stale_reason}</div>
                )}
              </div>
            ))}
            {overdueCommitments.map((c) => (
              <div
                key={`overdue-${c.id}`}
                className="rounded-[9px] border border-amber/35 bg-[rgba(255,181,71,0.06)] px-3 py-2 text-[11.5px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono font-semibold text-amber">{c.action_code}</span>
                  <span className="font-mono text-[10.5px] text-amber">
                    T{c.created_turn}→T{c.due_turn}（已逾期 {c.turns_overdue}T）
                  </span>
                </div>
                <div className="mt-0.5 font-mono text-[10.5px] text-muted">
                  {JSON.stringify(c.parameters)}
                </div>
                {c.stale_reason && (
                  <div className="mt-1 text-[10.5px] text-amber">{c.stale_reason}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
