import { useCallback, useEffect, useState } from 'react'
import {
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
  const [expanded, setExpanded] = useState(false)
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
      setError(err instanceof Error ? err.message : '加载本回合长期计划失败')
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
      setExpanded(true)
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
  const activeReservations = (progress?.reservations ?? []).filter((r) => !r.expired)
  const isHistoricalVersion =
    Boolean(current && data?.latest_version && current.version < data.latest_version)

  return (
    <section className="rounded-[16px] border border-line bg-panel px-4 py-3.5">
      {/* Compact Header Summary (always visible per turn) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Compass className="h-4 w-4 shrink-0 text-lime" />
            <span className="font-display text-[14px] font-semibold text-text">
              {doc ? `T${turnNumber} 生效长期计划 · v${current!.version} ${doc.phase_name}` : `T${turnNumber} 长期计划`}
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
            {commitments && commitments.active.length > 0 && (
              <span className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2 py-0.5 font-mono text-[10.5px] text-sky-300">
                待履约承诺 {commitments.active.length}
              </span>
            )}
            {activeReservations.length > 0 && (
              <span className="rounded-full border border-amber/35 bg-[rgba(255,181,71,0.1)] px-2 py-0.5 font-mono text-[10.5px] text-amber">
                预留 {activeReservations.map((r) => `${RESOURCE_LABEL[r.resource] || r.resource} ${r.amount}`).join(' · ')}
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
              {/* Inline active milestone pills when collapsed so key targets are visible at a glance */}
              {!expanded && progress?.milestones && progress.milestones.length > 0 && (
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
              截至 T{turnNumber} 尚未生成长期战略档案（坐城后首次思考将自动建档，或点击右侧手动生成）。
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
              {refreshing ? '生成中...' : '生成长期计划'}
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
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-[9px] border border-line-strong bg-raised px-2.5 text-[11.5px] text-text hover:border-lime hover:text-lime"
          >
            {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            {expanded ? '收起' : '展开详情'}
          </button>
        </div>
      </div>

      {error && <p className="mt-2 text-[11.5px] text-amber">{error}</p>}

      {/* Expanded Full Per-Turn Strategic Breakdown */}
      {expanded && (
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
                    阶段里程碑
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

              {/* Commitments + Resource Reservations */}
              <div className="space-y-3 rounded-[12px] border border-line bg-ink/50 p-3.5 xl:col-span-4">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text">
                      <Clock className="h-3.5 w-3.5 text-lime" />
                      本回合回流承诺（10T）
                    </span>
                    {commitments && (
                      <span className="font-mono text-[10.5px] text-faint">
                        近期已兑现 {commitments.recently_fulfilled_count}
                      </span>
                    )}
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {!commitments || commitments.active.length === 0 ? (
                      <p className="text-[11.5px] text-faint">暂无待履约承诺</p>
                    ) : (
                      commitments.active.map((c) => (
                        <div key={c.id} className="rounded-[8px] border border-line bg-raised/60 px-2.5 py-1.5 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-medium text-text">{c.action_code}</span>
                            <span className="font-mono text-[10px] text-lime">
                              T{c.created_turn}→T{c.due_turn}（剩{c.turns_remaining}T）
                            </span>
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-muted">
                            {JSON.stringify(c.parameters)}
                          </div>
                          {c.stale_reason && <div className="text-[10.5px] text-amber">{c.stale_reason}</div>}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="border-t border-line pt-2.5">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text">
                    <Coins className="h-3.5 w-3.5 text-lime" />
                    资源预留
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
              </div>

              {/* Tech/Civic + City Roles + Diplomacy */}
              <div className="space-y-2.5 rounded-[12px] border border-line bg-ink/50 p-3.5 xl:col-span-3">
                <div>
                  <div className="text-[11.5px] font-semibold text-text">科文奔袭重点</div>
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

                {doc.city_roles.length > 0 && (
                  <div className="border-t border-line pt-2">
                    <div className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-text">
                      <Building2 className="h-3 w-3 text-lime" />
                      各城定位
                    </div>
                    <div className="mt-1 space-y-1">
                      {doc.city_roles.map((r) => (
                        <div key={r.city_id} className="text-[11px] text-muted">
                          <span className="font-medium text-text">{r.city_name}</span>：{r.role}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {doc.diplomacy_stance.length > 0 && (
                  <div className="border-t border-line pt-2">
                    <div className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-text">
                      <Swords className="h-3 w-3 text-lime" />
                      外交立场
                    </div>
                    <div className="mt-1 space-y-1">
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

          {/* Quick Recompute Bar (only on latest turn of ongoing match) */}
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
  )
}
