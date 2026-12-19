import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Cpu, TrendingUp } from 'lucide-react'
import { formatDurationMs, formatTokenCount } from '../../lib/chart'
import type { MatchTurn, TurnContextUsage } from '../../types'
import { TrendChart, type TrendDatum, type TrendSeries } from '../TrendChart'

type TrendTab = 'game' | 'agent'

interface TurnTrendsPanelProps {
  turns: MatchTurn[]
  onSelectTurn: (turnNumber: number) => void
}

function StatCell({
  label,
  value,
  valueNode,
  sub,
  accent,
  active,
  onMouseEnter,
  onMouseLeave,
}: {
  label: string
  value?: string
  valueNode?: ReactNode
  sub?: string
  accent?: string
  active?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const interactive = Boolean(onMouseEnter)
  return (
    <div
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={`group rounded-[12px] border px-3.5 py-2.5 transition-all duration-150 ${
        active
          ? 'border-line-strong bg-raised/90 shadow-[0_0_0_1px_rgba(255,255,255,0.05)]'
          : interactive
            ? 'cursor-default border-line/90 bg-ink/55 hover:border-line-strong hover:bg-raised/45'
            : 'border-line/90 bg-ink/55'
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-faint">
        <span className="truncate">{label}</span>
        {accent && (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full opacity-75 transition-transform group-hover:scale-125"
            style={{ backgroundColor: accent }}
          />
        )}
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {valueNode ? (
          valueNode
        ) : (
          <span
            className="truncate font-mono text-[15px] font-semibold num"
            style={{ color: accent || '#E6EDF3' }}
          >
            {value}
          </span>
        )}
        {sub && <span className="truncate font-mono text-[10.5px] text-muted num">{sub}</span>}
      </div>
    </div>
  )
}

function getUsage(turn: MatchTurn): Partial<TurnContextUsage> | undefined {
  return turn.context_usage_json as Partial<TurnContextUsage> | undefined
}

function getPeakTokens(turn: MatchTurn): number {
  const usage = getUsage(turn)
  if (!usage) return 0
  return usage.last_total_tokens || usage.total_tokens || 0
}

function getTotalTokens(turn: MatchTurn): number {
  return getUsage(turn)?.total_tokens ?? 0
}

function getTokenSpeed(turn: MatchTurn): { value: number; isOutput: boolean } {
  const usage = getUsage(turn)
  const sec = (turn.thinking_duration_ms ?? 0) / 1000
  if (sec <= 0) return { value: 0, isOutput: false }
  const completion = usage?.completion_tokens ?? 0
  if (completion > 0) {
    return { value: Number((completion / sec).toFixed(1)), isOutput: true }
  }
  const total = usage?.total_tokens ?? 0
  if (total > 0) {
    return { value: Number((total / sec).toFixed(1)), isOutput: false }
  }
  return { value: 0, isOutput: false }
}

function formatAvgCount(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return '0'
  return Number.isInteger(val) ? String(val) : val.toFixed(1)
}

export function TurnTrendsPanel({ turns, onSelectTurn }: TurnTrendsPanelProps) {
  const [activeTab, setActiveTab] = useState<TrendTab>('game')
  const [focusedKeys, setFocusedKeys] = useState<string[]>([])

  const ascTurns = useMemo(
    () => [...turns].sort((a, b) => a.turn_number - b.turn_number),
    [turns]
  )

  const maxIdx = Math.max(0, ascTurns.length - 1)
  const [range, setRange] = useState<[number, number]>([0, maxIdx])

  // Keep range pinned to end when new turns arrive while user is watching "up to latest"
  useEffect(() => {
    setRange((prev) => {
      const wasAtEnd = prev[1] >= maxIdx - 1
      const nextStart = Math.max(0, Math.min(prev[0], maxIdx))
      const nextEnd = wasAtEnd ? maxIdx : Math.max(nextStart, Math.min(prev[1], maxIdx))
      if (nextStart === prev[0] && nextEnd === prev[1]) return prev
      return [nextStart, nextEnd]
    })
  }, [maxIdx])

  const handleTabChange = (next: TrendTab) => {
    if (next === activeTab) return
    setFocusedKeys([])
    setActiveTab(next)
  }

  const [rangeStart, rangeEnd] = range
  const slicedTurns = useMemo(
    () => ascTurns.slice(rangeStart, rangeEnd + 1),
    [ascTurns, rangeStart, rangeEnd]
  )

  const latest = slicedTurns[slicedTurns.length - 1]
  const firstInSlice = slicedTurns[0]

  const hasFaithStock = useMemo(
    () => ascTurns.some((t) => (t.resources_json?.faith ?? 0) > 0),
    [ascTurns]
  )
  const hasFaithPerTurn = useMemo(
    () => ascTurns.some((t) => (t.resources_json?.faith_per_turn ?? 0) > 0),
    [ascTurns]
  )
  const hasEraScore = useMemo(
    () => ascTurns.some((t) => (t.resources_json?.era_score_value ?? 0) > 0),
    [ascTurns]
  )
  const hasContextTokens = useMemo(
    () => ascTurns.some((t) => getTotalTokens(t) > 0 || getPeakTokens(t) > 0),
    [ascTurns]
  )
  const hasTokenSpeed = useMemo(
    () => ascTurns.some((t) => getTokenSpeed(t).value > 0),
    [ascTurns]
  )
  const hasOutputSpeed = useMemo(
    () => ascTurns.some((t) => getTokenSpeed(t).isOutput && getTokenSpeed(t).value > 0),
    [ascTurns]
  )
  const hasAppliedLessons = useMemo(
    () => ascTurns.some((t) => (t.lesson_applied_count ?? 0) > 0),
    [ascTurns]
  )
  const hasKnowledge = useMemo(
    () => ascTurns.some((t) => (t.knowledge_loaded_count ?? 0) > 0),
    [ascTurns]
  )
  const hasTurnTotalDuration = useMemo(
    () => ascTurns.some((t) => (t.turn_total_duration_ms ?? 0) > 0),
    [ascTurns]
  )
  const hasPlanRevisions = useMemo(
    () => ascTurns.some((t) => (t.plan_revision_count ?? 0) > 0),
    [ascTurns]
  )

  const gameData: TrendDatum[] = useMemo(
    () =>
      ascTurns.map((t) => {
        const res = t.resources_json
        return {
          label: `T${t.turn_number}`,
          values: {
            gold: res?.gold ?? 0,
            gold_per_turn: res?.gold_per_turn ?? 0,
            faith: res?.faith ?? 0,
            science_per_turn: res?.science_per_turn ?? 0,
            culture_per_turn: res?.culture_per_turn ?? 0,
            faith_per_turn: res?.faith_per_turn ?? 0,
            cities: t.city_count ?? t.cities_json?.length ?? 0,
            units: t.unit_count ?? t.units_json?.length ?? 0,
            actions: t.unit_action_count ?? 0,
            era_score: res?.era_score_value ?? 0,
          },
          meta: {
            note: t.summary,
            tag: res?.current_tech || undefined,
          },
        }
      }),
    [ascTurns]
  )

  const agentData: TrendDatum[] = useMemo(
    () =>
      ascTurns.map((t) => {
        const speed = getTokenSpeed(t)
        const peakTokens = getPeakTokens(t)
        return {
          label: `T${t.turn_number}`,
          values: {
            turn_total_s: Number(((t.turn_total_duration_ms ?? 0) / 1000).toFixed(2)),
            thinking_s: Number(((t.thinking_duration_ms ?? 0) / 1000).toFixed(2)),
            plan_revisions: t.plan_revision_count ?? 0,
            token_speed: speed.value,
            peak_tokens_k: Number((peakTokens / 1000).toFixed(2)),
            strategy_loaded: t.strategy_loaded_count ?? 0,
            lesson_loaded: t.lesson_loaded_count ?? 0,
            lesson_applied: t.lesson_applied_count ?? 0,
            knowledge_loaded: t.knowledge_loaded_count ?? 0,
          },
          meta: {
            note: t.summary,
            tag: getUsage(t)?.model || undefined,
          },
        }
      }),
    [ascTurns]
  )

  const gameSeries: TrendSeries[] = useMemo(
    () => [
      { key: 'gold', label: '国库金币', color: '#C6FF3D', axis: 'left', kind: 'line' },
      {
        key: 'gold_per_turn',
        label: '回合金币',
        color: '#FFB547',
        axis: 'right',
        kind: 'line',
        unit: '/T',
      },
      {
        key: 'faith',
        label: '信仰库存',
        color: '#E2C275',
        axis: 'left',
        kind: 'line',
        defaultVisible: hasFaithStock,
      },
      {
        key: 'science_per_turn',
        label: '回合科研',
        color: '#60A5FA',
        axis: 'right',
        kind: 'line',
        unit: '/T',
      },
      {
        key: 'culture_per_turn',
        label: '回合文化',
        color: '#A78BFA',
        axis: 'right',
        kind: 'line',
        unit: '/T',
      },
      {
        key: 'faith_per_turn',
        label: '回合信仰',
        color: '#F59E0B',
        axis: 'right',
        kind: 'line',
        unit: '/T',
        defaultVisible: hasFaithPerTurn,
      },
      { key: 'cities', label: '城市数', color: '#F472B6', axis: 'right', kind: 'line' },
      { key: 'units', label: '单位数', color: '#34D399', axis: 'right', kind: 'line' },
      {
        key: 'actions',
        label: '单位动作',
        color: '#7C8EA6',
        axis: 'right',
        kind: 'bar',
      },
      ...(hasEraScore
        ? [
            {
              key: 'era_score',
              label: '时代分',
              color: '#94A3B8',
              axis: 'right' as const,
              kind: 'line' as const,
              defaultVisible: false,
            },
          ]
        : []),
    ],
    [hasFaithStock, hasFaithPerTurn, hasEraScore]
  )

  const agentSeries: TrendSeries[] = useMemo(
    () => [
      ...(hasTurnTotalDuration
        ? [
            {
              key: 'turn_total_s',
              label: '回合总耗时',
              color: '#FB923C',
              axis: 'left' as const,
              kind: 'line' as const,
              unit: 's',
            },
          ]
        : []),
      {
        key: 'thinking_s',
        label: '思考耗时',
        color: '#C6FF3D',
        axis: 'left',
        kind: 'line',
        unit: 's',
      },
      ...(hasPlanRevisions
        ? [
            {
              key: 'plan_revisions',
              label: '思考次数',
              color: '#22D3EE',
              axis: 'right' as const,
              kind: 'line' as const,
              unit: ' 次',
            },
          ]
        : []),
      ...(hasTokenSpeed
        ? [
            {
              key: 'token_speed',
              label: hasOutputSpeed ? 'Token 速度' : 'Token 吞吐',
              color: '#34D399',
              axis: 'left' as const,
              kind: 'line' as const,
              unit: ' tok/s',
              formatValue: (v: number) => (v > 0 ? `${v.toFixed(1)} tok/s` : '—'),
              formatDelta: (d: number) => `${d > 0 ? '+' : ''}${d.toFixed(1)}`,
            },
          ]
        : []),
      ...(hasContextTokens
        ? [
            {
              key: 'peak_tokens_k',
              label: '上下文峰值',
              color: '#60A5FA',
              axis: 'left' as const,
              kind: 'line' as const,
              formatValue: (v: number) => (v > 0 ? `${v.toFixed(1)}k` : '—'),
              formatDelta: (d: number) => `${d > 0 ? '+' : ''}${d.toFixed(1)}k`,
            },
          ]
        : []),
      {
        key: 'strategy_loaded',
        label: '策略加载',
        color: '#F59E0B',
        axis: 'right',
        kind: 'line',
        unit: ' 条',
      },
      {
        key: 'lesson_loaded',
        label: '经验加载',
        color: '#A78BFA',
        axis: 'right',
        kind: 'line',
        unit: ' 条',
      },
      ...(hasAppliedLessons
        ? [
            {
              key: 'lesson_applied',
              label: '经验引用',
              color: '#F472B6',
              axis: 'right' as const,
              kind: 'line' as const,
              unit: ' 条',
              defaultVisible: false,
            },
          ]
        : []),
      ...(hasKnowledge
        ? [
            {
              key: 'knowledge_loaded',
              label: '百科命中',
              color: '#7C8EA6',
              axis: 'right' as const,
              kind: 'bar' as const,
              unit: ' 条',
              defaultVisible: false,
            },
          ]
        : []),
    ],
    [hasTurnTotalDuration, hasPlanRevisions, hasTokenSpeed, hasOutputSpeed, hasContextTokens, hasAppliedLessons, hasKnowledge]
  )

  // Game summary KPIs
  const goldLatest = latest?.resources_json?.gold ?? 0
  const goldFirst = firstInSlice?.resources_json?.gold ?? goldLatest
  const goldRangeDelta = goldLatest - goldFirst
  let goldPeakTurn = slicedTurns[0]
  for (const t of slicedTurns) {
    if ((t.resources_json?.gold ?? 0) > (goldPeakTurn?.resources_json?.gold ?? 0)) {
      goldPeakTurn = t
    }
  }
  const gptLatest = latest?.resources_json?.gold_per_turn ?? 0
  const sciLatest = latest?.resources_json?.science_per_turn ?? 0
  const culLatest = latest?.resources_json?.culture_per_turn ?? 0
  const faithPerTurnLatest = latest?.resources_json?.faith_per_turn ?? 0
  const cityLatest = latest?.city_count ?? latest?.cities_json?.length ?? 0
  const unitLatest = latest?.unit_count ?? latest?.units_json?.length ?? 0
  const totalActions = slicedTurns.reduce((sum, t) => sum + (t.unit_action_count ?? 0), 0)

  // Agent summary KPIs (ignore unthought 0ms/0-token trailing turns for averages & latest valid)
  const thoughtTurns = slicedTurns.filter(
    (t) => (t.thinking_duration_ms ?? 0) > 0 || getTotalTokens(t) > 0
  )
  const effectiveAgentTurns = thoughtTurns.length > 0 ? thoughtTurns : slicedTurns
  const latestThoughtTurn = effectiveAgentTurns[effectiveAgentTurns.length - 1]

  const durations = effectiveAgentTurns
    .map((t) => t.thinking_duration_ms ?? 0)
    .filter((ms) => ms > 0)
  const avgMs = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0
  let maxDurationTurn = effectiveAgentTurns[0]
  for (const t of effectiveAgentTurns) {
    if ((t.thinking_duration_ms ?? 0) > (maxDurationTurn?.thinking_duration_ms ?? 0)) {
      maxDurationTurn = t
    }
  }
  const maxMs = maxDurationTurn?.thinking_duration_ms ?? 0

  const totalTurnDurations = effectiveAgentTurns
    .map((t) => t.turn_total_duration_ms ?? 0)
    .filter((ms) => ms > 0)
  const avgTurnTotalMs = totalTurnDurations.length
    ? totalTurnDurations.reduce((a, b) => a + b, 0) / totalTurnDurations.length
    : 0
  let maxTurnTotalTurn = effectiveAgentTurns[0]
  for (const t of effectiveAgentTurns) {
    if ((t.turn_total_duration_ms ?? 0) > (maxTurnTotalTurn?.turn_total_duration_ms ?? 0)) {
      maxTurnTotalTurn = t
    }
  }
  const maxTurnTotalMs = maxTurnTotalTurn?.turn_total_duration_ms ?? 0

  const planRevisionSamples = effectiveAgentTurns
    .map((t) => t.plan_revision_count ?? 0)
    .filter((n) => n > 0)
  const avgPlanRevisions = planRevisionSamples.length
    ? planRevisionSamples.reduce((a, b) => a + b, 0) / planRevisionSamples.length
    : 0
  let maxPlanRevisionTurn = effectiveAgentTurns[0]
  for (const t of effectiveAgentTurns) {
    if ((t.plan_revision_count ?? 0) > (maxPlanRevisionTurn?.plan_revision_count ?? 0)) {
      maxPlanRevisionTurn = t
    }
  }
  const maxPlanRevisions = maxPlanRevisionTurn?.plan_revision_count ?? 0

  const speedSamples = effectiveAgentTurns.map((t) => getTokenSpeed(t).value).filter((v) => v > 0)
  const avgSpeed = speedSamples.length
    ? speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length
    : 0
  const maxSpeed = speedSamples.length ? Math.max(...speedSamples) : 0

  const avgStrategyCount = effectiveAgentTurns.length
    ? effectiveAgentTurns.reduce((sum, t) => sum + (t.strategy_loaded_count ?? 0), 0) /
      effectiveAgentTurns.length
    : 0
  const avgLessonCount = effectiveAgentTurns.length
    ? effectiveAgentTurns.reduce((sum, t) => sum + (t.lesson_loaded_count ?? 0), 0) /
      effectiveAgentTurns.length
    : 0
  const avgKnowledgeCount = effectiveAgentTurns.length
    ? effectiveAgentTurns.reduce((sum, t) => sum + (t.knowledge_loaded_count ?? 0), 0) /
      effectiveAgentTurns.length
    : 0

  const latestStrategyCount = latestThoughtTurn?.strategy_loaded_count ?? 0
  const latestLessonCount = latestThoughtTurn?.lesson_loaded_count ?? 0

  const totalTokens = slicedTurns.reduce((sum, t) => sum + getTotalTokens(t), 0)
  const latestTokenTurn = [...slicedTurns].reverse().find((t) => getPeakTokens(t) > 0)
  const latestPeakTokens = latestTokenTurn ? getPeakTokens(latestTokenTurn) : 0

  const isAnyFocused = (keys: string[]) => keys.some((k) => focusedKeys.includes(k))

  return (
    <section className="relative overflow-hidden rounded-[16px] border border-line bg-panel bg-[linear-gradient(180deg,rgba(255,255,255,0.024)_0%,transparent_22%)] p-5 shadow-[0_8px_28px_rgba(0,0,0,0.22)]">
      {/* Unified Header + Tab Switcher */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-line/70 pb-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="font-display text-[15px] font-semibold text-text">
              {activeTab === 'game' ? '对局趋势总览' : 'Agent 性能趋势'}
            </h3>
            <span className="rounded-full border border-line bg-ink/70 px-2 py-0.5 font-mono text-[10px] text-faint num">
              {ascTurns[rangeStart] ? `T${ascTurns[rangeStart].turn_number}` : 'T1'} –{' '}
              {ascTurns[rangeEnd] ? `T${ascTurns[rangeEnd].turn_number}` : 'T1'}
            </span>
          </div>
          <p className="mt-0.5 text-[12px] text-muted">
            {activeTab === 'game'
              ? '悬停指标卡或图例高亮曲线，点击显隐、双击单看，拖动底部滑块缩放回合范围'
              : '与游戏内数据共享回合范围，跟踪回合总耗时、思考耗时、思考次数、Token 速度、上下文峰值与策略/经验加载数'}
          </p>
        </div>

        <div
          role="tablist"
          aria-label="趋势图视图切换"
          className="inline-flex items-center gap-1 rounded-[11px] border border-line bg-ink/80 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'game'}
            onClick={() => handleTabChange('game')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] px-3 text-[12px] font-medium transition-all duration-150 whitespace-nowrap ${
              activeTab === 'game'
                ? 'bg-lime text-ink shadow-[0_2px_10px_rgba(198,255,61,0.25)]'
                : 'text-muted hover:bg-raised/70 hover:text-text'
            }`}
          >
            <TrendingUp className="h-3.5 w-3.5" />
            游戏内数据
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'agent'}
            onClick={() => handleTabChange('agent')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] px-3 text-[12px] font-medium transition-all duration-150 whitespace-nowrap ${
              activeTab === 'agent'
                ? 'bg-lime text-ink shadow-[0_2px_10px_rgba(198,255,61,0.25)]'
                : 'text-muted hover:bg-raised/70 hover:text-text'
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            Agent 性能
          </button>
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'game' ? (
        <TrendChart
          key="game"
          borderless
          series={gameSeries}
          data={gameData}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          onRangeChange={(s, e) => setRange([s, e])}
          showRangeBrush
          leftAxisLabel="左轴 · 库存"
          rightAxisLabel="右轴 · 产出 / 规模"
          height={272}
          focusedKeys={focusedKeys}
          onFocusKeysChange={setFocusedKeys}
          statsStrip={
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <StatCell
                label="国库与经济"
                accent="#C6FF3D"
                active={isAnyFocused(['gold', 'gold_per_turn'])}
                onMouseEnter={() => setFocusedKeys(['gold', 'gold_per_turn'])}
                onMouseLeave={() => setFocusedKeys([])}
                valueNode={
                  <div className="flex items-baseline gap-2 font-mono num">
                    <span className="text-[15px] font-semibold text-[#C6FF3D]">{goldLatest}</span>
                    <span className="text-[12px] font-semibold text-[#FFB547]">
                      {gptLatest >= 0 ? `+${gptLatest}` : gptLatest}/T
                    </span>
                  </div>
                }
                sub={
                  slicedTurns.length > 1
                    ? `区间 ${goldRangeDelta >= 0 ? '+' : ''}${goldRangeDelta} · 峰值 ${goldPeakTurn?.resources_json?.gold ?? 0} (${goldPeakTurn ? `T${goldPeakTurn.turn_number}` : '—'})`
                    : undefined
                }
              />
              <StatCell
                label="科研与文化产出"
                accent="#60A5FA"
                active={isAnyFocused(['science_per_turn', 'culture_per_turn', 'faith_per_turn'])}
                onMouseEnter={() =>
                  setFocusedKeys(
                    faithPerTurnLatest > 0
                      ? ['science_per_turn', 'culture_per_turn', 'faith_per_turn']
                      : ['science_per_turn', 'culture_per_turn']
                  )
                }
                onMouseLeave={() => setFocusedKeys([])}
                valueNode={
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[13.5px] font-semibold num">
                    <span className="text-[#60A5FA]">科+{sciLatest}</span>
                    <span className="text-[#A78BFA]">文+{culLatest}</span>
                    {faithPerTurnLatest > 0 && (
                      <span className="text-[#F59E0B]">信+{faithPerTurnLatest}</span>
                    )}
                  </div>
                }
                sub="当前每回合产出"
              />
              <StatCell
                label="城市 / 单位"
                value={`${cityLatest} 城 · ${unitLatest} 队`}
                sub={`区间 ${totalActions} 动作`}
                accent="#34D399"
                active={isAnyFocused(['cities', 'units', 'actions'])}
                onMouseEnter={() => setFocusedKeys(['cities', 'units', 'actions'])}
                onMouseLeave={() => setFocusedKeys([])}
              />
              <StatCell
                label="当前研究"
                value={latest?.resources_json?.current_tech || '—'}
                sub={
                  latest?.resources_json?.current_civic
                    ? `政：${latest.resources_json.current_civic}`
                    : undefined
                }
              />
            </div>
          }
          onSelectIndex={(idx) => {
            const turn = ascTurns[idx]
            if (turn) onSelectTurn(turn.turn_number)
          }}
          renderTooltipFooter={(idx) => {
            const turn = ascTurns[idx]
            if (!turn) return null
            const res = turn.resources_json
            return (
              <div className="mt-2 border-t border-line/80 pt-1.5">
                {(res?.current_tech || res?.current_civic) && (
                  <div className="mb-1 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[10px] text-muted">
                    {res.current_tech && <span>研：{res.current_tech}</span>}
                    {res.current_civic && <span>政：{res.current_civic}</span>}
                  </div>
                )}
                {turn.summary && (
                  <p className="line-clamp-2 text-[10.5px] leading-relaxed text-faint">
                    {turn.summary}
                  </p>
                )}
                <div className="mt-1.5 font-mono text-[10px] text-lime/90">
                  点击进入 T{turn.turn_number} 详情 →
                </div>
              </div>
            )
          }}
        />
      ) : (
        <TrendChart
          key="agent"
          borderless
          series={agentSeries}
          data={agentData}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          onRangeChange={(s, e) => setRange([s, e])}
          showRangeBrush
          leftAxisLabel="左轴 · 耗时 s / 速度 tok/s / 上下文 k"
          rightAxisLabel="右轴 · 思考次数 / 策略 / 经验条数"
          height={272}
          focusedKeys={focusedKeys}
          onFocusKeysChange={setFocusedKeys}
          statsStrip={
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3 lg:grid-cols-6">
              <StatCell
                label="回合总耗时"
                value={avgTurnTotalMs > 0 ? formatDurationMs(avgTurnTotalMs) : '—'}
                sub={
                  maxTurnTotalMs > 0
                    ? `均值 · 峰值 ${formatDurationMs(maxTurnTotalMs)}${maxTurnTotalTurn ? ` (T${maxTurnTotalTurn.turn_number})` : ''}`
                    : '暂无耗时'
                }
                accent="#FB923C"
                active={isAnyFocused(['turn_total_s'])}
                onMouseEnter={hasTurnTotalDuration ? () => setFocusedKeys(['turn_total_s']) : undefined}
                onMouseLeave={hasTurnTotalDuration ? () => setFocusedKeys([]) : undefined}
              />
              <StatCell
                label="思考耗时"
                value={avgMs > 0 ? formatDurationMs(avgMs) : '—'}
                sub={
                  maxMs > 0
                    ? `均值 · 峰值 ${formatDurationMs(maxMs)}${maxDurationTurn ? ` (T${maxDurationTurn.turn_number})` : ''}`
                    : '暂无耗时'
                }
                accent="#C6FF3D"
                active={isAnyFocused(['thinking_s'])}
                onMouseEnter={() => setFocusedKeys(['thinking_s'])}
                onMouseLeave={() => setFocusedKeys([])}
              />
              <StatCell
                label="思考次数"
                value={avgPlanRevisions > 0 ? `${formatAvgCount(avgPlanRevisions)} 次` : '—'}
                sub={
                  maxPlanRevisions > 0
                    ? `均值 · 峰值 ${maxPlanRevisions} 次${maxPlanRevisionTurn ? ` (T${maxPlanRevisionTurn.turn_number})` : ''}`
                    : '暂无规划记录'
                }
                accent="#22D3EE"
                active={isAnyFocused(['plan_revisions'])}
                onMouseEnter={hasPlanRevisions ? () => setFocusedKeys(['plan_revisions']) : undefined}
                onMouseLeave={hasPlanRevisions ? () => setFocusedKeys([]) : undefined}
              />
              <StatCell
                label={hasOutputSpeed ? 'Token 生成速度' : 'Token 吞吐速度'}
                value={avgSpeed > 0 ? `${avgSpeed.toFixed(1)} tok/s` : '—'}
                sub={maxSpeed > 0 ? `峰值 ${maxSpeed.toFixed(1)} tok/s` : '暂无 Token 数据'}
                accent="#34D399"
                active={isAnyFocused(['token_speed'])}
                onMouseEnter={hasTokenSpeed ? () => setFocusedKeys(['token_speed']) : undefined}
                onMouseLeave={hasTokenSpeed ? () => setFocusedKeys([]) : undefined}
              />
              <StatCell
                label="策略 / 经验加载"
                accent="#A78BFA"
                active={isAnyFocused(['strategy_loaded', 'lesson_loaded', 'lesson_applied'])}
                onMouseEnter={() => setFocusedKeys(['strategy_loaded', 'lesson_loaded'])}
                onMouseLeave={() => setFocusedKeys([])}
                valueNode={
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[13.5px] font-semibold num">
                    <span className="text-[#F59E0B]">策略 {latestStrategyCount}</span>
                    <span className="text-[#A78BFA]">经验 {latestLessonCount}</span>
                  </div>
                }
                sub={`均值 策${formatAvgCount(avgStrategyCount)} · 经${formatAvgCount(avgLessonCount)}${avgKnowledgeCount > 0 ? ` · 百科${formatAvgCount(avgKnowledgeCount)}` : ''}`}
              />
              <StatCell
                label="上下文与消耗"
                value={
                  hasContextTokens && latestPeakTokens > 0
                    ? formatTokenCount(latestPeakTokens)
                    : '—'
                }
                sub={
                  hasContextTokens
                    ? `${latestTokenTurn && latest && latestTokenTurn.turn_number !== latest.turn_number ? `T${latestTokenTurn.turn_number} · ` : ''}区间 ${formatTokenCount(totalTokens)} (${effectiveAgentTurns.length} 回合)`
                    : `共 ${slicedTurns.length} 回合`
                }
                accent="#60A5FA"
                active={isAnyFocused(['peak_tokens_k'])}
                onMouseEnter={hasContextTokens ? () => setFocusedKeys(['peak_tokens_k']) : undefined}
                onMouseLeave={hasContextTokens ? () => setFocusedKeys([]) : undefined}
              />
            </div>
          }
          onSelectIndex={(idx) => {
            const turn = ascTurns[idx]
            if (turn) onSelectTurn(turn.turn_number)
          }}
          renderTooltipFooter={(idx) => {
            const turn = ascTurns[idx]
            if (!turn) return null
            const usage = getUsage(turn)
            const speed = getTokenSpeed(turn)
            const stratCount = turn.strategy_loaded_count ?? 0
            const candCount = turn.strategy_candidate_count ?? 0
            const lessonCount = turn.lesson_loaded_count ?? 0
            const appliedCount = turn.lesson_applied_count ?? 0
            const wikiCount = turn.knowledge_loaded_count ?? 0
            const revCount = turn.plan_revision_count ?? 0
            const hasDetails =
              Boolean(usage?.total_tokens) ||
              speed.value > 0 ||
              stratCount > 0 ||
              candCount > 0 ||
              lessonCount > 0 ||
              wikiCount > 0 ||
              revCount > 1

            return (
              <div className="mt-2 border-t border-line/80 pt-1.5">
                {hasDetails && (
                  <div className="mb-1.5 space-y-0.5 font-mono text-[10px] text-muted num">
                    {revCount > 1 && (
                      <div className="flex justify-between gap-2">
                        <span className="text-faint">本回合规划轮次</span>
                        <span>{revCount} 轮</span>
                      </div>
                    )}
                    {usage?.total_tokens ? (
                      <div className="flex justify-between gap-2">
                        <span className="text-faint">输入 / 输出</span>
                        <span>
                          {formatTokenCount(usage.prompt_tokens ?? 0)} /{' '}
                          {formatTokenCount(usage.completion_tokens ?? 0)}
                          {usage.reasoning_tokens
                            ? ` (思 ${formatTokenCount(usage.reasoning_tokens)})`
                            : ''}
                        </span>
                      </div>
                    ) : null}
                    {(stratCount > 0 || candCount > 0 || lessonCount > 0) && (
                      <div className="flex justify-between gap-2">
                        <span className="text-faint">加载明细</span>
                        <span>
                          策略 {stratCount}
                          {candCount > 0 ? `/${candCount}` : ''} · 经验 {lessonCount}
                          {appliedCount > 0 ? ` (引${appliedCount})` : ''}
                        </span>
                      </div>
                    )}
                    {wikiCount > 0 && (
                      <div className="flex justify-between gap-2">
                        <span className="text-faint">百科检索</span>
                        <span>{wikiCount} 条</span>
                      </div>
                    )}
                    {usage?.calls ? (
                      <div className="flex justify-between gap-2">
                        <span className="text-faint">模型调用</span>
                        <span>{usage.calls} 次</span>
                      </div>
                    ) : null}
                  </div>
                )}
                {turn.summary && (
                  <p className="line-clamp-2 text-[10.5px] leading-relaxed text-faint">
                    {turn.summary}
                  </p>
                )}
                <div className="mt-1.5 font-mono text-[10px] text-lime/90">
                  点击进入 T{turn.turn_number} 详情 →
                </div>
              </div>
            )
          }}
        />
      )}
    </section>
  )
}
