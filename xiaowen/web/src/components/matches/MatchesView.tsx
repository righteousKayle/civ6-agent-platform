import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Swords,
  Trash2,
  Trophy,
  X,
} from 'lucide-react'
import { ACTION_MODE_LABEL, INTENSITY_LABEL, VICTORY_GOALS } from '../../content'
import type { MatchConfig, MatchSummary, OverviewResponse, StrategyItem } from '../../types'
import { KpiTile } from '../KpiTile'
import { Pagination } from '../Pagination'
import { MatchConfigTab } from './MatchConfigTab'

const LIVE_IMPORT_CONFIG: MatchConfig = {
  match_id: '',
  victory_goal: '',
  intent_style: '稳健开局 · 防守反击',
  style_tags: ['首发探索开图', '稳健坐城发育', '优先保边防'],
  hard_constraints: ['开拓者不得无护航进入迷雾', '不主动挑起早战'],
  load_all_strategies: true,
  disabled_strategy_ids: [],
  thinking_intensity: 'standard',
  thinking_scope: ['tactical', 'economy', 'diplomacy', 'grand_strategy'],
  action_mode: 'manual',
}

interface OpeningGroup {
  key: string
  groupLabel: string
  runs: MatchSummary[]
  primary: MatchSummary
  hasOngoing: boolean
  ongoingCount: number
  completedCount: number
  maxTurn: number
  totalRecordedTurns: number
}

function getOpeningGroupIdentity(match: MatchSummary): { key: string; label: string } {
  const exp = (match.experiment_group || '').trim()
  if (exp) {
    return { key: `exp:${exp}`, label: exp }
  }
  const saveId = (match.save_identity || '').trim()
  if (saveId) {
    return { key: `save:${saveId}`, label: `存档 · ${saveId.slice(0, 12)}` }
  }
  const spawn = (match.spawn_fingerprint || '').trim()
  if (spawn) {
    return {
      key: `spawn:${spawn}|${match.civilization}|${match.leader}|${match.ruleset}|${match.difficulty}|${match.game_speed}|${match.map_type}`,
      label: `${match.civilization} · ${match.leader} 同开局`,
    }
  }
  return { key: `solo:${match.id}`, label: '' }
}

function buildOpeningGroups(matches: MatchSummary[], mergeByOpening: boolean): OpeningGroup[] {
  if (!mergeByOpening) {
    return matches.map((m) => ({
      key: `flat:${m.id}`,
      groupLabel: (m.experiment_group || '').trim(),
      runs: [m],
      primary: m,
      hasOngoing: m.status === 'ongoing',
      ongoingCount: m.status === 'ongoing' ? 1 : 0,
      completedCount: m.status === 'completed' ? 1 : 0,
      maxTurn: m.current_turn,
      totalRecordedTurns: m.recorded_turns ?? 1,
    }))
  }

  const bucketMap = new Map<string, { label: string; runs: MatchSummary[] }>()
  for (const match of matches) {
    const { key, label } = getOpeningGroupIdentity(match)
    let bucket = bucketMap.get(key)
    if (!bucket) {
      bucket = { label, runs: [] }
      bucketMap.set(key, bucket)
    }
    bucket.runs.push(match)
  }

  const groups: OpeningGroup[] = []
  for (const [key, bucket] of bucketMap) {
    const runs = [...bucket.runs].sort((a, b) => {
      if (a.status !== b.status) return a.status === 'ongoing' ? -1 : 1
      const runDiff = (b.run_index ?? 1) - (a.run_index ?? 1)
      if (runDiff !== 0) return runDiff
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })
    const ongoingCount = runs.filter((r) => r.status === 'ongoing').length
    const completedCount = runs.length - ongoingCount
    const maxTurn = Math.max(...runs.map((r) => r.current_turn || 1))
    const totalRecordedTurns = runs.reduce((sum, r) => sum + (r.recorded_turns ?? 1), 0)
    groups.push({
      key,
      groupLabel: bucket.label,
      runs,
      primary: runs[0],
      hasOngoing: ongoingCount > 0,
      ongoingCount,
      completedCount,
      maxTurn,
      totalRecordedTurns,
    })
  }

  groups.sort((a, b) => {
    if (a.hasOngoing !== b.hasOngoing) return a.hasOngoing ? -1 : 1
    return String(b.primary.updated_at || '').localeCompare(String(a.primary.updated_at || ''))
  })

  return groups
}

interface MatchesViewProps {
  strategies: StrategyItem[]
  matches: MatchSummary[]
  overview: OverviewResponse | null
  animateCharts: boolean
  startingLive: boolean
  onSelectMatch: (matchId: string) => void
  onCreateMatch: (payload: Record<string, unknown>) => Promise<void>
  onStartLiveMatch: (config: MatchConfig) => Promise<void>
  onUpdateExperimentGroup: (matchId: string, group: string) => Promise<void>
  onDeleteMatch: (matchId: string, title?: string) => Promise<void>
}

export function MatchesView({
  matches,
  overview,
  animateCharts,
  startingLive,
  strategies,
  onSelectMatch,
  onCreateMatch,
  onStartLiveMatch,
  onDeleteMatch,
  onUpdateExperimentGroup,
}: MatchesViewProps) {
  const [liveConfigOpen, setLiveConfigOpen] = useState(false)
  const [liveError, setLiveError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [leader, setLeader] = useState('秦始皇')
  const [civilization, setCivilization] = useState('中国')
  const [difficulty, setDifficulty] = useState('神级')
  const [victoryGoal, setVictoryGoal] = useState('科技胜利')
  const [submitting, setSubmitting] = useState(false)

  const [mergeByOpening, setMergeByOpening] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const [completedQuery, setCompletedQuery] = useState('')
  const [completedPage, setCompletedPage] = useState(1)
  const [completedPageSize, setCompletedPageSize] = useState(10)

  const [groupMatchId, setGroupMatchId] = useState('')
  const [groupName, setGroupName] = useState('')
  const [savingGroup, setSavingGroup] = useState(false)
  const [groupError, setGroupError] = useState('')
  const groupMatch = matches.find((match) => match.id === groupMatchId)
  const experimentGroups = new Map<string, MatchSummary>()
  for (const match of matches) {
    const group = match.experiment_group
    const representative = group ? experimentGroups.get(group) : undefined
    if (group && (!representative || (match.run_index ?? 1) < (representative.run_index ?? 1))) {
      experimentGroups.set(group, match)
    }
  }

  const toggleExpanded = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function saveGroup(group: string) {
    if (!groupMatch || savingGroup) return
    setSavingGroup(true)
    setGroupError('')
    try {
      await onUpdateExperimentGroup(groupMatch.id, group)
      setGroupMatchId('')
    } catch (error) {
      setGroupError(error instanceof Error ? error.message : '实验组更新失败')
    } finally {
      setSavingGroup(false)
    }
  }

  function groupButton(match: MatchSummary) {
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          setGroupMatchId(match.id)
          setGroupName(match.experiment_group || '')
          setGroupError('')
        }}
        className="inline-flex items-center gap-1 rounded-lg border border-line bg-raised px-2 py-1 text-[11px] text-muted hover:text-lime"
        aria-label={`调整实验组 ${match.title}`}
      >
        <Layers className="h-3.5 w-3.5" />
        实验组
      </button>
    )
  }

  const ongoingRawCount = matches.filter((m) => m.status === 'ongoing').length
  const completedRawCount = matches.filter((m) => m.status === 'completed').length

  const allGroups = useMemo(
    () => buildOpeningGroups(matches, mergeByOpening),
    [matches, mergeByOpening]
  )
  const ongoingGroups = useMemo(() => allGroups.filter((g) => g.hasOngoing), [allGroups])
  const completedGroupsAll = useMemo(() => allGroups.filter((g) => !g.hasOngoing), [allGroups])

  const filteredCompletedGroups = useMemo(() => {
    const q = completedQuery.trim().toLowerCase()
    if (!q) return completedGroupsAll
    return completedGroupsAll.filter((g) => {
      if (g.groupLabel.toLowerCase().includes(q)) return true
      return g.runs.some((m) =>
        [m.title, m.civilization, m.leader, m.difficulty, m.result, m.intent_style, m.experiment_group]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q)
      )
    })
  }, [completedGroupsAll, completedQuery])

  useEffect(() => {
    setCompletedPage(1)
  }, [completedQuery, mergeByOpening, completedPageSize])

  const totalCompletedPages = Math.max(1, Math.ceil(filteredCompletedGroups.length / completedPageSize))
  const safeCompletedPage = Math.min(completedPage, totalCompletedPages)
  const pagedCompletedGroups = useMemo(() => {
    const start = (safeCompletedPage - 1) * completedPageSize
    return filteredCompletedGroups.slice(start, start + completedPageSize)
  }, [filteredCompletedGroups, safeCompletedPage, completedPageSize])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim() || submitting) return
    setSubmitting(true)
    try {
      await onCreateMatch({
        title: title.trim(),
        leader,
        civilization,
        difficulty,
        victory_goal: victoryGoal,
        status: 'ongoing',
        current_turn: 1,
      })
      setTitle('')
      setCreateOpen(false)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex flex-col gap-5 md:h-full md:min-h-0 md:overflow-hidden">
      {groupMatch && (
        <dialog
          ref={(dialog) => {
            if (dialog && !dialog.open) dialog.showModal()
          }}
          className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-line bg-panel p-5 text-text backdrop:bg-black/60"
          aria-label="调整实验组"
          onCancel={(event) => {
            event.preventDefault()
            if (!savingGroup) setGroupMatchId('')
          }}
        >
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (groupName.trim()) void saveGroup(groupName.trim())
            }}
          >
            <div>
              <h2 className="text-base font-semibold">调整实验组</h2>
              <p className="mt-1 text-sm text-muted">{groupMatch.title}</p>
              <p className="mt-1 text-xs text-muted">
                当前归属{' '}
                {groupMatch.experiment_group
                  ? `${groupMatch.experiment_group}（第 ${groupMatch.run_index || 1} 轮）`
                  : '独立对局'}
                {' · '}同组对局按开局时间自动排列轮次
              </p>
            </div>
            {experimentGroups.size > 0 && (
              <label className="block space-y-1 text-sm">
                <span>选择已有实验组</span>
                <select
                  className="w-full rounded-lg border border-line bg-ink px-3 py-2"
                  value={experimentGroups.has(groupName) ? groupName : ''}
                  disabled={savingGroup}
                  onChange={(event) => setGroupName(event.target.value)}
                >
                  <option value="">选择一组</option>
                  {Array.from(experimentGroups, ([group, match]) => (
                    <option key={group} value={group}>
                      {group} · {match.title}（{match.group_run_count ?? 1} 局）
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block space-y-1 text-sm">
              <span>实验组名称</span>
              <input
                autoFocus
                className="w-full rounded-lg border border-line bg-ink px-3 py-2"
                placeholder="输入新组名称"
                value={groupName}
                disabled={savingGroup}
                maxLength={120}
                onChange={(event) => setGroupName(event.target.value)}
              />
            </label>
            {groupError && <p role="alert" className="text-sm text-amber">{groupError}</p>}
            <div className="flex flex-wrap justify-end gap-2 text-sm">
              {groupMatch.experiment_group && (
                <button type="button" disabled={savingGroup} className="mr-auto text-amber" onClick={() => void saveGroup('')}>
                  移出实验组
                </button>
              )}
              <button type="button" disabled={savingGroup} className="rounded-lg border border-line px-3 py-2" onClick={() => setGroupMatchId('')}>
                取消
              </button>
              <button type="submit" disabled={savingGroup || !groupName.trim()} className="rounded-lg bg-lime px-3 py-2 font-medium text-ink disabled:opacity-50">
                {savingGroup ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </dialog>
      )}

      {/* Fixed Top Section: KPI Row + Section Header & Actions */}
      <div className="shrink-0 space-y-5">
      {/* KPI Row */}
      <div className="grid grid-cols-2 gap-3 md:gap-5 lg:grid-cols-4">
        <KpiTile
          label="正在进行对局"
          value={overview?.counts.ongoing_matches ?? ongoingRawCount}
          unit="局"
          caption="实时同步与回合追踪"
          delta="活跃"
          deltaTone="good"
          icon={Activity}
          sparkData={[1, 1, 2, 2, ongoingRawCount]}
          animate={animateCharts}
          delayMs={0}
        />
        <KpiTile
          label="已完成对局"
          value={overview?.counts.completed_matches ?? completedRawCount}
          unit="局"
          caption="归档复盘与胜利记录"
          delta="已归档"
          deltaTone="neutral"
          icon={Trophy}
          sparkData={[0, 1, 1, 2, completedRawCount]}
          animate={animateCharts}
          delayMs={60}
        />
        <KpiTile
          label="已记录回合"
          value={overview?.counts.total_turns ?? 8}
          unit="T"
          caption="含资源快照与思考链路"
          delta="+4 本次"
          deltaTone="good"
          icon={Clock}
          sparkData={[2, 4, 5, 6, overview?.counts.total_turns ?? 8]}
          animate={animateCharts}
          delayMs={120}
        />
        <KpiTile
          label="已启用策略"
          value={overview?.counts.enabled_strategies ?? 8}
          unit={`/ ${overview?.counts.total_strategies ?? 8}`}
          caption="默认全部加载进对局"
          delta="全局同步"
          deltaTone="good"
          icon={Layers}
          sparkData={[4, 5, 6, 7, overview?.counts.enabled_strategies ?? 8]}
          animate={animateCharts}
          delayMs={180}
        />
      </div>

      {/* Section Header + Merge Toggle + Start Live / New Match Buttons */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-[18px] font-semibold text-text">正在进行</h2>
            <span className="rounded-full border border-line bg-panel px-2.5 py-0.5 font-mono text-[11px] text-muted num">
              {mergeByOpening
                ? `已按相同开局合并 · ${allGroups.length} 个开局 / 共 ${matches.length} 局`
                : `平铺显示 · 共 ${matches.length} 局`}
            </span>
          </div>
          <p className="text-[13px] text-muted">
            相同存档 / 同开局多轮复测自动归为一组；点击进入最新对局或展开切换历史轮次
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="对局显示方式"
            className="inline-flex items-center rounded-[10px] border border-line bg-panel p-0.5 text-[12px]"
          >
            <button
              type="button"
              aria-pressed={mergeByOpening}
              onClick={() => setMergeByOpening(true)}
              className={`rounded-[8px] px-2.5 py-1.5 font-medium transition-colors ${
                mergeByOpening ? 'bg-raised text-lime' : 'text-muted hover:text-text'
              }`}
            >
              按开局合并
            </button>
            <button
              type="button"
              aria-pressed={!mergeByOpening}
              onClick={() => setMergeByOpening(false)}
              className={`rounded-[8px] px-2.5 py-1.5 font-medium transition-colors ${
                !mergeByOpening ? 'bg-raised text-lime' : 'text-muted hover:text-text'
              }`}
            >
              平铺全部
            </button>
          </div>
          <button
            type="button"
            disabled={startingLive}
            onClick={() => {
              setLiveError('')
              setLiveConfigOpen(true)
            }}
            className="inline-flex items-center gap-2 rounded-[10px] bg-lime px-4 py-2 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" strokeWidth={2} />
            {startingLive ? '接入实机中...' : '接入实机开始新对局'}
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-2 rounded-[10px] border border-line-strong bg-panel px-4 py-2 text-[13px] font-medium text-text hover:border-lime hover:text-lime"
          >
            <Plus className="h-4 w-4" strokeWidth={2} />
            手动新建记录
          </button>
        </div>
      </div>

      </div>

      {/* Scrollable Matches List Area */}
      <div className="space-y-6 md:flex-1 md:min-h-0 md:overflow-y-auto md:pr-1">
      {/* Ongoing Opening Groups Grid */}
      {ongoingGroups.length === 0 ? (
        <div className="rounded-[16px] border border-dashed border-line-strong bg-panel/60 px-6 py-10 text-center">
          <p className="text-[14px] font-medium text-text">暂无正在进行的对局</p>
          <p className="mt-1 text-[12px] text-muted">
            接入实机时，先确认对局配置，再同步 Windows 游戏端的当前回合。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {ongoingGroups.map((group) => {
            const m = group.primary
            const isMerged = group.runs.length > 1
            const isExpanded = expandedGroups.has(group.key)

            return (
              <div
                key={group.key}
                className="group flex flex-col justify-between rounded-[16px] border border-line bg-panel p-5 text-left transition-all duration-200 hover:border-lime/50"
                style={{
                  backgroundImage:
                    'radial-gradient(500px circle at 20% 0%, rgba(198,255,61,0.06), transparent 60%)',
                }}
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectMatch(m.id)}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault()
                      onSelectMatch(m.id)
                    }
                  }}
                  className="cursor-pointer"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-raised text-lime">
                        <Swords className="h-4 w-4" strokeWidth={1.75} />
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-[15px] font-semibold text-text group-hover:text-lime transition-colors">
                          {m.title}
                        </div>
                        <div className="text-[12px] text-muted">
                          {m.civilization} · {m.leader} · {m.difficulty} · {m.game_speed} · {m.map_type}
                        </div>
                        {Array.isArray(m.game_modes) && m.game_modes.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {m.game_modes.map((gm) => (
                              <span
                                key={gm.id}
                                className="rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2 py-0.5 text-[10px] font-medium text-lime"
                              >
                                {gm.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-[rgba(198,255,61,0.12)] px-2.5 py-0.5 font-mono text-[11px] text-lime">
                        <span className="h-1.5 w-1.5 rounded-full bg-lime" />
                        进行中 · T{m.current_turn}
                      </span>
                      {isMerged && (
                        <span
                          title={group.groupLabel || '相同开局'}
                          className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2.5 py-0.5 font-mono text-[10.5px] text-sky-300"
                        >
                          同开局 · 共 {group.runs.length} 轮
                        </span>
                      )}
                    </div>
                  </div>

                  {m.latest_turn_summary && (
                    <p className="mt-3 line-clamp-2 rounded-[10px] border border-line bg-ink/60 px-3 py-2 text-[12px] text-muted">
                      {m.latest_turn_summary}
                    </p>
                  )}
                </div>

                {/* Expanded same-opening runs list */}
                {isMerged && isExpanded && (
                  <div className="mt-3 max-h-[240px] space-y-1.5 overflow-y-auto rounded-[12px] border border-line bg-ink/70 p-2.5">
                    <div className="flex items-center justify-between px-1 pb-1 text-[11px] text-faint">
                      <span className="truncate">
                        开局分组：{group.groupLabel || '同开局'}（进行中 {group.ongoingCount} · 已完结 {group.completedCount}）
                      </span>
                      <span className="shrink-0 font-mono">点击切换轮次</span>
                    </div>
                    {group.runs.map((run) => (
                      <div
                        key={run.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => onSelectMatch(run.id)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault()
                            onSelectMatch(run.id)
                          }
                        }}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-line/80 bg-panel/80 px-3 py-2 text-[12px] transition-colors hover:border-lime/50 hover:bg-raised/60 cursor-pointer"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-sky-300 num">
                            第 {run.run_index || 1} 轮
                          </span>
                          <span className="truncate font-medium text-text">{run.title}</span>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] ${
                              run.status === 'ongoing'
                                ? 'bg-[rgba(198,255,61,0.12)] text-lime'
                                : 'bg-raised text-muted'
                            }`}
                          >
                            {run.status === 'ongoing' ? `进行中 · T${run.current_turn}` : run.result || `T${run.current_turn} 完结`}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono text-[11px] text-faint num">{run.recorded_turns ?? 1} 回合</span>
                          {groupButton(run)}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              void onDeleteMatch(run.id, run.title)
                            }}
                            className="inline-flex items-center gap-1 rounded-[7px] border border-line bg-raised px-1.5 py-1 text-[11px] text-muted hover:border-amber/60 hover:text-amber"
                            aria-label={`删除对局 ${run.title}`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-text">
                      目标：{m.victory_goal || '科技胜利'}
                    </span>
                    <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-muted">
                      思考：{INTENSITY_LABEL[m.thinking_intensity || 'standard']}
                    </span>
                    <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-lime">
                      {ACTION_MODE_LABEL[m.action_mode || 'manual']}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {isMerged ? (
                      <button
                        type="button"
                        onClick={() => toggleExpanded(group.key)}
                        className="inline-flex items-center gap-1 rounded-[8px] border border-sky-400/35 bg-sky-400/10 px-2.5 py-1 text-[11px] font-medium text-sky-300 hover:border-sky-300"
                      >
                        {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                        {isExpanded ? '收起轮次' : `展开全部 ${group.runs.length} 轮`}
                      </button>
                    ) : (
                      <>
                        {groupButton(m)}
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={(e) => {
                            e.stopPropagation()
                            void onDeleteMatch(m.id, m.title)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              e.stopPropagation()
                              void onDeleteMatch(m.id, m.title)
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-[8px] border border-line bg-raised px-2 py-1 text-[11px] text-muted hover:border-amber/60 hover:text-amber"
                          aria-label={`删除对局 ${m.title}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          删除
                        </span>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelectMatch(m.id)}
                      className="inline-flex items-center gap-1 text-[12px] font-medium text-lime hover:underline"
                    >
                      {isMerged ? `进入第 ${m.run_index || 1} 轮` : '进入详情'}
                      <ChevronRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Completed Opening Groups (Paginated) */}
      <div className="pt-2 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-[18px] font-semibold text-text">已完成对局</h2>
            <p className="text-[13px] text-muted">
              {mergeByOpening
                ? '同开局归档自动合并为一组，点击展开查看历史各轮记录'
                : '点击查看历史配置、资源轨迹与思考链归档'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {completedGroupsAll.length > 0 && (
              <div className="relative w-56">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <input
                  value={completedQuery}
                  onChange={(e) => setCompletedQuery(e.target.value)}
                  placeholder="筛选文明、领袖或对局名…"
                  className="w-full rounded-[9px] border border-line bg-panel py-1.5 pl-8 pr-2.5 text-[12px] text-text placeholder:text-faint"
                />
              </div>
            )}
            <span className="font-mono text-[12px] text-faint num">
              {mergeByOpening
                ? `${filteredCompletedGroups.length} 个开局`
                : `${filteredCompletedGroups.length} 条记录`}
            </span>
          </div>
        </div>

        {filteredCompletedGroups.length === 0 ? (
          <div className="rounded-[16px] border border-line bg-panel px-5 py-6 text-center text-[13px] text-faint">
            {completedGroupsAll.length === 0 ? '暂无已归档的完成对局。' : '当前筛选条件下没有匹配的已完成对局。'}
          </div>
        ) : (
          <div className="overflow-hidden rounded-[16px] border border-line bg-panel">
            {pagedCompletedGroups.map((group, idx) => {
              const m = group.primary
              const isMerged = group.runs.length > 1
              const isExpanded = expandedGroups.has(group.key)

              return (
                <div key={group.key} className={idx > 0 ? 'border-t border-line' : ''}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => (isMerged ? toggleExpanded(group.key) : onSelectMatch(m.id))}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        if (isMerged) toggleExpanded(group.key)
                        else onSelectMatch(m.id)
                      }
                    }}
                    className="group flex w-full flex-col gap-3 px-5 py-4 text-left transition-colors hover:bg-raised/60 md:flex-row md:items-center md:justify-between cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-raised text-muted group-hover:text-lime">
                        {isMerged ? (
                          isExpanded ? <ChevronDown className="h-4 w-4 text-sky-300" /> : <ChevronRight className="h-4 w-4 text-sky-300" />
                        ) : (
                          <Trophy className="h-4 w-4" strokeWidth={1.75} />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-text group-hover:text-lime transition-colors">
                            {m.title}
                          </span>
                          {isMerged && (
                            <span
                              title={group.groupLabel || '相同开局'}
                              className="rounded-full border border-sky-400/35 bg-sky-400/10 px-2 py-0.5 font-mono text-[11px] text-sky-300"
                            >
                              同开局 · 共 {group.runs.length} 轮
                            </span>
                          )}
                          <span className="rounded-full bg-raised px-2 py-0.5 font-mono text-[11px] text-muted">
                            {isMerged
                              ? `最高 T${group.maxTurn}`
                              : m.result || `T${m.current_turn} 完结`}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[12px] text-muted">
                          {m.civilization} · {m.leader} · {m.difficulty} · {m.intent_style}
                          {isMerged && group.groupLabel ? ` · ${group.groupLabel}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-3 text-[12px]">
                      <span className="rounded-full border border-line bg-ink px-2.5 py-0.5 font-mono text-muted num">
                        {isMerged
                          ? `累计 ${group.totalRecordedTurns} 回合`
                          : `${m.recorded_turns ?? 1} 个记录回合`}
                      </span>
                      {!isMerged && (
                        <>
                          {groupButton(m)}
                          <span
                            role="button"
                            tabIndex={0}
                            onClick={(e) => {
                              e.stopPropagation()
                              void onDeleteMatch(m.id, m.title)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                e.stopPropagation()
                                void onDeleteMatch(m.id, m.title)
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-[8px] border border-line bg-raised px-2 py-1 text-[11px] text-muted hover:border-amber/60 hover:text-amber"
                            aria-label={`删除对局 ${m.title}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            删除
                          </span>
                        </>
                      )}
                      <span className="inline-flex items-center gap-1 text-muted group-hover:text-lime">
                        {isMerged ? (isExpanded ? '收起各轮' : '展开各轮') : '查看详情'}
                        {isMerged ? (
                          isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />
                        ) : (
                          <ChevronRight className="h-4 w-4" />
                        )}
                      </span>
                    </div>
                  </div>

                  {isMerged && isExpanded && (
                    <div className="border-t border-line/70 bg-ink/55 px-5 py-3">
                      <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-1">
                        {group.runs.map((run) => (
                          <div
                            key={run.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectMatch(run.id)}
                            onKeyDown={(e) => {
                              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                e.preventDefault()
                                onSelectMatch(run.id)
                              }
                            }}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line bg-panel px-3.5 py-2.5 text-[12px] transition-colors hover:border-lime/50 hover:bg-raised/60 cursor-pointer"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="shrink-0 rounded bg-raised px-2 py-0.5 font-mono text-[11px] text-sky-300 num">
                                第 {run.run_index || 1} 轮
                              </span>
                              <span className="truncate font-medium text-text">{run.title}</span>
                              <span className="shrink-0 rounded-full bg-ink px-2 py-0.5 font-mono text-[10.5px] text-muted">
                                {run.result || `T${run.current_turn} 完结`}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-2.5">
                              <span className="font-mono text-[11px] text-faint num">
                                {run.recorded_turns ?? 1} 个记录回合
                              </span>
                              {groupButton(run)}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void onDeleteMatch(run.id, run.title)
                                }}
                                className="inline-flex items-center gap-1 rounded-[8px] border border-line bg-raised px-2 py-1 text-[11px] text-muted hover:border-amber/60 hover:text-amber"
                                aria-label={`删除对局 ${run.title}`}
                              >
                                <Trash2 className="h-3 w-3" />
                                删除
                              </button>
                              <span className="inline-flex items-center gap-0.5 text-lime">
                                详情
                                <ChevronRight className="h-3.5 w-3.5" />
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}

            <div className="border-t border-line bg-ink/40 px-5 py-3">
              <Pagination
                page={safeCompletedPage}
                pageSize={completedPageSize}
                totalItems={filteredCompletedGroups.length}
                onPageChange={setCompletedPage}
                onPageSizeChange={setCompletedPageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel={mergeByOpening ? '个开局' : '条'}
              />
            </div>
          </div>
        )}
      </div>
      </div>

      {liveConfigOpen && (
        <dialog
          ref={(dialog) => { if (dialog && !dialog.open) dialog.showModal() }}
          aria-labelledby="live-config-title"
          onCancel={(event) => {
            event.preventDefault()
            if (!startingLive) setLiveConfigOpen(false)
          }}
          className="m-auto flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-5xl flex-col overflow-hidden rounded-[16px] border border-line-strong bg-raised p-0 text-text backdrop:bg-black/60"
        >
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-line px-5 py-4">
            <div>
              <h3 id="live-config-title" className="font-display text-[17px] font-semibold">接入实机前确认对局配置</h3>
              <p className="mt-1 text-[13px] text-muted">确认后将同步当前回合，并按本局配置开始思考。</p>
            </div>
            <button
              type="button"
              aria-label="取消接入实机"
              disabled={startingLive}
              onClick={() => setLiveConfigOpen(false)}
              className="rounded-[8px] p-1 text-muted hover:text-text disabled:opacity-50"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-5">
            {liveError && <p role="alert" className="mb-4 text-[13px] text-amber">{liveError}</p>}
            <MatchConfigTab
              config={LIVE_IMPORT_CONFIG}
              strategies={strategies}
              confirmingImport
              onSave={async (config) => {
                setLiveError('')
                try {
                  await onStartLiveMatch(config)
                  setLiveConfigOpen(false)
                } catch (error) {
                  setLiveError(error instanceof Error ? error.message : '接入实机对局失败')
                }
              }}
            />
          </div>
        </dialog>
      )}

      {/* Create Match Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-black/60" onClick={() => setCreateOpen(false)} />
          <form
            onSubmit={handleSubmit}
            className="relative z-10 flex max-h-[90dvh] w-full max-w-[460px] flex-col overflow-hidden rounded-[16px] border border-line-strong bg-raised shadow-[0_12px_32px_rgba(0,0,0,0.5)]"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-line px-6 py-4">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-lime" />
                <h3 className="font-display text-[17px] font-semibold text-text">新建对局记录</h3>
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="text-muted hover:text-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3.5 overflow-y-auto px-6 py-4 text-[13px]">
              <div>
                <label className="mb-1 block text-muted">对局名称</label>
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：长安奇观科技局"
                  className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text placeholder:text-faint"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-muted">文明</label>
                  <input
                    value={civilization}
                    onChange={(e) => setCivilization(e.target.value)}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-muted">领袖</label>
                  <input
                    value={leader}
                    onChange={(e) => setLeader(e.target.value)}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-muted">难度</label>
                  <select
                    value={difficulty}
                    onChange={(e) => setDifficulty(e.target.value)}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  >
                    <option>神级</option>
                    <option>不朽</option>
                    <option>皇帝</option>
                    <option>国王</option>
                    <option>王子</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-muted">初始胜利目标</label>
                  <select
                    value={victoryGoal}
                    onChange={(e) => setVictoryGoal(e.target.value)}
                    className="w-full rounded-[10px] border border-line-strong bg-ink px-3 py-2 text-text"
                  >
                    {VICTORY_GOALS.map((g) => (
                      <option key={g}>{g}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="flex items-center gap-2 rounded-[10px] border border-line bg-panel px-3 py-2 text-[12px] text-muted">
                <ShieldAlert className="h-4 w-4 shrink-0 text-lime" />
                <span>创建后可按需选用已启用策略，并沿用全局模型预设。</span>
              </div>
            </div>

            <div className="flex shrink-0 justify-end gap-2.5 border-t border-line px-6 py-4">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-[10px] border border-line-strong bg-panel px-4 py-2 text-[13px] text-muted hover:text-text"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-[10px] bg-lime px-4 py-2 text-[13px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? '创建中...' : '创建并保存'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
