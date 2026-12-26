import type { WorldState } from '../domain/world.js'
import { rankValue, type Model, type Vector } from './model.js'
import type { Choice, Memory } from './policy.js'

const axes = ['defence', 'expansion', 'industry', 'science', 'growth', 'culture', 'gold'] as const
type Axis = (typeof axes)[number]
type NextAxis = `next_${Axis}`
export interface Program {
  first: Axis
  second: Axis
  start: number
  switchAt: number
  until: number
}
export interface StrategyTrace {
  choices: Choice[]
  selected: Choice
}
export interface StrategyOption {
  choice: Choice
  order: Choice
  program?: Program
}

export function phaseAt(m: Memory, turn: number) {
  const p = m.program
  if (!p || m.alarm || m.goal === 'victory' || turn < p.start || turn >= p.until) return
  return turn < p.switchAt ? p.first : p.second
}

// No strategy may create an order, influence combat, or change a hard priority.
export function planBonus(phase: Axis | undefined, code: string, x: Vector) {
  if (
    !phase ||
    ![
      'set_production',
      'research',
      'civic',
      'set_policy_slot',
      'assign_governor',
      'promote_governor',
      'appoint_governor',
      'build_improvement',
      'trade_route',
      'send_envoy',
    ].includes(code)
  )
    return 0
  return 2.75 * (x[phase] ?? 0)
}

function followUp(w: WorldState, m: Memory, first: Axis): Axis {
  const cities = Object.values(w.cities)
  if (first !== 'gold' && (w.economy?.gold_per_turn ?? 0) < 0) return 'gold'
  if (first !== 'defence' && m.intel?.war.length) return 'defence'
  if (first !== 'growth' && cities.some((c) => (c.food_surplus ?? 1) < 0)) return 'growth'
  if (first === 'expansion') return 'industry'
  if (cities.length < 3 && w.turn < 90) return 'expansion'
  const preferred = m.preferred === 'culture' ? 'culture' : 'science'
  return first === preferred ? 'industry' : preferred
}

function inputs(w: WorldState, m: Memory, first: Axis, second: Axis, order: Choice): Vector {
  const cities = Object.values(w.cities)
  const x: Vector = {
    [first]: 1,
    [`next_${second}` as NextAxis]: 1,
    turns: order.x.turns ?? 0,
    adjacency: order.x.adjacency ?? 0,
    strategy: +(first === m.preferred),
    earlyExpansion: first === 'expansion' ? Math.max(0, 1 - w.turn / 125) : 0,
    lateScience: first === 'science' ? Math.min(1, w.turn / 150) : 0,
    wartimeDefence: +(first === 'defence' && !!m.intel?.war.length),
    incomePressure: +(first === 'gold' && (w.economy?.gold_per_turn ?? 0) < 0),
    housingPressure: +(first === 'growth' && cities.some((c) => c.housing != null && c.housing <= c.population)),
    lowProduction: +(first === 'industry' && cities.some((c) => c.productionYield < 6)),
  }
  return x
}

/** Compile a two-stage plan into a currently executable first order. Keep only
 * alternatives with a different, observable first decision in the same task. */
export function strategies(w: WorldState, m: Memory, orders: Choice[], model: Model): StrategyOption[] {
  const top = orders[0]
  if (
    !top ||
    !w.active ||
    w.dialogue ||
    m.alarm ||
    m.goal === 'victory' ||
    (m.programReview ?? 0) > w.turn ||
    !Object.keys(w.cities).length ||
    !['set_production', 'research', 'civic'].includes(top.code) ||
    top.x.victory
  )
    return []
  const pool = orders.filter((v) => v.code === top.code && v.task === top.task && v.priority === top.priority)
  if (pool.length < 2) return []
  const plans: StrategyOption[] = []
  function include(order: Choice, program?: Program) {
    if (plans.some((p) => p.order.key === order.key)) return
    const args = { first: program?.first ?? 'default', second: program?.second ?? 'default', order: order.key }
    const x = program ? inputs(w, m, program.first, program.second, order) : { strategy: 0 }
    const prior = program ? -0.2 : 0
    plans.push({
      order,
      program,
      choice: {
        code: 'strategy',
        args,
        priority: top.priority,
        task: '阶段计划',
        x,
        key: JSON.stringify(['strategy', args]),
        prior,
        value: rankValue(model, prior, x, 'strategy'),
      },
    })
  }
  include(top)
  for (const first of axes) {
    const value = (a: Choice) => rankValue(model, a.prior + planBonus(first, a.code, a.x), a.x, a.code)
    const order = pool.slice().sort((a, b) => value(b) - value(a) || a.key.localeCompare(b.key))[0]
    if (order.key === top.key || !order.x[first] || order.x.victory) continue
    include(order, {
      first,
      second: followUp(w, m, first),
      start: w.turn,
      switchAt: w.turn + 8,
      until: w.turn + 16,
    })
  }
  return plans.length < 2
    ? []
    : plans.sort((a, b) => b.choice.value - a.choice.value || a.choice.key.localeCompare(b.choice.key))
}
