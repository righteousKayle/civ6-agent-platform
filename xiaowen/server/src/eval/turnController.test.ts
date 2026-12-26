import test from 'node:test'
import assert from 'node:assert/strict'
import type { LiveInspectResult } from '../bridge/mcpClient.js'
import { buildWorldStateFromBridge, type ObservationBuildResult } from '../domain/world.js'
import { gameOutcome } from '../domain/cityHealth.js'
import { observeTurn, verifyTerminal, type Snapshot } from '../agent/turnController.js'

const input = { session: 'session-A', previousTurn: 40, stalledCycles: 0, mode: 'auto' as const, stopTurn: null }
const exit = { id: 5, other: 2, type: 'KUDO', serial: 10, phase: 'active', choices: ['EXIT'] }
const win = { own_team: 0, winner_team: 0, victory_type: 'VICTORY_TECHNOLOGY', eliminated: false }
const disconnected = { ok: false, code: 'disconnected', transition: false, detail: 'offline' } as const

function snapshot(changes: Partial<LiveInspectResult> = {}, player = 0): Snapshot {
  const inspect: LiveInspectResult = {
    session: input.session, turn: 40, active: true, blocker: 'NONE', can_end: true,
    finished: false, research: null, civic: null, units: {}, cities: {}, ...changes,
  }
  const obs = buildWorldStateFromBridge({
    host: 'fixture', connection: 'connected',
    game: { session: inspect.session, turn: inspect.turn, player, ruleset: 'test', units: {}, cities: [] },
  }, inspect)
  assert.ok(obs.ok)
  return obs
}

// Fail on any extra read, unexpected write, or attempt to use a real clock/bridge.
function replay(...stream: ObservationBuildResult[]) {
  const saved: string[] = []
  const exits: number[] = []
  let reads = 0
  const io: Parameters<typeof observeTurn>[1] = {
    capture: async () => {
      assert.ok(reads < stream.length, 'unexpected extra observation')
      return stream[reads++]
    },
    persist: async world => { saved.push(world.observationId) },
    paused: () => false,
    wait: async () => {},
    report: () => {},
    dismissExit: async (_, dialogue) => {
      exits.push(dialogue.serial)
      return { status: 'confirmed', verificationSummary: 'ok' }
    },
  }
  return { io, saved, exits, reads: () => reads }
}

test('opponent turn → EXIT → brief disconnect → fresh active turn resets a stalled cycle', async () => {
  const next = snapshot({ turn: 41 })
  const run = replay(snapshot({ active: false }), snapshot({ active: false, dialogue: exit }), disconnected, next)
  const result = await observeTurn({ ...input, stalledCycles: 3 }, run.io)
  assert.equal(result.kind, 'ready')
  assert.equal(result.snapshot, next)
  assert.deepEqual(run.exits, [10])
  assert.equal(run.saved.length, 3)
})

test('manual, advice-only and checkpoint observations never auto-dismiss dialogues', async () => {
  for (const setting of [{ mode: 'manual' }, { mode: 'advise_only' }, { stopTurn: 40 }] as const) {
    const run = replay(snapshot({ active: false, dialogue: exit }))
    assert.equal((await observeTurn({ ...input, ...setting }, run.io)).kind, 'ready')
    assert.deepEqual(run.exits, [])
  }
})

test('an actual diplomacy choice goes to planning even during the opponent turn', async () => {
  const run = replay(snapshot({ active: false, dialogue: { ...exit, choices: ['ACCEPT', 'EXIT'] } }))
  assert.equal((await observeTurn(input, run.io)).kind, 'ready')
  assert.deepEqual(run.exits, [])
})

test('stale acknowledgement cannot be submitted twice or planned from a stale snapshot', async () => {
  const popup = snapshot({ dialogue: exit })
  for (const stale of [popup, disconnected]) {
    const run = replay(popup, stale, stale, stale)
    const result = await observeTurn(input, run.io)
    assert.equal(result.kind, 'paused')
    assert.equal(result.reason, stale.ok ? 'dialogue' : 'observation')
    assert.deepEqual(run.exits, [10])
  }
})

test('a new statement in the same dialogue is a distinct acknowledgement', async () => {
  const run = replay(snapshot({ dialogue: exit }), snapshot({ dialogue: { ...exit, serial: 11 } }), snapshot())
  assert.equal((await observeTurn(input, run.io)).kind, 'ready')
  assert.deepEqual(run.exits, [10, 11])
})

test('unverified dismissal stops rather than retrying a possible write', async () => {
  const run = replay(snapshot({ dialogue: exit }))
  run.io.dismissExit = async () => ({ status: 'unresolved', verificationSummary: 'unknown' })
  const result = await observeTurn(input, run.io)
  assert.equal(result.kind, 'paused')
  assert.equal(result.message, 'unknown')
})

test('a new session, player or turn rollback cannot be bound to the original game while waiting', async () => {
  for (const other of [snapshot({ session: 'another' }), snapshot({}, 1), snapshot({ turn: 39 })]) {
    const first = snapshot({ active: false })
    const run = replay(first, other)
    const result = await observeTurn({ ...input, session: '' }, run.io)
    assert.equal(result.kind, 'paused')
    assert.equal(result.reason, 'session')
    assert.deepEqual(run.saved, [first.world.observationId])
  }
})

test('pause during a wait prevents further probes or automatic actions', async () => {
  const run = replay(snapshot({ active: false }))
  run.io.wait = async () => { run.io.paused = () => true }
  const result = await observeTurn(input, run.io)
  assert.equal(result.kind, 'paused')
  assert.equal(result.reason, 'requested')
})

test('same-turn stalls and opponent waits are both bounded', async () => {
  const stuck = await observeTurn({ ...input, stalledCycles: 3 }, replay(snapshot()).io)
  assert.equal(stuck.kind, 'paused')
  assert.equal(stuck.reason, 'stalled')
  const waiting = replay(...Array(21).fill(snapshot({ active: false })))
  const timeout = await observeTurn(input, waiting.io)
  assert.equal(timeout.kind, 'paused')
  assert.equal(timeout.reason, 'timeout')
  assert.equal(waiting.reads(), 21)
})

test('verified terminal evidence takes precedence over EXIT, waiting and stall limits', async () => {
  const end = snapshot({ finished: true, active: false, dialogue: exit, terminal: win })
  const run = replay(end)
  const result = await observeTurn({ ...input, stalledCycles: 3 }, run.io)
  assert.equal(result.kind, 'ready')
  assert.equal((await verifyTerminal(result.snapshot, run.io)).outcome, 'won')
  assert.deepEqual(run.exits, [])
  assert.equal(run.reads(), 1)
})

test('a late terminal result can be recovered after transient failure without resuming play', async () => {
  const final = snapshot({ finished: true, terminal: { ...win, winner_team: 5 } })
  const run = replay(disconnected, final)
  const result = await verifyTerminal(snapshot({ finished: true }), run.io)
  assert.equal(result.outcome, 'lost')
  assert.equal(result.snapshot, final)
  assert.deepEqual(run.saved, [final.world.observationId])
})

test('an unverified ending is never completed using a foreign game, later turn or non-terminal read', async () => {
  const first = snapshot({ finished: true })
  for (const next of [
    snapshot({ finished: true, terminal: win, session: 'foreign' }),
    snapshot({ finished: true, terminal: win, turn: 41 }),
    snapshot({ finished: true, terminal: win }, 1),
    snapshot({ terminal: win }),
  ]) {
    const run = replay(next)
    const result = await verifyTerminal(first, run.io)
    assert.equal(result.outcome, null)
    assert.deepEqual(run.saved, [])
  }
  const run = replay(first, first)
  assert.equal((await verifyTerminal(first, run.io)).outcome, null)
  assert.equal(run.reads(), 2)
})

test('unknown teams are not losses, while explicit elimination is sufficient', () => {
  assert.equal(gameOutcome({ ...win, winner_team: -1, eliminated: true }), 'lost')
  assert.equal(gameOutcome({ ...win, own_team: -1 }), null)
  assert.equal(gameOutcome({ ...win, winner_team: -1 }), null)
  assert.equal(gameOutcome({ ...win, own_team: NaN }), null)
})

test('observeTurn invokes settle periodically during locked opponent waits only', async () => {
  const settles: number[] = []
  const run = replay(
    snapshot({ active: false }),
    snapshot({ active: false }),
    snapshot({ active: false }),
    snapshot({ active: false }),
    snapshot({ active: false }),
    snapshot({ turn: 41 }),
  )
  run.io.settle = async (w) => { settles.push(w.turn) }
  const result = await observeTurn(input, run.io)
  assert.equal(result.kind, 'ready')
  assert.deepEqual(settles, [40])

  const skipped: number[] = []
  for (const s of [
    snapshot(),
    snapshot({ active: false, dialogue: { ...exit, choices: ['ACCEPT', 'EXIT'] } }),
    snapshot({ finished: true, active: false, terminal: win }),
  ]) {
    const r = replay(s)
    r.io.settle = async (w) => { skipped.push(w.turn) }
    await observeTurn(input, r.io)
  }
  assert.deepEqual(skipped, [])
})

test('blocked stale EXIT dismissal re-observes and dismisses replacement dialogue cleanly', async () => {
  const run = replay(
    snapshot({ active: false, dialogue: exit }),
    snapshot({ active: false, dialogue: { ...exit, serial: 11 } }),
    snapshot({ turn: 41 }),
  )
  run.io.dismissExit = async (_, dialogue) => {
    run.exits.push(dialogue.serial)
    return dialogue.serial === 10
      ? { status: 'blocked', verificationSummary: 'changed' }
      : { status: 'confirmed', verificationSummary: 'ok' }
  }
  const result = await observeTurn(input, run.io)
  assert.equal(result.kind, 'ready')
  assert.equal(result.snapshot.world.turn, 41)
  assert.deepEqual(run.exits, [10, 11])

  // Persistent blocked beyond MAX_REFRESHES still pauses.
  const stuck = replay(
    snapshot({ active: false, dialogue: exit }),
    snapshot({ active: false, dialogue: { ...exit, serial: 11 } }),
    snapshot({ active: false, dialogue: { ...exit, serial: 12 } }),
  )
  stuck.io.dismissExit = async (_, dialogue) => {
    stuck.exits.push(dialogue.serial)
    return { status: 'blocked', verificationSummary: 'still changed' }
  }
  const paused = await observeTurn(input, stuck.io)
  assert.equal(paused.kind, 'paused')
  assert.equal(paused.reason, 'dialogue')
  assert.deepEqual(stuck.exits, [10, 11, 12])
})
