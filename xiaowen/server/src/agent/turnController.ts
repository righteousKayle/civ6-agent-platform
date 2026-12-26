import { setTimeout as delay } from 'node:timers/promises'
import type { LiveInspectDialogue } from '../bridge/mcpClient.js'
import { gameOutcome } from '../domain/cityHealth.js'
import { sameGame, type ObservationBuildResult, type WorldState } from '../domain/world.js'
import type { ExecuteActionOutcome, ExecuteActionRequest } from '../execution/executor.js'

export type Snapshot = Extract<ObservationBuildResult, { ok: true }>
export const MAX_STALLED_CYCLES = 3
const MAX_OPPONENT_POLLS = 20
const MAX_EXIT_DIALOGUES = 12
const MAX_REFRESHES = 2

interface Reader {
  capture: (options: { maxAttempts: number; retryDelayMs?: number; snapshotRecoveryWaitMs?: number }) => Promise<ObservationBuildResult>
  persist: (world: WorldState) => Promise<void>
  paused: () => boolean
  wait?: (ms: number) => Promise<void>
}

interface TurnInput {
  session?: string
  previousTurn: number
  stalledCycles: number
  mode: ExecuteActionRequest['actionMode']
  stopTurn: number | null
  opponentPolls?: number
}

interface TurnIO extends Reader {
  report: (turn: number, phase: 'observing' | 'executing', detail: string) => void
  settle?: (world: WorldState) => Promise<void>
  dismissExit: (world: WorldState, dialogue: LiveInspectDialogue) =>
    Promise<Pick<ExecuteActionOutcome, 'status' | 'verificationSummary' | 'terminalObservation'>>
}

type TurnResult =
  | { kind: 'ready'; snapshot: Snapshot }
  | { kind: 'paused'; reason: 'requested' | 'session' | 'stalled' | 'timeout' | 'observation' | 'dialogue'; message: string; world?: WorldState }

/**
 * One bounded loop for initial observation and opponent turns. The only action allowed
 * here is a verified EXIT-only acknowledgement. Every other choice goes to planning.
 */
export async function observeTurn(input: TurnInput, io: TurnIO): Promise<TurnResult> {
  const wait = io.wait ?? delay
  const dismissed = new Set<string>()
  let previous: WorldState | undefined
  let polls = 0
  let refreshes = 0
  let first = true
  let waitMs = 0
  const pause = (reason: Extract<TurnResult, { kind: 'paused' }>['reason'], message: string): TurnResult =>
    ({ kind: 'paused', reason, message, world: previous })

  while (!io.paused()) {
    if (waitMs) await wait(waitMs)
    if (io.paused()) break
    const obs = await io.capture(first
      ? { maxAttempts: 3, retryDelayMs: 350 }
      : { maxAttempts: 1, snapshotRecoveryWaitMs: 0 })
    first = false
    if (!obs.ok) {
      // Never fall through to planning on the last pre-action snapshot.
      if ((previous || input.mode === 'auto') && refreshes++ < MAX_REFRESHES) {
        waitMs = 750
        continue
      }
      return pause('observation', `观测未就绪（${obs.code}）：${obs.detail}。已暂停等待同步。`)
    }

    const { world } = obs
    if ((input.session && world.session !== input.session) ||
        (previous && (!sameGame(previous, world) || world.turn < previous.turn))) {
      return pause('session', '实机已切换对局、玩家或读档。请重新接入实机。')
    }
    await io.persist(world)
    previous = world
    if (world.finished) return { kind: 'ready', snapshot: obs }
    if (io.paused()) break

    const dlg = world.dialogue
    const autoExit = input.mode === 'auto' && (input.stopTurn == null || world.turn < input.stopTurn)
    if (autoExit && dlg?.choices?.length === 1 && dlg.choices[0] === 'EXIT') {
      const key = `${world.turn}:${dlg.id}:${dlg.serial}`
      if (dismissed.has(key)) {
        if (refreshes++ < MAX_REFRESHES) {
          waitMs = 350
          continue
        }
        return pause('dialogue', `T${world.turn} 外交确认仍未消失，已暂停，避免重复提交。`)
      }
      if (dismissed.size >= MAX_EXIT_DIALOGUES) {
        return pause('dialogue', `T${world.turn} 连续外交确认达到上限，已暂停。`)
      }
      io.report(world.turn, 'executing', `正在自动关闭外交确认弹窗（${dlg.type}）...`)
      const result = await io.dismissExit(world, dlg)
      if (result.terminalObservation) {
        const terminal = result.terminalObservation
        if (!sameGame(world, terminal.world)) return pause('session', '外交操作期间实机对局已切换。')
        return { kind: 'ready', snapshot: terminal }
      }
      if (result.status === 'blocked' && refreshes++ < MAX_REFRESHES) {
        waitMs = 350
        continue
      }
      if (result.status !== 'confirmed') return pause('dialogue', result.verificationSummary)
      dismissed.add(key)
      waitMs = 0
      continue
    }

    const needsResponse = dlg?.choices?.length || world.diplomacyDetails?.some(d => d.incoming_deal)
    if (world.active || needsResponse) {
      if (world.turn === input.previousTurn && input.stalledCycles >= MAX_STALLED_CYCLES) {
        return pause('stalled', `T${world.turn} 连续 ${input.stalledCycles} 次未推进回合，已自动暂停避免死循环。`)
      }
      return { kind: 'ready', snapshot: obs }
    }
    if (polls >= (input.opponentPolls ?? MAX_OPPONENT_POLLS)) {
      return pause('timeout', `T${world.turn} 等待对手回合超时，阻塞项 ${world.blocker}，已暂停。`)
    }
    if (polls++ === 0) io.report(world.turn, 'observing', `T${world.turn} 等待对手回合或外交回应...`)
    else if (io.settle && polls % 4 === 1) await io.settle(world).catch(() => {})
    waitMs = 1500
  }
  return pause('requested', '已响应暂停请求')
}

/** A finished flag stops play immediately. Only a verified outcome counts as completion. */
export async function verifyTerminal(first: Snapshot, io: Reader) {
  if (!first.world.finished) throw new Error('不能结算仍在进行的对局')
  let snapshot = first
  for (let attempt = 0; attempt < MAX_REFRESHES && !gameOutcome(snapshot.world.terminal); attempt++) {
    if (io.paused()) break
    await (io.wait ?? delay)(350)
    if (io.paused()) break
    const next = await io.capture({ maxAttempts: 1, snapshotRecoveryWaitMs: 0 })
    if (!next.ok) continue
    if (!sameGame(first.world, next.world) || next.world.turn !== first.world.turn || !next.world.finished) break
    await io.persist(next.world)
    snapshot = next
  }
  return { snapshot, outcome: gameOutcome(snapshot.world.terminal) }
}
