import test from 'node:test'
import assert from 'node:assert/strict'
import opening from './fixtures/opening.json' with { type: 'json' }
import { buildWorldStateFromBridge, restoreInspect } from '../domain/world.js'
import { evaluateActionEvidence } from '../execution/executor.js'
import { review, turns, selectStrategies } from '../learning/review.js'
import { memory, risks, type Frame } from '../learning/policy.js'
import { reviewedPlan } from '../learning/planning.js'
import { chooseTurnStrategies } from '../agent/strategySelection.js'
import { normalizeTurnAdviceFromModelStream } from '../agent/turnAdvisor.js'
const rows: Frame[] = opening.map(({ turn, units, enemies, steps }) => {
  const game = {
    session: 'opening',
    turn,
    player: 0,
    ruleset: 'GS',
    units: Object.fromEntries(units.map((u) => [u.id, { ...u, moves: 2 }])),
    cities: [{ id: 1 }],
  }
  const result = buildWorldStateFromBridge(
    { game, host: 'local', connection: 'connected' },
    {
      ...game,
      cities: { 1: { x: 8, y: 31, production_hash: 2 } },
      active: true,
      finished: false,
      can_end: true,
      blocker: '',
      research: null,
      civic: null,
      visible_hostiles: enemies,
    },
  )
  assert.ok(result.ok)
  return {
    id: 't' + turn,
    world: result.world,
    summary: '',
    model: '',
    instruction: '',
    version: '',
    duration: null,
    applied: [],
    failures: [],
    steps,
    submitted: steps,
  }
})
const frame = (turn: number) => rows[turn - 14]
test('T14–26 historical decisions flag both low HP and both builder losses; T19 stays clear', () => {
  const r = review(rows)
  assert.deepEqual(
    r.flatMap((x) => x.findings.filter((f) => f.outcome === 'missing').map((f) => [x.turn, f.rule])),
    [
      [17, 'fragile'],
      [18, 'exposed'],
      [22, 'fragile'],
      [25, 'exposed'],
    ],
  )
  assert.equal(r.find((x) => x.turn === 19)?.findings.length, 0)
  assert.deepEqual(
    r.filter((x) => x.findings.some((f) => f.rule === 'abandon')).map((x) => x.turn),
    [20],
  )
  assert.equal(r.find((x) => x.findings.some((f) => f.rule === 'idle'))?.turn, 16)
  assert.equal(r[0].windows[1].after?.turn, 17)
  assert.equal(r[0].windows[3].after, null)
  assert.deepEqual(
    review(rows.map((x) => ({ ...x, submitted: [] }))).flatMap((r) => r.findings),
    [],
  )
})
test('memory expires, ignores future and isolates player, session, revision and turn gaps', () => {
  const w = frame(20).world
  assert.equal(memory(w, rows, '').recent.at(-1)?.turn, 19)
  assert.equal(memory({ ...w, session: 'fork' }, rows, '').recent.length, 0)
  assert.equal(memory({ ...w, player: 2 }, rows, '').changes.length, 0)
  assert.equal(memory(w, rows.slice(0, 5), '').recent.length, 0)
  const fork = { ...frame(18), world: { ...frame(18).world, session: 'fork' } }
  assert.equal(review([frame(17), fork])[0].windows[0].after, null)
  assert.equal(turns([frame(17), { ...frame(17), submitted: [] }])[0].submitted.length, 3)
  const safe = Array.from({ length: 3 }, (_, i) => ({ ...frame(20), world: { ...w, turn: 20 + i } }))
  assert.equal(memory({ ...w, turn: 23 }, safe, '').recentlyThreatened, false)
})
test('builder in city may wait, visible threat at destination and departing escort are detected', () => {
  const f = frame(25),
    w = f.world,
    u = Object.values(w.units)[0]
  const m = memory(w, [], '')
  assert.equal(
    risks(w, [{ action_code: 'move_unit', parameters: { unit_id: u.id, x: 8, y: 31 } }], m).length,
    0,
  )
  const protectedWorld = { ...w, units: { ...w.units, 2: { ...u, id: 2, type: 'UNIT_WARRIOR' } } }
  assert.equal(risks(protectedWorld, f.steps, m).length, 0)
  assert.equal(
    risks(protectedWorld, [...f.steps, { action_code: 'move_unit', parameters: { unit_id: 2 } }], m)[0].rule,
    'exposed',
  )
})
test('activity alone cannot confirm combat, later damage can', () => {
  const f = frame(17),
    w = f.world,
    id = String(f.steps[0].parameters.unit_id)
  const after = structuredClone(w)
  after.units[id].activity = 99
  const verdict = (last: boolean) =>
    evaluateActionEvidence('melee_attack', f.steps[0].parameters, w, after, last)
  assert.equal(verdict(false).status, 'pending')
  assert.equal(verdict(true).status, 'unverified')
  after.units[id].damage++
  assert.equal(verdict(true).status, 'confirmed')
})
test('risk retry is bounded, details and memory reach planner', async () => {
  const w = frame(17).world
  const m = memory(w, rows, '科技胜利')
  const strategy = {
    id: 'custom',
    title: 's',
    trigger_condition: 'x',
    steps: ['abc'],
    abandon_condition: 'exit',
    priority: 10,
    confidence: 1,
    category: 'defense',
  }
  const strategies = selectStrategies([strategy, { ...strategy, id: 'strat-iron-upgrade-first' }], w, m)
  assert.equal(strategies.length, 1)
  let count = 0
  let selectionCount = 0
  const result = await reviewedPlan(w, {
    inspect: restoreInspect(w),
    config: {
      victory_goal: '科技胜利',
      thinking_intensity: 'fast',
      intent_style: '',
      thinking_scope: [],
      hard_constraints: [],
      action_mode: 'auto',
    },
    units: Object.values(w.units).map((u) => ({
      ...u,
      raw_type: u.type,
      mp: u.moves,
      hp: 100 - u.damage,
      name: u.type,
    })),
    cities: [{ id: 1, name: 'city', production_item: 'x' }],
    learning: { memory: m, lessons: [] },
    strategies,
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [] }),
    completionFn: async (input) => {
      const prompt = JSON.parse(input.messages[1].content)
      if (prompt.strategy_catalog) {
        selectionCount++
        assert.deepEqual(prompt.strategy_catalog, [{ id: 'custom', title: 's', description: 'x' }])
        assert.equal(prompt.active_strategies, undefined)
        assert.ok(input.messages[0].content.includes('name: select-turn-strategies'))
        return { reasoning: '', elapsed_ms: 7, content: '{"strategy_ids":["unavailable","custom","custom"]}' }
      }
      assert.equal(prompt.active_strategies[0].abandon_condition, 'exit')
      assert.deepEqual(prompt.active_strategies[0].steps, ['abc'])
      assert.equal(prompt.learning.memory.victory, '科技胜利')
      if (count++) assert.ok(prompt.risk_feedback.length)
      return { reasoning: '', elapsed_ms: 10, content: JSON.stringify({ steps: frame(17).steps }) }
    },
  })
  assert.equal(count, 2)
  assert.equal(selectionCount, 1)
  assert.deepEqual(result.advice.strategy_selection, { ids: ['custom'], candidateCount: 1, mode: 'selected' })
  assert.equal(result.advice.elapsed_ms, 27)
  assert.ok(risks(w, result.advice.unit_final_actions, m).some((r) => r.high))
})

test('T22 memory records earlier unit changes with the last action and no future outcomes', () => {
  const m = memory(frame(22).world, rows, '科技胜利')
  assert.deepEqual(
    m.changes.map(({ turn, hpBefore, submittedBefore }) => [turn, hpBefore, submittedBefore]),
    [
      [18, 33, ['melee_attack']],
      [19, 100, ['skip_unit']],
    ]
  )
})

test('strategy skill can select a lower-ranked candidate, decline all, and recover from invalid output', async () => {
  const strategies = Array.from({ length: 8 }, (_, index) => ({
    id: `strategy-${index}`,
    title: `title ${index}`,
    trigger_condition: `trigger ${index}`,
    steps: ['private workflow body'],
  }))
  for (const [content, ids, mode] of [
    ['{"strategy_ids":["strategy-7"]}', ['strategy-7'], 'selected'],
    ['{"strategy_ids":[]}', [], 'selected'],
    ['{"strategy_ids":["unknown"]}', strategies.map(({ id }) => id), 'fallback'],
  ] as const) {
    const { selection } = await chooseTurnStrategies(strategies, {}, async ({ messages }) => {
      const catalog = JSON.parse(messages[1].content).strategy_catalog
      assert.equal(catalog.length, 8)
      assert.ok(!messages[1].content.includes('private workflow body'))
      return { content, reasoning: '', elapsed_ms: 1 }
    })
    assert.deepEqual(selection, { ids, candidateCount: 8, mode })
  }
})

test('experience IDs stay with accepted actions and cannot be attached to a corrected target', () => {
  const w = frame(17).world
  const inspect = { ...restoreInspect(w), blocker: 'ENDTURN_BLOCKING_RESEARCH', available_research: ['TECH_MINING'] }
  const input = {
    inspect,
    config: {
      victory_goal: '科技胜利', thinking_intensity: 'fast', intent_style: '',
      thinking_scope: [], hard_constraints: [], action_mode: 'advise_only',
    },
    units: [],
    cities: [],
    strategies: [],
    learning: {
      memory: memory(w, rows, '科技胜利'),
      lessons: [{ rule: 'mining-first', advice: '优先采矿', exit: '', samples: 1 }],
    },
  }
  for (const [item, expected] of [
    ['TECH_MINING', ['mining-first']],
    ['TECH_FUTURE_TECH', undefined],
  ] as const) {
    const advice = normalizeTurnAdviceFromModelStream(input, {
      reasoning: '', elapsed_ms: 1,
      content: JSON.stringify({
        steps: [{
          action_code: 'research',
          parameters: { item },
          lesson_ids: ['invented', 'mining-first', 'mining-first'],
        }],
      }),
    })
    const research = advice.unit_final_actions.find((step) => step.action_code === 'research')
    assert.equal(research?.parameters.item, 'TECH_MINING')
    assert.deepEqual(research?.lesson_ids, expected)
  }
})
