import { phaseAt, type StrategyTrace } from './strategy.js'
import { queryAll, queryOne } from '../db.js'
import type { WorldState } from '../domain/world.js'
import type { GameEnd, Focus } from './game.js'
import { rankValue, type Model } from './model.js'
import type { Choice, Memory } from './policy.js'

export interface Window {
  science: number
  production: number
  pop: number
  rate: number
  lostCity?: boolean
}
export interface DecisionContext {
  unit?: { type: string; x: number; y: number; task?: string }
  income?: number
  culture?: number
  intent?: string
  strategy?: StrategyTrace
  cities: number[]
  ownTurn?: boolean
  science: number | null
  population: number
  production: number
  ratesMissing?: boolean
  threat: boolean
  reserve: number
  stage?: string
  unknown: string[]
  blocker: string
  leadCity?: number
  target?: string
}
export function context(w: WorldState, m: Memory, selected: Choice): DecisionContext {
  const cities = Object.values(w.cities)
  const u = w.units[String(selected.args.unit_id)]
  return {
    unit: u ? { type: u.type, x: u.x, y: u.y, task: m.tasks[u.id]?.purpose } : undefined,
    income: w.economy?.gold_per_turn,
    culture: w.economy?.culture_per_turn,
    intent: phaseAt(m, w.turn),
    ownTurn: w.active && !w.dialogue,
    cities: cities.map((c) => c.id),
    science: w.economy?.science_per_turn ?? null,
    population: cities.reduce((s, c) => s + c.population, 0),
    production: cities.reduce((s, c) => s + c.productionYield, 0),
    ratesMissing: cities.some((c) => c.productionObserved === false),
    threat: m.alarm,
    reserve: m.plan?.reserve ?? 0,
    stage: m.plan?.stage,
    unknown: m.intel?.uncertain ?? [],
    blocker: w.blocker,
    leadCity: m.plan?.leadCity,
    target: m.plan?.agendas[String(selected.args.city_id)]?.queue[0],
  }
}
export interface Trace {
  turn: number
  selected: Choice
  choices: Choice[]
  context: DecisionContext
  receipt: { status: string; summary: string; queued?: boolean; delayed?: boolean } | null
}
interface Finding {
  turn: number
  kind:
    | 'execution'
    | 'uncertain'
    | 'defence'
    | 'expansion'
    | 'science'
    | 'capability'
    | 'interrupted'
    | 'movement'
    | 'gold'
    | 'culture'
    | 'industry'
  detail: string
  action?: string
  alternative?: string
}
export function analyze(
  rows: Trace[],
  end: Pick<GameEnd, 'result' | 'reason' | 'recovered'> & { final: { world: WorldState } },
) {
  const turns = new Map<number, DecisionContext>()
  const findings: Finding[] = []
  let confirmed = 0
  let queuedArrivals = 0,
    delayed = 0
  const paths = new Map<number, { turn: number; to: string }[]>()
  const loops = new Set<number>()
  const decisions = rows.filter((r) => r.context)
  for (const r of decisions) {
    if (r.context.ownTurn !== false && !turns.has(r.turn)) turns.set(r.turn, r.context)
    if (r.receipt?.status === 'confirmed') {
      confirmed++
      if (r.receipt.queued) queuedArrivals++
      if (r.receipt.delayed) delayed++
      const id = Number(r.selected.args.unit_id)
      if (r.selected.code === 'move_unit' && Number.isSafeInteger(id)) {
        const path = paths.get(id) ?? []
        path.push({ turn: r.turn, to: `${r.selected.args.x}:${r.selected.args.y}` })
        if (path.length > 4) path.shift()
        paths.set(id, path)
        if (
          !loops.has(id) &&
          path.length === 4 &&
          r.turn - path[0].turn <= 8 &&
          path[0].to !== path[1].to &&
          path[0].to === path[2].to &&
          path[1].to === path[3].to
        ) {
          loops.add(id)
          findings.push({
            turn: path[0].turn,
            action: 'move_unit',
            kind: 'movement',
            detail: `${r.context.unit?.type ?? '单位'} #${id} 在 ${path[0].to} 和 ${path[1].to} 间连续往返，检查路径与任务终点`,
          })
        }
      } else if (Number.isSafeInteger(id) && r.selected.code !== 'skip_unit') paths.delete(id)
      continue
    }
    const kind = ['blocked', 'failed', 'overridden_by_player'].includes(r.receipt?.status ?? '')
      ? 'execution'
      : 'uncertain'
    if (!findings.some((f) => f.kind === kind && f.action === r.selected.code))
      findings.push({ kind, turn: r.turn, detail: r.receipt?.summary ?? '动作没有回执', action: r.selected.code })
  }
  let window: Window | null = null
  const sample = Array.from({ length: 80 }, (_, i) => turns.get(i + 1))
  if (
    (end.result === 'won' || end.result === 'lost') &&
    !end.recovered &&
    sample.every((t) => t && !t.ratesMissing && Number.isFinite(t.science) && Number.isFinite(t.production))
  ) {
    window = {
      science: sample.reduce((s, t) => s + t!.science!, 0),
      production: sample.reduce((s, t) => s + t!.production, 0),
      pop: sample[79]!.population,
      rate: sample[79]!.science!,
    }
  }
  if (end.result === 'incomplete' || end.result === 'intervened' || end.result === 'unverified') {
    findings.unshift({
      turn: end.final.world.turn,
      kind: end.reason.includes('没有可核验操作') ? 'capability' : 'interrupted',
      detail: end.reason,
    })
  }
  // Identify testable alternatives, never infer a causal label from the result of one game.
  const snapshots = [...turns.entries()].map(([turn, c]) => ({ turn, ids: c.cities }))
  snapshots.push({ turn: end.final.world.turn, ids: Object.values(end.final.world.cities).map((c) => c.id) })
  const lost = snapshots.find((s, i) => i > 0 && snapshots[i - 1].ids.some((id) => !s.ids.includes(id)))
  if (window) window.lostCity = !!lost && lost.turn <= 80
  let focus: Focus = 'open'
  if (end.result === 'lost') {
    if (lost || end.final.world.terminal?.eliminated) focus = 'defence'
    else if (snapshots.at(-1)!.ids.length < 3 && end.final.world.turn >= 100) focus = 'expansion'
    else if ([...turns.values()].slice(-10).filter((t) => t.income != null && t.income < 0).length >= 6)
      focus = 'gold'
    else if (/TECHNOLOGY|SCIENCE/.test(end.reason)) focus = 'science'
    else if (/CULTURE/.test(end.reason)) focus = 'culture'
    else if (turns.size >= 40) {
      const recent = [...turns.values()].slice(-40)
      if (recent[0].production > 0 && recent[39].production <= recent[0].production) focus = 'industry'
    }
    if (focus !== 'open') {
      const axis = focus
      const last = lost?.turn ?? (axis === 'expansion' ? 100 : end.final.world.turn)
      const alternative = decisions.find(
        (r) =>
          r.turn <= last &&
          r.turn >= last - (axis === 'defence' ? 15 : 80) &&
          r.receipt?.status === 'confirmed' &&
          !r.selected.x[axis] &&
          (axis !== 'defence' || r.context.threat) &&
          r.choices.some((c) => c.code === r.selected.code && c.x[axis]),
      )
      if (alternative) {
        const other = alternative.choices.find((c) => c.code === alternative.selected.code && c.x[axis])!
        findings.unshift({
          turn: alternative.turn,
          kind: axis,
          action: alternative.selected.code,
          alternative: other.key,
          detail: `待验证 · T${alternative.turn} ${alternative.selected.task}选择 ${String(alternative.selected.args.item ?? alternative.selected.code)}，可对照 ${String(other.args.item ?? other.code)}，后续 T${last} ${lost ? '失城' : end.reason}`,
        })
      }
    }
  }
  return {
    focus,
    window,
    firstLoss: lost?.turn,
    confirmed,
    queuedArrivals,
    delayed,
    loops: loops.size,
    decisions: rows.length,
    findings: findings.slice(0, 10),
  }
}
export async function reviewGame(id: string, end: GameEnd) {
  const rows = await queryAll<Trace>(
    `SELECT turn,selected,choices,context,receipt FROM autonomy_decisions
     WHERE game_id=$1 ORDER BY created_at,id`,
    [id],
  )
  return analyze(rows, end)
}

// Replay development decisions only. Failure evidence cannot be removed by selecting a different map.
export function regress(rows: Trace[], parent: Model, model: Model) {
  const failures: string[] = []
  let changed = 0
  const bad = new Set(
    rows.filter((r) => r.receipt?.status === 'blocked').map((r) => [r.context.blocker, r.selected.key].join('|')),
  )
  for (const r of rows) {
    if (!r.choices.length) continue
    const rank = (m: Model, choices: Choice[]) =>
      choices
        .slice()
        .sort(
          (a, b) =>
            rankValue(m, b.prior, b.x, b.code) - rankValue(m, a.prior, a.x, a.code) || a.key.localeCompare(b.key),
        )[0]
    const choose = (model: Model) => {
      const macro = r.context.strategy?.choices
      if (macro?.length && model.heads?.strategy) {
        const selected = rank(model, macro)
        if (selected.args.first !== 'default') {
          const order = r.choices.find((c) => c.key === selected.args.order)
          if (order) return order
        }
      }
      return rank(model, r.choices)
    }
    const old = choose(parent),
      next = choose(model)
    if (old.key === next.key) continue
    changed++
    if (bad.has([r.context.blocker, next.key].join('|'))) failures.push(`T${r.turn} 重现已拒绝动作 ${next.code}`)
    if (r.context.threat && old.x.defence && next.x.expansion)
      failures.push(`T${r.turn} 敌军接近时放弃守军改造移民`)
    if (old.x.victory && !next.x.victory && !r.context.threat) failures.push(`T${r.turn} 中断胜利项目`)
    if (next.x.danger && !old.x.danger && !r.context.threat) failures.push(`T${r.turn} 无紧急原因进入威胁区`)
  }
  return { checked: rows.length, changed, passed: !failures.length, failures: failures.slice(0, 8) }
}
export async function regression(scope: string, parent: Model, model: Model) {
  const rows = await queryAll<Trace>(
    `SELECT d.turn,d.selected,d.choices,d.context,d.receipt FROM autonomy_decisions d
    JOIN autonomy_games g ON g.id=d.game_id JOIN autonomy_campaigns c ON c.id=g.campaign
    WHERE c.scope=$1 AND c.config->>'source'='new' AND g.role IN ('train','play')
    AND d.context IS NOT NULL AND (jsonb_array_length(d.choices)>1 OR d.receipt->>'status'='blocked')
    ORDER BY (d.receipt->>'status'='blocked') DESC NULLS LAST,d.created_at DESC LIMIT 1500`,
    [scope],
  )
  return regress(rows, parent, model)
}

export type ScreenPair = { stable: Window | null; candidate: Window | null }
const median = (values: number[]) => {
  const sorted = values.slice().sort((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}
export function scienceScreen(pairs: ScreenPair[]) {
  const valid = (w: Window | null) =>
    w && [w.production, w.science, w.pop, w.rate].every((v) => Number.isFinite(v) && v >= 0)
  if (
    pairs.length !== 11 ||
    pairs.some(
      (p) => !valid(p.stable) || !valid(p.candidate) || p.stable!.science <= 0 || p.stable!.production <= 0,
    )
  )
    return { passed: false, reason: 'T1–80 观测不完整、出现恢复或基线无效' }
  if (pairs.slice(3).some((p) => p.candidate!.lostCity && !p.stable!.lostCity))
    return { passed: false, reason: '科技专项出现新增失城' }
  const noise = median(
    pairs
      .slice(0, 3)
      .map(({ stable: a, candidate: b }) => (2 * Math.abs(a!.science - b!.science)) / (a!.science + b!.science)),
  )
  const threshold = Math.max(0.05, noise)
  const effects = pairs.slice(3).map(({ stable: a, candidate: b }) => ({
    science: b!.science / a!.science - 1,
    production: b!.production / a!.production - 1,
    pop: b!.pop - a!.pop,
    rate: b!.rate - a!.rate,
  }))
  const wins = effects.filter((p) => p.science > 0).length
  const science = median(effects.map((p) => p.science)),
    production = median(effects.map((p) => p.production))
  const pop = median(effects.map((p) => p.pop)),
    rate = median(effects.map((p) => p.rate))
  const passed =
    wins >= 7 &&
    science > threshold &&
    production >= -0.05 &&
    pop >= 0 &&
    rate >= 0 &&
    effects.every((p) => p.science >= -0.15)
  return {
    passed,
    reason: passed ? '科技专项通过' : '科技专项未达标',
    noise,
    threshold,
    wins,
    science,
    production,
    pop,
    rate,
    effects,
  }
}
export async function windowOf(id: string) {
  return (
    (
      await queryOne<{ window: Window | null }>(
        "SELECT diagnosis->'window' AS window FROM autonomy_games WHERE id=$1",
        [id],
      )
    )?.window ?? null
  )
}
