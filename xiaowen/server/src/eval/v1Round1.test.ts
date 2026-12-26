import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorldStateFromBridge } from '../domain/world.js'
import {
  executeVerifiedAction,
  extractPlannedBaseline,
  type BridgeAdapter,
  type ExecutionPersistence,
} from '../execution/executor.js'
import { normalizeTurnAdviceFromModelStream } from '../agent/turnAdvisor.js'
import type { LiveGameStateResult, LiveInspectResult } from '../bridge/mcpClient.js'

function makeState(overrides: Partial<LiveGameStateResult['game']> = {}, conn = 'connected'): LiveGameStateResult {
  return {
    host: 'civ6-windows',
    connection: conn,
    game: {
      session: '10:5000',
      ruleset: 'RULESET_EXPANSION_2',
      turn: 11,
      player: 0,
      state_version: 42,
      control_token: 'secret-token-should-be-stripped',
      units: { '65536': { id: 65536, x: 10, y: 12 } },
      cities: [{ id: 1001, name: '西安' }],
      ...overrides,
    },
  }
}

function makeInspect(overrides: Partial<LiveInspectResult> = {}): LiveInspectResult {
  return {
    active: true,
    blocker: 'ENDTURN_BLOCKING_RESEARCH',
    can_end: false,
    finished: false,
    research: null,
    civic: 'CIVIC_CODE_OF_LAWS',
    available_research: ['TECH_ANIMAL_HUSBANDRY', 'TECH_MINING', 'TECH_POTTERY'],
    available_civics: ['CIVIC_CODE_OF_LAWS'],
    policies: ['-', '-'],
    units: {
      '65536': { x: 10, y: 12, moves: 2, damage: 0, activity: -1, type: 'UNIT_SCOUT' },
    },
    cities: {
      '1001': { name: '西安', x: 10, y: 12, population: 1, production_type: 'UNIT_SCOUT', production_hash: 1, turns_left: 5 },
    },
    ready_unit: 65536,
    ready_unit_actions: ['skip_unit'],
    combat_observed: true,
    visible_hostiles: [],
    attack_options: [],
    available_production: {},
    available_policies: {},
    available_governments: [],
    builder_tasks: [],
    session: '10:5000',
    turn: 11,
    ...overrides,
  }
}

function makeMemoryPersistence(): ExecutionPersistence & {
  records: Map<string, Record<string, unknown>>
  observations: string[]
} {
  const records = new Map<string, Record<string, unknown>>()
  const observations: string[] = []
  return {
    records,
    observations,
    saveObservation: async (world) => {
      observations.push(world.observationId)
    },
    findExecutionByStepId: async (stepId) => {
      const hit = records.get(stepId)
      if (!hit) return null
      return {
        step_id: String(hit.stepId),
        request_id: String(hit.requestId),
        status: String(hit.status),
        submit_status: String(hit.submitStatus),
        submit_detail: String(hit.submitDetail),
        verification_status: String(hit.verificationStatus),
        verification_summary: String(hit.verificationSummary),
        verification_evidence_json: (hit.evidence as Record<string, unknown>) || {},
        player_override_detected: Boolean(hit.playerOverrideDetected),
      }
    },
    upsertExecution: async (row) => {
      records.set(row.stepId, row as unknown as Record<string, unknown>)
    },
  }
}

test('V1-R1 Scenario 1: research confirmed when game readback matches target tech', async () => {
  const persistence = makeMemoryPersistence()
  let snapshotCall = 0
  const calls: Array<{ check_only: boolean; request_id: string }> = []
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snapshotCall += 1
      if (snapshotCall === 1) {
        return { state: makeState(), inspect: makeInspect({ research: null }) }
      }
      return {
        state: makeState(),
        inspect: makeInspect({
          research: 'TECH_ANIMAL_HUSBANDRY',
          blocker: 'NO_ENDTURN_BLOCKING',
          can_end: true,
        }),
      }
    },
    executeAction: async (args) => {
      calls.push({ check_only: args.check_only, request_id: args.request_id })
      return args.check_only
        ? { status: 'ready', detail: null, request_id: args.request_id }
        : { status: 'submitted', detail: null, request_id: args.request_id }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-1',
      stepId: 'plan1-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_ANIMAL_HUSBANDRY' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, verifyAttempts: 2 }
  )

  assert.equal(outcome.status, 'confirmed')
  assert.equal(outcome.verificationStatus, 'confirmed')
  assert.equal(outcome.shouldHaltRemaining, false)
  assert.match(outcome.verificationSummary, /TECH_ANIMAL_HUSBANDRY/)
  assert.match(outcome.verificationSummary, /非研究完成/)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].check_only, true)
  assert.equal(calls[1].check_only, false)
  assert.equal(calls[0].request_id, calls[1].request_id)
})

test('snapshot recovery before submission and during readback keeps a single game write', async () => {
  const pendingState = { ...makeState(), sync: { needs_snapshot: true, reason: 'unknown_unit' } }
  const snapshots = [
    { state: pendingState, inspect: null },
    { state: pendingState, inspect: null },
    { state: makeState(), inspect: makeInspect() },
    { state: pendingState, inspect: null },
    { state: makeState(), inspect: makeInspect({ research: 'TECH_ANIMAL_HUSBANDRY' }) },
  ]
  const calls: boolean[] = []
  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-sync-recovery',
      actionCode: 'research',
      parameters: { item: 'TECH_ANIMAL_HUSBANDRY' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
    },
    {
      bridge: {
        fetchSnapshot: async () => {
          const next = snapshots.shift()
          assert.ok(next)
          return next
        },
        executeAction: async ({ check_only }) => {
          assert.equal(snapshots.length, 2)
          calls.push(check_only)
          return { status: check_only ? 'ready' : 'submitted' }
        },
      },
      persistence: makeMemoryPersistence(),
      pollDelayMs: 1,
      verifyAttempts: 1,
    }
  )
  assert.equal(outcome.status, 'confirmed')
  assert.deepEqual(calls, [true, false])
  assert.equal(snapshots.length, 0)
})

test('a persistent snapshot gap stops the step without submitting it', async () => {
  const state = { ...makeState(), sync: { needs_snapshot: true, reason: 'unknown_unit' } }
  let reads = 0
  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-sync-timeout',
      actionCode: 'research',
      parameters: { item: 'TECH_ANIMAL_HUSBANDRY' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
    },
    {
      bridge: {
        fetchSnapshot: async () => {
          reads++
          return { state, inspect: null }
        },
        executeAction: async () => assert.fail('snapshot gap must prevent the action request'),
      },
      persistence: makeMemoryPersistence(),
      pollDelayMs: 1,
      snapshotRecoveryWaitMs: 20,
    }
  )
  assert.equal(outcome.submitStatus, 'not_submitted')
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.equal(outcome.evidence.observation_code, 'needs_snapshot')
  assert.match(outcome.submitDetail, /unknown_unit/)
  assert.ok(reads > 1)
})

test('V1-R1 Scenario 2a: explore blocked by game is never marked confirmed and stops remaining steps', async () => {
  const persistence = makeMemoryPersistence()
  let writeCalled = false
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => ({
      state: makeState(),
      inspect: makeInspect({ blocker: 'ENDTURN_BLOCKING_UNITS', ready_unit_actions: ['skip_unit'] }),
    }),
    executeAction: async (args) => {
      if (!args.check_only) writeCalled = true
      return {
        status: 'blocked',
        detail: 'The game cannot start that unit operation',
        request_id: args.request_id,
      }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-2a',
      stepId: 'plan2-s1',
      actionCode: 'explore',
      parameters: { unit_id: 65536 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
    },
    { bridge, persistence, pollDelayMs: 0 }
  )

  assert.equal(outcome.status, 'blocked')
  assert.equal(writeCalled, false)
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.match(outcome.submitDetail, /cannot start/i)
})

test('V1-R1 Scenario 2b: explore submitted with 1-tile move only stays unverified without auto-explore proof', async () => {
  const persistence = makeMemoryPersistence()
  let snap = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snap += 1
      if (snap === 1) {
        return { state: makeState(), inspect: makeInspect() }
      }
      return {
        state: makeState(),
        inspect: makeInspect({
          units: {
            '65536': { x: 11, y: 12, moves: 1, damage: 0, activity: -1, type: 'UNIT_SCOUT' },
          },
        }),
      }
    },
    executeAction: async (args) =>
      args.check_only
        ? { status: 'ready', request_id: args.request_id }
        : { status: 'submitted', request_id: args.request_id },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-2b',
      stepId: 'plan2b-s1',
      actionCode: 'explore',
      parameters: { unit_id: 65536 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, verifyAttempts: 2 }
  )

  assert.equal(outcome.status, 'unverified')
  assert.match(outcome.verificationSummary, /仅位移无法证明自动探索已启用/)
})

test('V1-R1 Scenario 2c: explore with explicit auto_explore=true confirms cleanly', async () => {
  const persistence = makeMemoryPersistence()
  let snap = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snap += 1
      if (snap === 1) {
        return { state: makeState(), inspect: makeInspect() }
      }
      return {
        state: makeState(),
        inspect: makeInspect({
          units: {
            '65536': { x: 11, y: 12, moves: 1, damage: 0, activity: 1225574625, auto_explore: true, type: 'UNIT_SCOUT' },
          },
        }),
      }
    },
    executeAction: async (args) =>
      args.check_only
        ? { status: 'ready', request_id: args.request_id }
        : { status: 'submitted', request_id: args.request_id },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-2c',
      stepId: 'plan2c-s1',
      actionCode: 'explore',
      parameters: { unit_id: 65536 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, verifyAttempts: 2 }
  )

  assert.equal(outcome.status, 'confirmed')
  assert.equal(outcome.evidence?.auto_explore, true)
})

test('V1-R1 Scenario 2d: explore confirms on activity transition plus movement (live Civ 6 behavior)', async () => {
  const persistence = makeMemoryPersistence()
  let snap = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snap += 1
      if (snap === 1) {
        return {
          state: makeState(),
          inspect: makeInspect({
            units: {
              '65536': { x: 37, y: 16, moves: 2, damage: 0, activity: 1797587246, type: 'UNIT_WARRIOR' },
            },
          }),
        }
      }
      return {
        state: makeState(),
        inspect: makeInspect({
          units: {
            '65536': { x: 36, y: 16, moves: 1, damage: 0, activity: 1225574625, type: 'UNIT_WARRIOR' },
          },
        }),
      }
    },
    executeAction: async (args) =>
      args.check_only
        ? { status: 'ready', request_id: args.request_id }
        : { status: 'submitted', request_id: args.request_id },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-2d',
      stepId: 'plan2d-s1',
      actionCode: 'explore',
      parameters: { unit_id: 65536 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, verifyAttempts: 2 }
  )

  assert.equal(outcome.status, 'confirmed')
  assert.equal(outcome.evidence?.auto_explore_proof, 'activity_and_move')
})

test('V1-R1 Scenario 3a: end_turn submitted without turn advance stays waiting and distinguishes dialogue/AI turn', async () => {
  const persistence = makeMemoryPersistence()
  let snap = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snap += 1
      if (snap === 1) {
        return {
          state: makeState(),
          inspect: makeInspect({ blocker: 'NO_ENDTURN_BLOCKING', can_end: true }),
        }
      }
      return {
        state: makeState(),
        inspect: makeInspect({
          active: false,
          can_end: false,
          blocker: 'NO_ENDTURN_BLOCKING',
          dialogue: {
            id: 7,
            other: 2,
            type: 'DIPLO_STATEMENT_FIRST_MEET',
            phase: 'OPEN',
            serial: 1,
            choices: ['ACCEPT'],
          },
        }),
      }
    },
    executeAction: async (args) =>
      args.check_only
        ? { status: 'ready', request_id: args.request_id }
        : { status: 'submitted', request_id: args.request_id },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-3a',
      stepId: 'plan3-s1',
      actionCode: 'end_turn',
      parameters: {},
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, endTurnVerifyAttempts: 2 }
  )

  assert.equal(outcome.status, 'waiting')
  assert.equal(outcome.turnAdvancedTo, undefined)
  assert.equal(outcome.advancedObservation, undefined)
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.match(outcome.verificationSummary, /外交弹窗/)
})

test('V1-R1 Scenario 3b: a late informational popup is cleared without submitting end_turn again', async () => {
  const persistence = makeMemoryPersistence()
  let submitted = false
  let popupCleared = false
  const requests: Array<{ id: string; mode: string }> = []
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      const turn = popupCleared ? 12 : 11
      return {
        state: makeState({ turn }),
        inspect: makeInspect({ turn, active: !submitted || popupCleared, blocker: 'NO_ENDTURN_BLOCKING', can_end: true }),
      }
    },
    executeAction: async (args) => {
      if (args.check_only) return { status: 'ready', request_id: args.request_id }
      if (args.settle_only) {
        assert.equal(submitted, true)
        requests.push({ id: args.request_id, mode: 'settle' })
        popupCleared = true
        return { status: 'settling', dismissed_popups: ['NaturalDisasterPopup'] }
      }
      requests.push({ id: args.request_id, mode: 'submit' })
      submitted = true
      return { status: 'submitted', request_id: args.request_id }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-3b',
      stepId: 'plan3b-s1',
      actionCode: 'end_turn',
      parameters: {},
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0, endTurnVerifyAttempts: 4 }
  )

  assert.equal(outcome.status, 'confirmed')
  assert.equal(outcome.turnAdvancedTo, 12)
  assert.equal(outcome.advancedObservation?.world.turn, 12)
  assert.equal(outcome.shouldHaltRemaining, false)
  assert.deepEqual(requests, [
    { id: outcome.requestId, mode: 'submit' },
    { id: outcome.requestId, mode: 'settle' },
  ])
  assert.deepEqual(outcome.evidence.dismissed_info_popups, ['NaturalDisasterPopup'])
})

test('V1-R1 Scenario 3c: dismissed info popup that bounces back to active unblocked turn stops polling early without double submit', async () => {
  const persistence = makeMemoryPersistence()
  let submitted = false
  let popupCleared = false
  let snapshotReads = 0
  const requests: Array<{ id: string; mode: string }> = []
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snapshotReads += 1
      return {
        state: makeState({ turn: 31 }),
        inspect: makeInspect({ turn: 31, active: !submitted || popupCleared, blocker: 'NO_ENDTURN_BLOCKING', can_end: true }),
      }
    },
    executeAction: async (args) => {
      if (args.check_only) return { status: 'ready', request_id: args.request_id }
      if (args.settle_only) {
        requests.push({ id: args.request_id, mode: 'settle' })
        popupCleared = true
        return { status: 'settling', dismissed_popups: ['NaturalWonderPopup'] }
      }
      requests.push({ id: args.request_id, mode: 'submit' })
      submitted = true
      return { status: 'submitted', request_id: args.request_id }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-3c',
      stepId: 'plan3c-s1',
      actionCode: 'end_turn',
      parameters: {},
      expectedSession: '10:5000',
      expectedTurn: 31,
      actionMode: 'auto',
    },
    { bridge, persistence, pollDelayMs: 0, endTurnVerifyAttempts: 20 }
  )

  assert.equal(outcome.status, 'waiting')
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.deepEqual(outcome.evidence.dismissed_info_popups, ['NaturalWonderPopup'])
  assert.deepEqual(requests, [
    { id: outcome.requestId, mode: 'submit' },
    { id: outcome.requestId, mode: 'settle' },
  ])
  // Initial readback + polls 0,1,2,3 (settle ran on poll 1, early exit on poll 3)
  assert.ok(snapshotReads < 10, `expected early exit before exhausting polls, got ${snapshotReads} reads`)
})

test('V1-R1 Scenario 4: player switches research while waiting -> recognized as overridden_by_player without overwriting', async () => {
  const persistence = makeMemoryPersistence()
  let executeCalled = false
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => ({
      state: makeState(),
      inspect: makeInspect({ research: 'TECH_MINING' }),
    }),
    executeAction: async () => {
      executeCalled = true
      return { status: 'submitted' }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-4',
      stepId: 'plan4-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_ANIMAL_HUSBANDRY' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0 }
  )

  assert.equal(outcome.status, 'overridden_by_player')
  assert.equal(outcome.playerOverrideDetected, true)
  assert.equal(executeCalled, false)
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.match(outcome.verificationSummary, /TECH_MINING/)
})

test('P0 Observation guard: inspect error+transition or turn mismatch never fabricates zero-city world', () => {
  const errRes = buildWorldStateFromBridge(
    makeState(),
    { ...makeInspect(), error: 'The loaded game or turn changed', transition: true }
  )
  assert.equal(errRes.ok, false)
  if (!errRes.ok) {
    assert.equal(errRes.code, 'transition')
    assert.equal(errRes.transition, true)
  }

  const mismatchRes = buildWorldStateFromBridge(
    makeState({ turn: 11 }),
    makeInspect({ turn: 12 })
  )
  assert.equal(mismatchRes.ok, false)
  if (!mismatchRes.ok) {
    assert.equal(mismatchRes.code, 'turn_mismatch')
  }

  const validRes = buildWorldStateFromBridge(makeState(), makeInspect())
  assert.equal(validRes.ok, true)
  if (validRes.ok) {
    assert.equal('control_token' in validRes.rawState.game, false)
    assert.equal(validRes.world.units['65536'].type, 'UNIT_SCOUT')
  }
})

test('P0 Planner guard: truncated JSON stream stops auto-submission instead of fabricating explore -> end_turn', () => {
  const inspect = makeInspect({
    blocker: 'ENDTURN_BLOCKING_UNITS',
    can_end: false,
    ready_unit: 65536,
    ready_unit_actions: ['skip_unit'],
  })

  const advice = normalizeTurnAdviceFromModelStream(
    {
      inspect,
      units: [{ id: 65536, name: '第 1 侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', x: 10, y: 12, mp: 2, hp: 100 }],
      cities: [{ id: 1001, name: '西安', production_item: '侦察兵' }],
      config: {
        victory_goal: '科技胜利',
        intent_style: '稳健发育',
        hard_constraints: [],
        thinking_intensity: 'standard',
        thinking_scope: ['tactical'],
        action_mode: 'auto',
      },
      strategies: [],
    },
    { content: '{"steps":[', reasoning: 'partial thought', elapsed_ms: 1200 }
  )

  assert.equal(advice.parse_failed, true)
  assert.equal(advice.unit_final_actions.length, 0)
  assert.ok(advice.parse_error && advice.parse_error.length > 0)
})

test('P0 Authorization & binding guard: advise_only and stale session/turn both refuse writes', async () => {
  const persistence = makeMemoryPersistence()
  let bridgeCalls = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      bridgeCalls += 1
      return { state: makeState({ session: '10:9999', turn: 15 }), inspect: makeInspect({ session: '10:9999', turn: 15 }) }
    },
    executeAction: async () => {
      bridgeCalls += 1
      return { status: 'submitted' }
    },
  }

  const adviseRes = await executeVerifiedAction(
    {
      matchId: 'match-eval-auth',
      stepId: 'auth-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_MINING' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'advise_only',
    },
    { bridge, persistence, pollDelayMs: 0 }
  )
  assert.equal(adviseRes.status, 'blocked')
  assert.equal(bridgeCalls, 0)

  const staleRes = await executeVerifiedAction(
    {
      matchId: 'match-eval-stale',
      stepId: 'stale-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_MINING' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'manual',
    },
    { bridge, persistence, pollDelayMs: 0 }
  )
  assert.equal(staleRes.status, 'blocked')
  assert.equal(bridgeCalls, 1) // only read snapshot, zero writes
  assert.match(staleRes.verificationSummary, /拒绝换绑执行/)

  const changed = await executeVerifiedAction(
    {
      matchId: 'match-eval-mutated',
      stepId: 'mutated-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_MINING' },
      expectedSession: '10:9999',
      expectedTurn: 15,
      actionMode: 'auto',
      beforeGuard: () => false,
    },
    { bridge, persistence, pollDelayMs: 0 }
  )
  assert.equal(changed.playerOverrideDetected, true)
  assert.equal(bridgeCalls, 2) // second read, still zero writes
})

test('automatic preflight checks newly exposed builder before any bridge write', async () => {
  const persistence = makeMemoryPersistence()
  let requests = 0
  const outcome = await executeVerifiedAction(
    {
      matchId: 'test',
      actionMode: 'auto',
      actionCode: 'skip_unit',
      parameters: { unit_id: 65536 },
      expectedSession: '10:5000',
      expectedTurn: 11,
    },
    {
      persistence,
      bridge: {
        fetchSnapshot: async () => ({
          state: makeState(),
          inspect: makeInspect({
            units: { '65536': { type: 'UNIT_BUILDER', moves: 2, damage: 0, x: 11, y: 12 } },
            visible_hostiles: [{ x: 10, y: 13, type: 'UNIT_WARRIOR', owner: 63, distance_to_own_city: 2 }],
          }),
        }),
        executeAction: async () => {
          requests++
          return { status: 'ready' }
        },
      },
    }
  )
  assert.ok(requests > 0)
  assert.notEqual(outcome.status, 'blocked')
})

test('set_production intentional switch with matching plannedBaseline is not misclassified as player override', async () => {
  const persistence = makeMemoryPersistence()
  const baseWorld = buildWorldStateFromBridge(
    makeState(),
    makeInspect({
      cities: {
        '1001': { name: '西安', x: 10, y: 12, population: 3, production_type: 'UNIT_SETTLER', production_hash: 1, turns_left: 7 },
      },
    })
  )
  assert.equal(baseWorld.ok, true)
  const baseline = baseWorld.ok
    ? extractPlannedBaseline('set_production', { city_id: 1001, item: 'DISTRICT_CAMPUS', x: 11, y: 12 }, baseWorld.world)
    : undefined
  assert.equal(baseline, 'UNIT_SETTLER')

  let submitted = false
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => ({
      state: makeState(),
      inspect: makeInspect({
        cities: {
          '1001': {
            name: '西安',
            x: 10,
            y: 12,
            population: 3,
            production_type: submitted ? 'DISTRICT_CAMPUS' : 'UNIT_SETTLER',
            production_hash: submitted ? 2 : 1,
            turns_left: submitted ? 10 : 7,
          },
        },
      }),
    }),
    executeAction: async (args) => {
      if (args.check_only) return { status: 'ready' }
      submitted = true
      return { status: 'submitted', request_id: args.request_id }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-switch',
      stepId: 'switch-s1',
      actionCode: 'set_production',
      parameters: { city_id: 1001, item: 'DISTRICT_CAMPUS', x: 11, y: 12 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
      plannedBaseline: baseline,
    },
    { bridge, persistence, pollDelayMs: 0 }
  )

  assert.equal(submitted, true)
  assert.equal(outcome.status, 'confirmed')
  assert.equal(outcome.playerOverrideDetected, false)
  assert.equal(outcome.shouldHaltRemaining, false)
})

test('set_production detects true mid-wait player override when production changed from plannedBaseline', async () => {
  const persistence = makeMemoryPersistence()
  let executeCalled = false
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => ({
      state: makeState(),
      inspect: makeInspect({
        cities: {
          '1001': { name: '西安', x: 10, y: 12, population: 3, production_type: 'UNIT_BUILDER', production_hash: 3, turns_left: 4 },
        },
      }),
    }),
    executeAction: async () => {
      executeCalled = true
      return { status: 'submitted' }
    },
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-override-prod',
      stepId: 'override-prod-s1',
      actionCode: 'set_production',
      parameters: { city_id: 1001, item: 'DISTRICT_CAMPUS', x: 11, y: 12 },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
      plannedBaseline: 'UNIT_SETTLER',
    },
    { bridge, persistence, pollDelayMs: 0 }
  )

  assert.equal(executeCalled, false)
  assert.equal(outcome.status, 'overridden_by_player')
  assert.equal(outcome.playerOverrideDetected, true)
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.match(outcome.verificationSummary, /UNIT_BUILDER/)
})

test('executeVerifiedAction reuses trusted initialBeforeWorld on matching session/turn to skip redundant pre-snapshot', async () => {
  const persistence = makeMemoryPersistence()
  const initialBuilt = buildWorldStateFromBridge(makeState(), makeInspect({ research: null }))
  assert.ok(initialBuilt.ok)

  let snapshotCalls = 0
  const bridge: BridgeAdapter = {
    fetchSnapshot: async () => {
      snapshotCalls += 1
      return {
        state: makeState(),
        inspect: makeInspect({
          research: 'TECH_MINING',
          blocker: 'NO_ENDTURN_BLOCKING',
          can_end: true,
        }),
      }
    },
    executeAction: async (args) => ({
      status: args.check_only ? 'ready' : 'submitted',
      detail: null,
      request_id: args.request_id,
    }),
  }

  const outcome = await executeVerifiedAction(
    {
      matchId: 'match-eval-reuse-before',
      stepId: 'reuse-before-s1',
      actionCode: 'research',
      parameters: { item: 'TECH_MINING' },
      expectedSession: '10:5000',
      expectedTurn: 11,
      actionMode: 'auto',
      initialBeforeWorld: initialBuilt.world,
    },
    { bridge, persistence, pollDelayMs: 0, verifyAttempts: 2 },
  )

  assert.equal(outcome.status, 'confirmed')
  assert.equal(snapshotCalls, 1) // Only post-submit readback snapshot; pre-submit snapshot was reused.
})

test('terminal before execution blocks even the preflight call and preserves the final snapshot', async () => {
  let writes = 0
  const outcome = await executeVerifiedAction(
    { matchId: 'end', actionCode: 'end_turn', parameters: {}, expectedSession: '10:5000', expectedTurn: 11, actionMode: 'auto' },
    {
      persistence: makeMemoryPersistence(),
      bridge: {
        fetchSnapshot: async () => ({ state: makeState(), inspect: makeInspect({ finished: true }) }),
        executeAction: async () => { writes++; return {} },
      },
    },
  )
  assert.equal(writes, 0)
  assert.equal(outcome.status, 'blocked')
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.equal(outcome.terminalObservation?.world.finished, true)
})

test('terminal readback stops the action batch, including non-end-turn actions, without a settlement write', async () => {
  for (const actionCode of ['end_turn', 'research']) {
    let reads = 0
    const calls: string[] = []
    const terminal = { own_team: 0, winner_team: -1, eliminated: true, victory_type: '' }
    const outcome = await executeVerifiedAction(
      { matchId: 'end', actionCode, parameters: actionCode === 'research' ? { item: 'TECH_MINING' } : {},
        expectedSession: '10:5000', expectedTurn: 11, actionMode: 'auto' },
      {
        persistence: makeMemoryPersistence(), pollDelayMs: 0,
        bridge: {
          fetchSnapshot: async () => {
            reads++
            const inspect = reads === 1 ? makeInspect() : reads === 2
              ? makeInspect({ active: false }) : makeInspect({ active: false, finished: true, terminal })
            return { state: makeState(), inspect }
          },
          executeAction: async args => {
            calls.push(args.check_only ? 'check' : args.settle_only ? 'settle' : 'submit')
            return { status: args.check_only ? 'ready' : 'submitted' }
          },
        },
      },
    )
    assert.equal(reads, 3)
    assert.deepEqual(calls, ['check', 'submit'])
    assert.equal(outcome.shouldHaltRemaining, true)
    assert.deepEqual(outcome.terminalObservation?.world.terminal, terminal)
    if (actionCode === 'research') assert.notEqual(outcome.status, 'confirmed')
  }
})

test('a different player winning during readback cannot settle the original game', async () => {
  let submitted = false
  const outcome = await executeVerifiedAction(
    { matchId: 'changed-player', actionCode: 'end_turn', parameters: {}, expectedSession: '10:5000', expectedTurn: 11, actionMode: 'auto' },
    {
      persistence: makeMemoryPersistence(), pollDelayMs: 0,
      bridge: {
        fetchSnapshot: async () => submitted
          ? { state: makeState({ player: 2 }), inspect: makeInspect({
              finished: true, terminal: { own_team: 2, winner_team: 2, victory_type: 'VICTORY_SCORE', eliminated: false },
            }) }
          : { state: makeState(), inspect: makeInspect() },
        executeAction: async args => {
          submitted = !args.check_only
          return { status: submitted ? 'submitted' : 'ready' }
        },
      },
    },
  )
  assert.equal(outcome.status, 'unresolved')
  assert.equal(outcome.shouldHaltRemaining, true)
  assert.equal(outcome.terminalObservation, undefined)
})
