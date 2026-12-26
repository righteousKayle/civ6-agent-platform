/** The model sees only pre-decision features. Map identifiers are grouping keys, never inputs. */
export const features = [
  'expansion',
  'defence',
  'science',
  'industry',
  'growth',
  'culture',
  'gold',
  'victory',
  'threatDefence',
  'threatExpansion',
  'earlyExpansion',
  'lateScience',
  'adjacency',
  'turns',
  'progress',
  'strategy',
  'danger',
  'distance',
  'newTile',
  'combat',
  'health',
] as const
export type Feature = (typeof features)[number]
export type Vector = Partial<Record<Feature, number>>
export interface Model {
  version: string
  weights: Vector
  actions?: string[]
  maps: number
}
export const baseline: Model = { version: 'baseline-1', weights: {}, maps: 0 }
export interface Preference {
  map: string
  preferred: Vector
  other: Vector
  source: 'terminal' | 'horizon'
  action?: string
  priorDelta?: number
}
export function score(weights: Vector, x: Vector): number {
  return features.reduce((v, k) => v + (weights[k] ?? 0) * (x[k] ?? 0), 0)
}
export function rankValue(model: Model, prior: number, x: Vector, action: string) {
  if (model.actions && !model.actions.includes(action)) return prior
  const delta = score(model.weights, x)
  return Math.abs(delta) < 0.05 ? prior : prior + Math.max(-4, Math.min(4, delta))
}

/** Regularised pairwise logistic regression. One opening has at most one vote per gradient step. */
export function fit(parent: Model, samples: Preference[], version: string): Model | null {
  const counts = new Map<string, number>()
  const valid = samples.filter(
    (p) =>
      p.map &&
      Number.isFinite(p.priorDelta ?? 0) &&
      features.some((k) => (p.preferred[k] ?? 0) !== (p.other[k] ?? 0)) &&
      features.every((k) =>
        [p.preferred[k] ?? 0, p.other[k] ?? 0].every((v) => Number.isFinite(v) && Math.abs(v) <= 4),
      ),
  )
  for (const p of valid) counts.set(p.map, (counts.get(p.map) ?? 0) + 1)
  if (counts.size < 3) return null
  const weights: Vector = { ...parent.weights }
  const diff = valid.map((p) => ({
    prior: p.priorDelta ?? 0,
    weight: (p.source === 'terminal' ? 1 : 0.35) / counts.get(p.map)! / counts.size,
    x: Object.fromEntries(features.map((k) => [k, (p.preferred[k] ?? 0) - (p.other[k] ?? 0)])) as Vector,
  }))
  for (let epoch = 0; epoch < 200; epoch++) {
    const gradient: Vector = {}
    for (const { weight, x, prior } of diff) {
      const s = weight / (1 + Math.exp(prior + score(weights, x)))
      for (const k of features) gradient[k] = (gradient[k] ?? 0) + s * x[k]!
    }
    let change = 0
    for (const k of features) {
      const current = weights[k] ?? 0
      const step = 0.4 * (gradient[k]! - 0.1 * (current - (parent.weights[k] ?? 0)))
      weights[k] = Math.min(3, Math.max(-3, current + step))
      change = Math.max(change, Math.abs(step))
    }
    if (change < 1e-6) break
  }
  const actions = [...new Set([...(parent.actions ?? []), ...valid.flatMap((p) => (p.action ? [p.action] : []))])]
  return { weights, version, maps: counts.size, actions }
}

export type Result = 'won' | 'lost' | 'incomplete' | 'intervened' | 'unverified'
export interface Performance {
  result: Result | 'horizon'
  turn: number
  cities: number
  population: number
  production: number
  science: number
  culture: number
  military: number
}
export const completed = (p: Pick<Performance, 'result'>) => p.result === 'won' || p.result === 'lost'

/** Same choice point, same continuation. Never assign a label from a failed or one-sided rollout. */
export function preference(map: string, a: Performance, b: Performance, x: Vector, y: Vector): Preference | null {
  if (!map) return null
  if (completed(a) && completed(b) && a.result !== b.result) {
    return { map, preferred: a.result === 'won' ? x : y, other: a.result === 'won' ? y : x, source: 'terminal' }
  }
  if (a.result !== 'horizon' || b.result !== 'horizon' || a.turn !== b.turn) return null
  const relative = (v: number, w: number) => (v - w) / Math.max(1, Math.abs(v), Math.abs(w))
  const effect = (['cities', 'population', 'production', 'science', 'culture', 'military'] as const).map((k) =>
    relative(a[k], b[k]),
  )
  const mean = effect.reduce((s, v) => s + v, 0) / effect.length
  if (Math.abs(mean) < 0.05 || effect.some((v) => v * Math.sign(mean) < -0.1)) return null
  return { map, preferred: mean > 0 ? x : y, other: mean > 0 ? y : x, source: 'horizon' }
}

export interface GameResult {
  map: string
  version: string
  result: Result
  difficulty: string
  recovered: number
  reason: string
}
export function report(games: GameResult[]) {
  const finished = games.filter(completed).length
  const wins = games.filter((g) => g.result === 'won').length
  const causes: Record<string, number> = {}
  for (const g of games) if (g.result !== 'won') causes[g.reason] = (causes[g.reason] ?? 0) + 1
  return {
    total: games.length,
    finished,
    wins,
    completion: finished / Math.max(1, games.length),
    winRate: wins / Math.max(1, games.length),
    recoveries: games.reduce((s, g) => s + g.recovered, 0),
    causes: Object.entries(causes).sort((a, b) => b[1] - a[1]),
  }
}
export function deityGate(games: GameResult[]) {
  const batches = [0, 20, 40].map((i) => report(games.slice(i, i + 20)))
  const passed =
    games.length === 60 &&
    new Set(games.map((g) => g.version)).size === 1 &&
    new Set(games.map((g) => g.map)).size === 60 &&
    games.every((g) => g.map && g.difficulty === 'DIFFICULTY_DEITY') &&
    batches.every((b) => b.finished === 20 && b.wins >= 16)
  return { passed, batches }
}
export interface Comparison {
  stable: GameResult
  candidate: GameResult
}
export function evaluate(pairs: Comparison[], planned: number, attempt: number) {
  const better = pairs.filter((p) => p.stable.result !== 'won' && p.candidate.result === 'won').length
  const worse = pairs.filter((p) => p.stable.result === 'won' && p.candidate.result !== 'won').length
  const n = better + worse
  // Exact one-sided paired sign test, with a summable spending rule across proposals.
  let term = Math.pow(0.5, n)
  let p = 0
  for (let k = 0; k <= n; k++) {
    if (k >= better) p += term
    term *= (n - k) / (k + 1)
  }
  const alpha = 0.05 / (attempt * (attempt + 1))
  const delta = (better - worse) / Math.max(1, planned)
  const comparable =
    Number.isInteger(attempt) &&
    attempt > 0 &&
    planned >= 6 &&
    planned <= 100 &&
    pairs.length === planned &&
    new Set(pairs.map((v) => v.stable.map)).size === planned &&
    new Set(pairs.map((v) => v.stable.difficulty)).size === 1 &&
    new Set(pairs.map((v) => v.stable.version)).size === 1 &&
    new Set(pairs.map((v) => v.candidate.version)).size === 1 &&
    pairs.every(
      ({ stable: a, candidate: b }) =>
        a.map &&
        a.map === b.map &&
        a.difficulty === b.difficulty &&
        a.version !== b.version &&
        completed(a) &&
        completed(b),
    )
  const bothWon = pairs.filter((p) => p.stable.result === 'won' && p.candidate.result === 'won').length
  const neitherWon = pairs.length - better - worse - bothWon
  return {
    better,
    worse,
    bothWon,
    neitherWon,
    p,
    alpha,
    delta,
    comparable,
    passed: Boolean(comparable && delta >= 0.05 && p <= alpha),
  }
}
