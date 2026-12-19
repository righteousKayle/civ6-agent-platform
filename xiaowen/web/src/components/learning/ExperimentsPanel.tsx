import { useState } from 'react'
import { FlaskConical, RefreshCw } from 'lucide-react'
import {
  buttonCls,
  formatDelta,
  originBadge,
  panelCls,
  rulesetLabel,
  scoreColor,
  statusBadge,
  type ExperimentRun,
  type ExperimentsLearningPayload,
} from './types'

type CompareMetric =
  | 'powerScore'
  | 'overallScore'
  | 'science'
  | 'culture'
  | 'population'
  | 'cities'
  | 'production'
  | 'eraScore'
  | 'goldenAgeGap'
  | 'goldPerTurn'

const metricOptions: Array<{ key: CompareMetric; label: string }> = [
  { key: 'overallScore', label: '决策综合分' },
  { key: 'powerScore', label: '国力综合分' },
  { key: 'science', label: '科研/回' },
  { key: 'culture', label: '文化/回' },
  { key: 'population', label: '总人口' },
  { key: 'cities', label: '城市数' },
  { key: 'production', label: '总产能' },
  { key: 'eraScore', label: '时代分' },
  { key: 'goldenAgeGap', label: '距黄金线' },
  { key: 'goldPerTurn', label: '净金币/回' },
]

const runStrokeColors = ['#94a3b8', '#38bdf8', '#f59e0b', '#a78bfa', '#c6ff3d']
function pickRunColor(idx: number, total: number) {
  if (total > 1 && idx === total - 1) return '#c6ff3d'
  return runStrokeColors[idx % (runStrokeColors.length - 1)]
}

function MultiRunChart({ runs, metric }: { runs: ExperimentRun[]; metric: CompareMetric }) {
  const allPoints = runs.flatMap((r) =>
    r.series
      .map((p) => ({ turn: p.turn, val: p[metric] }))
      .filter((x): x is { turn: number; val: number } => typeof x.val === 'number' && Number.isFinite(x.val)),
  )
  if (!allPoints.length) {
    return <p className="py-6 text-center text-xs text-muted">暂无足够的逐回合指标数据可绘制曲线</p>
  }
  const minTurn = Math.min(...allPoints.map((p) => p.turn))
  const maxTurn = Math.max(minTurn + 1, ...allPoints.map((p) => p.turn))
  const rawMax = Math.max(...allPoints.map((p) => p.val))
  const minVal = Math.min(0, Math.floor(Math.min(...allPoints.map((p) => p.val)) * 1.15))
  const maxVal = metric === 'overallScore' || metric === 'powerScore' ? 100 : Math.max(1, Math.ceil(rawMax * 1.15))

  const W = 720
  const H = 220
  const padL = 40
  const padR = 16
  const padT = 16
  const padB = 28
  const innerW = W - padL - padR
  const innerH = H - padT - padB
  const xOf = (t: number) => padL + ((t - minTurn) / (maxTurn - minTurn)) * innerW
  const yOf = (v: number) => padT + innerH - ((v - minVal) / (maxVal - minVal)) * innerH
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => Math.round((minVal + (maxVal - minVal) * r) * 100) / 100)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-4 text-xs">
        {runs.map((r, i) => {
          const color = pickRunColor(i, runs.length)
          return (
            <span key={r.matchId} className="inline-flex items-center gap-1.5 text-muted">
              <span
                className="inline-block h-2.5 w-5 rounded-sm"
                style={{ backgroundColor: color, opacity: i === 0 && runs.length > 1 ? 0.75 : 1 }}
              />
              <span className="text-text">第 {r.runIndex} 轮</span>
              <span>（至 T{r.currentTurn}）</span>
            </span>
          )
        })}
      </div>
      <div className="w-full overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-56 w-full min-w-[460px]">
          {yTicks.map((tick) => {
            const y = yOf(tick)
            return (
              <g key={tick}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="rgba(255,255,255,0.08)" strokeWidth="1" />
                <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="10" fill="rgba(255,255,255,0.45)">
                  {tick}
                </text>
              </g>
            )
          })}
          {[minTurn, Math.round((minTurn + maxTurn) / 2), maxTurn].map((t, idx) => (
            <text
              key={`${t}-${idx}`}
              x={xOf(t)}
              y={H - 8}
              textAnchor="middle"
              fontSize="10"
              fill="rgba(255,255,255,0.45)"
            >
              T{t}
            </text>
          ))}
          {runs.map((r, i) => {
            const pts = r.series
              .map((p) => ({ turn: p.turn, val: p[metric] }))
              .filter((x): x is { turn: number; val: number } => typeof x.val === 'number' && Number.isFinite(x.val))
            if (!pts.length) return null
            const color = pickRunColor(i, runs.length)
            const d = pts
              .map(
                (p, idx) =>
                  `${idx === 0 || (metric === 'powerScore' && p.turn !== pts[idx - 1].turn + 1) ? 'M' : 'L'}${xOf(p.turn).toFixed(1)},${yOf(p.val).toFixed(1)}`,
              )
              .join(' ')
            return (
              <g key={r.matchId}>
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={i === runs.length - 1 ? 2.5 : 1.75}
                  strokeDasharray={i === 0 && runs.length > 1 ? '5 4' : undefined}
                />
                {pts.map((p) => (
                  <circle
                    key={p.turn}
                    cx={xOf(p.turn)}
                    cy={yOf(p.val)}
                    r={i === runs.length - 1 ? 3 : 2.2}
                    fill={color}
                  >
                    <title>{`第 ${r.runIndex} 轮 · T${p.turn} · ${p.val}`}</title>
                  </circle>
                ))}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

export function ExperimentsPanel({
  data,
  loading,
  error,
  selectedGroup,
  onSelectGroup,
  onRefresh,
  onOpenMatch,
  onOpenLesson,
}: {
  data: ExperimentsLearningPayload | null
  loading: boolean
  error: string
  selectedGroup: string
  onSelectGroup: (group: string) => void
  onRefresh: () => Promise<void>
  onOpenMatch: (matchId: string) => void
  onOpenLesson: (lessonId: string) => void
}) {
  const [compareMetric, setCompareMetric] = useState<CompareMetric>('overallScore')
  const [milestoneKey, setMilestoneKey] = useState<'T10' | 'T20' | 'T30' | 'T50' | 'latest'>('latest')

  const exp = data?.experiment
  const profile = exp?.powerProfile
  const relatedLessons = exp?.relatedLessons ?? []
  const producedLessons = relatedLessons.filter((l) => l.producedInRuns.length > 0)
  const appliedOnlyLessons = relatedLessons.filter((l) => l.producedInRuns.length === 0 && l.appliedInGroup > 0)

  return (
    <div className="space-y-4">
      {/* Experiment Group Header */}
      <div className={panelCls + ' flex flex-wrap items-center justify-between gap-3'}>
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <FlaskConical className="h-4 w-4 shrink-0 text-sky-300" />
            <h2 className="text-sm font-semibold text-text">多轮实验对照（按实验组横向比较）</h2>
          </div>
          <p className="text-xs text-muted">
            实验组仅用于把同一存档或同配置的多轮对局归组对比；各轮次均共用同一套「全局经验库」，不设实验私有经验。可在「对局记录」中调整对局归组。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {exp && exp.groups.length > 0 && (
            <select
              aria-label="选择实验组"
              className="max-w-xs rounded-lg border border-line-strong bg-ink px-2.5 py-2 text-xs text-text"
              value={selectedGroup || exp.group}
              onChange={(e) => onSelectGroup(e.target.value)}
            >
              {exp.groups.map((g) => (
                <option key={g.group} value={g.group}>
                  {g.group}（共 {g.runCount} 轮）
                </option>
              ))}
            </select>
          )}
          <button type="button" className={buttonCls} onClick={() => void onRefresh()}>
            <RefreshCw className="mr-1.5 inline h-3 w-3" />
            刷新
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-amber">{error}</p>}
      {loading && !data && <p className="text-sm text-muted">读取实验组对照数据中…</p>}

      {exp && exp.groups.length === 0 && (
        <div className={panelCls + ' text-xs text-muted'}>
          暂无已归组的实验记录。重读同一存档接入实机，或在「对局记录」页面点击对局上的「实验组」即可归组对比。
        </div>
      )}

      {exp && exp.group && (
        <>
          {exp.deltaLatestVsBaseline ? (
            <div className={panelCls + ' space-y-3'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">
                  进化对比：第 {exp.deltaLatestVsBaseline.baselineRun} 轮（基线）→ 第{' '}
                  {exp.deltaLatestVsBaseline.latestRun} 轮（最新）
                </h3>
                <span className="rounded bg-ink px-2 py-0.5 font-mono text-xs text-muted">
                  共同回合 T{exp.deltaLatestVsBaseline.commonTurn}
                </span>
              </div>
              <p className="text-xs text-muted">
                决策均分差取自双方回合号和结算进度相同的 {exp.deltaLatestVsBaseline.comparedTurns} 个回合。距黄金线越小越好，达标后记为 0。
              </p>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                {[
                  ['国力综合分 Δ', formatDelta(exp.deltaLatestVsBaseline.powerScoreDelta)],
                  ['决策均分 Δ', formatDelta(exp.deltaLatestVsBaseline.overallScoreDelta)],
                  ['严重事故 Δ', formatDelta(exp.deltaLatestVsBaseline.severeIncidentsDelta, true)],
                  ['动作受阻 Δ', formatDelta(exp.deltaLatestVsBaseline.blockedActionsDelta, true)],
                  ['城市数 Δ', formatDelta(exp.deltaLatestVsBaseline.citiesDelta)],
                  ['总人口 Δ', formatDelta(exp.deltaLatestVsBaseline.populationDelta)],
                  ['科研/回 Δ', formatDelta(exp.deltaLatestVsBaseline.scienceDelta)],
                  ['文化/回 Δ', formatDelta(exp.deltaLatestVsBaseline.cultureDelta)],
                  ['总产能 Δ', formatDelta(exp.deltaLatestVsBaseline.productionDelta)],
                  ['时代分 Δ', formatDelta(exp.deltaLatestVsBaseline.eraScoreDelta)],
                  ['距黄金线 Δ', formatDelta(exp.deltaLatestVsBaseline.goldenAgeGapDelta, true)],
                  ['净金币/回 Δ', formatDelta(exp.deltaLatestVsBaseline.goldPerTurnDelta)],
                ].map(([label, d]) => {
                  const deltaObj = d as { text: string; cls: string }
                  return (
                    <div key={String(label)} className="rounded-lg bg-ink p-3">
                      <div className="text-[11px] text-muted">{String(label)}</div>
                      <div className={`mt-1 font-mono text-xl font-semibold num ${deltaObj.cls}`}>
                        {deltaObj.text}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className={panelCls + ' text-xs text-muted'}>
              当前实验组「{exp.group}」仅有 {exp.runs.length} 轮对局。重读同一开局存档并接入新对局后，系统会自动编号为「第 2 轮」并生成多轮曲线与 Δ 对比。
            </div>
          )}

          {exp.runs.length > 0 && (
            <div className={panelCls + ' space-y-3'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">逐回合多轮曲线叠加</h3>
                <div className="flex flex-wrap gap-1">
                  {metricOptions.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setCompareMetric(opt.key)}
                      className={
                        'rounded-md border px-2.5 py-1 text-xs ' +
                        (compareMetric === opt.key
                          ? 'border-lime bg-lime/10 text-lime'
                          : 'border-line bg-ink text-muted hover:text-text')
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              {profile && (
                <details className="text-xs leading-6 text-muted">
                  <summary className="cursor-pointer hover:text-text">
                    国力综合分 · {profile.goal}权重 · 同回合基线为 50 分，越高越好
                  </summary>
                  <p>
                    科研 {profile.weights.science}% · 城市与人口 {profile.weights.growth}% · 产能{' '}
                    {profile.weights.production}% · 文化 {profile.weights.culture}% · 战斗单位数{' '}
                    {profile.weights.military}% · 经济 {profile.weights.economy}% · 时代进度{' '}
                    {profile.weights.era}%
                  </p>
                  <p>
                    经济看国库与净收入{profile.goal === '宗教胜利' && '，信仰产出占经济分的一半'}。时代进度看时代分与黄金线差距。同组目标不一致时使用均衡权重。
                  </p>
                  <p>
                    各项差值除以双方绝对值之和，双方均为零时算持平。加权平均后乘以 50，再加 50。仅计算双方都有的指标，可用维度权重不足 60% 或基线缺少该回合时显示 —。
                  </p>
                </details>
              )}
              <MultiRunChart runs={exp.runs} metric={compareMetric} />
            </div>
          )}

          {exp.runs.length > 0 && (
            <div className={panelCls + ' min-w-0 space-y-3'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">同组各轮横向对照表</h3>
                <span className="text-xs text-faint">点击轮次或对局名称可进入「单局回合复盘」</span>
              </div>
              <div role="group" aria-label="快照回合" className="flex flex-wrap items-center gap-1 text-xs">
                <span className="mr-1 text-muted">快照回合</span>
                {(['T10', 'T20', 'T30', 'T50', 'latest'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={milestoneKey === k}
                    onClick={() => setMilestoneKey(k)}
                    className={
                      'rounded-md border px-2.5 py-1 ' +
                      (milestoneKey === k
                        ? 'border-lime bg-lime/10 text-lime'
                        : 'border-line bg-ink text-muted hover:text-text')
                    }
                  >
                    {k === 'latest' ? '各轮最新' : k}
                  </button>
                ))}
              </div>
              <p aria-live="polite" className="text-xs text-muted">
                {milestoneKey === 'latest'
                  ? '各轮最新快照，取样回合可能不同。'
                  : `对照各轮 ${milestoneKey} 的快照，缺少该回合记录时显示快照状态。`}
              </p>
              <div className="max-h-[380px] overflow-auto rounded-lg border border-line">
                <table aria-label="各轮回合快照" className="w-full whitespace-nowrap text-right text-xs num">
                  <thead className="sticky top-0 z-10 bg-ink text-muted">
                    <tr>
                      <th scope="col" className="sticky left-0 z-20 bg-ink px-2.5 py-2 text-left">
                        轮次
                      </th>
                      {[
                        '快照回合',
                        '国力综合分',
                        '决策综合分',
                        '城市数',
                        '总人口',
                        '科研/回',
                        '文化/回',
                        '总产能',
                        '时代分',
                        '距黄金线',
                        '净金币/回',
                      ].map((label) => (
                        <th key={label} scope="col" className="px-2.5 py-2">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {exp.runs.map((r, idx, runs) => {
                      const snapshot = r.milestones[milestoneKey]
                      const cells = [
                        snapshot?.powerScore,
                        snapshot?.overallScore,
                        snapshot?.cities,
                        snapshot?.population,
                        snapshot?.science,
                        snapshot?.culture,
                        snapshot?.production,
                        snapshot?.eraScore,
                        snapshot?.goldenAgeGap === 0 ? '已达标' : snapshot?.goldenAgeGap,
                        snapshot?.goldPerTurn,
                      ]
                      const snapshotLabel = snapshot
                        ? `T${snapshot.turn}`
                        : milestoneKey !== 'latest' && r.currentTurn < Number(milestoneKey.slice(1))
                          ? `未到 ${milestoneKey}`
                          : '无记录'
                      return (
                        <tr key={r.matchId} className="border-t border-line">
                          <th scope="row" className="sticky left-0 bg-panel px-2.5 py-2.5 text-left">
                            <button
                              type="button"
                              title={r.title}
                              aria-label={`查看第 ${r.runIndex} 轮单局复盘：${r.title}`}
                              onClick={() => onOpenMatch(r.matchId)}
                              className="underline-offset-2 hover:underline"
                              style={{ color: pickRunColor(idx, runs.length) }}
                            >
                              第 {r.runIndex} 轮
                            </button>
                            {idx === 0 && <span className="ml-1.5 font-normal text-muted">基线</span>}
                          </th>
                          <td className={`px-2.5 py-2.5 font-medium ${snapshot ? 'text-lime' : 'text-muted'}`}>
                            {snapshotLabel}
                          </td>
                          {cells.map((value, index) => (
                            <td key={index} className={`px-2.5 py-2.5 font-mono ${value == null ? 'text-muted' : ''}`}>
                              {value ?? '—'}
                            </td>
                          ))}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              <details className="text-xs" open>
                <summary className="cursor-pointer py-1 text-muted hover:text-text">各轮汇总指标</summary>
                <div className="mt-2 max-h-[380px] overflow-auto rounded-lg border border-line">
                  <table aria-label="各轮汇总指标" className="w-full whitespace-nowrap text-left num">
                    <thead className="sticky top-0 z-10 bg-ink text-muted">
                      <tr>
                        {[
                          '轮次',
                          '对局',
                          '关联',
                          '对局进度',
                          '全均决策分',
                          '同回合均分 Δ',
                          '严重事故',
                          '动作受阻',
                          '命中全局经验',
                        ].map((label) => (
                          <th key={label} scope="col" className="px-2.5 py-2">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {exp.runs.map((r, idx) => {
                        const scoreDiff = formatDelta(r.scoreVsBaseline?.delta ?? null)
                        return (
                          <tr key={r.matchId} className="border-t border-line">
                            <th scope="row" className="px-2.5 py-2.5">
                              第 {r.runIndex} 轮
                            </th>
                            <td className="px-2.5 py-2.5">
                              <button
                                type="button"
                                onClick={() => onOpenMatch(r.matchId)}
                                className="text-left hover:text-lime hover:underline"
                              >
                                {r.title}
                              </button>
                            </td>
                            <td className="px-2.5 py-2.5 text-muted">
                              {idx === 0 ? '基线' : r.sameSpawnAsBaseline ? '同档复测' : '同组对局'}
                            </td>
                            <td className="px-2.5 py-2.5 font-mono">T{r.currentTurn}</td>
                            <td className={`px-2.5 py-2.5 font-mono font-semibold ${scoreColor(r.avgOverallScore)}`}>
                              {r.avgOverallScore ?? '—'}
                            </td>
                            <td className={`px-2.5 py-2.5 font-mono ${scoreDiff.cls}`}>
                              {scoreDiff.text}
                              {r.scoreVsBaseline && (
                                <span className="ml-1 text-muted">（{r.scoreVsBaseline.comparedTurns} 回合）</span>
                              )}
                            </td>
                            <td className={`px-2.5 py-2.5 font-mono ${r.severeIncidents > 0 ? 'text-amber' : 'text-lime'}`}>
                              {r.severeIncidents}
                            </td>
                            <td className="px-2.5 py-2.5 font-mono">{r.blockedActions}</td>
                            <td className="px-2.5 py-2.5 font-mono">{r.lessonsApplied}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          )}

          {/* Related Global Lessons: clearly showing the bridge between this experiment group and the global lesson library */}
          <div className={panelCls + ' space-y-3'}>
            <div>
              <h3 className="text-sm font-medium">本实验组与全局经验库关联</h3>
              <p className="mt-0.5 text-xs text-muted">
                展示本实验组提炼并写入「全局经验库」的经验，以及本组对局中命中的全局经验。点击任意条目可跳转到全局经验库查看或调整。
              </p>
            </div>
            {relatedLessons.length === 0 ? (
              <p className="text-xs text-muted">本实验组尚未沉淀新经验，也未命中记录。</p>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="space-y-2">
                  <div className="text-xs font-medium text-text">
                    本组提炼入全局库（{producedLessons.length}）
                  </div>
                  {producedLessons.length === 0 ? (
                    <p className="text-xs text-muted">本组尚未沉淀新全局经验。</p>
                  ) : (
                    <div className="max-h-[320px] space-y-1.5 overflow-y-auto pr-1">
                      {producedLessons.map((l) => {
                        const badge = statusBadge[l.status]
                        const origin = originBadge[l.origin]
                        return (
                          <button
                            key={l.id}
                            type="button"
                            onClick={() => onOpenLesson(l.id)}
                            className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-line bg-ink px-3 py-2 text-left text-xs hover:border-lime/50"
                          >
                            <span className={`rounded border px-1.5 py-0.5 text-[11px] ${badge.cls}`}>
                              {badge.short}
                            </span>
                            <span className={`rounded px-1.5 py-0.5 text-[11px] ${origin.cls}`}>
                              {origin.label}
                            </span>
                            <span className="font-medium text-text">{l.title}</span>
                            <span className="ml-auto font-mono text-[11px] text-muted">
                              源自第 {l.producedInRuns.join('/')} 轮 · 本组命中 {l.appliedInGroup}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-medium text-text">
                    本组命中的其他全局经验（{appliedOnlyLessons.length}）
                  </div>
                  {appliedOnlyLessons.length === 0 ? (
                    <p className="text-xs text-muted">暂无其他全局经验命中记录。</p>
                  ) : (
                    <div className="max-h-[320px] space-y-1.5 overflow-y-auto pr-1">
                      {appliedOnlyLessons.map((l) => {
                        const badge = statusBadge[l.status]
                        return (
                          <button
                            key={l.id}
                            type="button"
                            onClick={() => onOpenLesson(l.id)}
                            className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-line bg-ink px-3 py-2 text-left text-xs hover:border-lime/50"
                          >
                            <span className={`rounded border px-1.5 py-0.5 text-[11px] ${badge.cls}`}>
                              {badge.short}
                            </span>
                            <span className="rounded bg-panel px-1.5 py-0.5 text-[11px] text-muted">
                              {rulesetLabel(l.ruleset)}
                            </span>
                            <span className="font-medium text-text">{l.title}</span>
                            <span className="ml-auto font-mono text-[11px] text-muted">
                              本组命中 {l.appliedInGroup} 次
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
