import { createHash, randomBytes } from 'node:crypto'
import { unitHasOngoingOrder, unitAwaitingOrder } from '../domain/unitActivity.js'
import type { WorldState } from '../domain/world.js'
import { observeTurn, verifyTerminal, type Snapshot } from '../agent/turnController.js'
import { strategies, type StrategyTrace } from './strategy.js'
import { coordinate } from './planning.js'
import {
  trainable,
  candidates,
  initialMemory,
  updateStrategy,
  type Choice,
  type Memory,
  type Objective,
} from './policy.js'
import { branchWindow, identicalFeatures, type Model, type Performance, type Result } from './model.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { evaluateActionEvidence, type ExecuteActionOutcome } from '../execution/executor.js'

export type Checkpoint = {
  slot: string
  identity: string
  turn: number
  digest: string
  memory: Memory
}
export interface Branch {
  checkpoint: Checkpoint
  choices: [Choice, Choice]
  short?: Performance
  horizon?: Performance
  verified: boolean
}
export type Focus = 'defence' | 'expansion' | 'science' | 'industry' | 'culture' | 'gold' | 'open'
export interface Continuation {
  digest: string
  identity: string
  session: string
  memory: Memory
  deadline: number
  model: string
  recovered: number
  actions: number
  stalled: number
  turn: number
}
export interface GameOptions {
  resume?: Continuation
  stopBeforeTurn?: number
  trainingAction?: string
  targetAction?: string
  focus?: Focus
  model: Model
  goal: Objective
  deadline: number
  trainAt?: number
  alternative?: Branch
  start?: Checkpoint
  useAdvisor: boolean
  saveEvery: number
  maxRecoveries: number
}
export interface GameEnd {
  result: Result
  final: Snapshot
  recovered: number
  reason: string
  branch?: Branch
}
export interface GameIO extends ParametersForObservation {
  late?: (receipt: ExecuteActionOutcome) => Promise<void>
  boundary?: (value: Continuation | null) => Promise<void>
  save: (point: Checkpoint, kind: 'backup' | 'branch' | 'opening') => Promise<void>
  recover: (point: Checkpoint) => Promise<Snapshot>
  advise: (w: WorldState, memory: Memory) => Promise<Objective | null>
  act: (
    snap: Snapshot,
    choices: Choice[],
    selected: Choice,
    m: Memory,
    strategy?: StrategyTrace,
  ) => Promise<ExecuteActionOutcome>
  cancelled: () => boolean
}
type ParametersForObservation = Parameters<typeof observeTurn>[1]

export function signature(world: WorldState) {
  const w = world
  const byId = <T extends { id: number }>(rows: T[]) => rows.sort((a, b) => a.id - b.id)
  return createHash('sha256')
    .update(
      JSON.stringify([
        w.host,
        w.player,
        w.turn,
        w.ruleset,
        w.matchMeta?.leader_type,
        w.matchMeta?.difficulty_type,
        w.matchMeta?.game_speed_type,
        w.matchMeta?.map_script,
        w.matchMeta?.map_size_type,
        (w.gameModes ?? []).map((g) => g.id).sort(),
        w.economy?.government,
        w.economy?.envoys_available,
        w.readyUnit,
        w.canEnd,
        w.dialogue?.id,
        w.dialogue?.serial,
        (w.diplomacyDetails ?? []).map((d) => [d.player_id, d.is_friend, d.pending_deal, d.incoming_deal]).sort(),
        w.metCivs.map((d) => [d.player_id, d.at_war]).sort(),
        Object.entries(w.luxuryResources ?? {}).sort(),
        Object.entries(w.strategicResources ?? {})
          .map(([id, v]) => [id, v.amount, v.per_turn])
          .sort(),
        w.governors?.points_available,
        w.trade?.used,
        w.dedications?.remaining,
        w.active,
        w.finished,
        w.blocker,
        w.research,
        w.civic,
        w.policies,
        w.economy?.gold,
        w.economy?.faith,
        w.techCount,
        w.civicCount,
        byId(Object.values(w.cities)).map((c) => [
          c.id,
          c.x,
          c.y,
          c.population,
          c.productionType,
          c.production_progress,
        ]),
        byId(Object.values(w.units)).map((u) => [u.id, u.type, u.x, u.y, u.moves, u.damage, u.activity]),
      ]),
    )
    .digest('hex')
}
// The final frame of a confirmed move may arrive after its coordinate. Only
// the moved unit's activity and remaining movement may settle at this point.
export function movementSettled(expected: WorldState, actual: WorldState, move?: Choice) {
  if (move?.code !== 'move_unit' || expected.session !== actual.session) return false
  const id = String(move.args.unit_id)
  const from = expected.units[id],
    to = actual.units[id]
  if (
    !from ||
    !to ||
    !unitHasOngoingOrder(from.activity, from.autoExplore) ||
    !unitAwaitingOrder(to.activity, to.autoExplore) ||
    from.x !== move.args.x ||
    from.y !== move.args.y ||
    to.moves > from.moves
  )
    return false
  return (
    signature({
      ...expected,
      units: { ...expected.units, [id]: { ...from, activity: to.activity, moves: to.moves } },
    }) === signature(actual)
  )
}

export function checkpoint(snap: Snapshot, memory: Memory): Checkpoint {
  const identity = snap.rawState.game.save_identity
  if (!identity) throw new Error('缺少可核验的存档标识')
  return {
    slot: 'XW_' + randomBytes(12).toString('hex'),
    identity,
    turn: snap.world.turn,
    digest: signature(snap.world),
    memory: structuredClone(memory),
  }
}
export function validateRestore(snap: Snapshot, point: Checkpoint) {
  if (snap.rawState.game.save_identity !== point.identity || signature(snap.world) !== point.digest) {
    throw new Error('恢复存档与原局面不一致，停止执行')
  }
}
export function performanceAt(w: WorldState, result: Performance['result']): Performance {
  const cities = Object.values(w.cities)
  return {
    result,
    turn: w.turn,
    cities: cities.length,
    population: cities.reduce((n, c) => n + c.population, 0),
    production: cities.reduce((n, c) => n + c.productionYield, 0),
    science: w.economy?.science_per_turn ?? 0,
    culture: w.economy?.culture_per_turn ?? 0,
    military: w.militaryStrength ?? 0,
  }
}
function diagnosis(w: WorldState) {
  if (!Object.keys(w.cities).length || w.terminal?.eliminated)
    return w.turn <= 100 ? '早期被淘汰' : '失去城市或被淘汰'
  if (Object.keys(w.cities).length < 3 && w.turn >= 100) return '战败时城市不足三座'
  return '对手先达成胜利 · ' + (w.terminal?.victory_type || '未知路线')
}

export async function play(initial: Snapshot, options: GameOptions, io: GameIO): Promise<GameEnd> {
  let current = initial
  let backup = options.start ?? options.alternative?.checkpoint
  if (backup && !options.resume) validateRestore(initial, backup)
  const resume = options.resume
  if (
    resume &&
    (resume.identity !== initial.rawState.game.save_identity ||
      resume.session !== initial.world.session ||
      resume.digest !== signature(initial.world) ||
      resume.turn !== initial.world.turn ||
      resume.model !== options.model.version ||
      resume.deadline !== options.deadline ||
      resume.recovered >= options.maxRecoveries)
  )
    throw new Error('服务恢复时局面、版本或预算已变化，拒绝重放')
  let memory = structuredClone(resume?.memory ?? backup?.memory ?? initialMemory())
  const identity = initial.rawState.game.save_identity
  let recovered = resume ? resume.recovered + 1 : 0
  let branch: Branch | undefined = options.alternative && {
    ...options.alternative,
    verified: false,
    horizon: undefined,
    short: undefined,
  }
  const series: Performance[] = []
  let firstChoice = Boolean(options.alternative)
  let override: string | undefined
  let pending = true
  let actions = resume?.actions ?? 0
  let stalled = resume?.stalled ?? 0
  let seenTurn = current.world.turn
  let lastSaved = backup?.turn ?? 0
  let blockedPolls = 0
  let lastSignature = ''
  let expected: WorldState | undefined
  let confirmedMove: Choice | undefined
  const stop = (result: Result, reason: string): GameEnd => ({ result, reason, final: current, recovered, branch })
  const timedOut = () => Date.now() >= options.deadline
  const interrupted = () => io.cancelled() || timedOut()
  // Store enough to continue after a process crash without granting permission to replay a write.
  const safePoint = async (world: WorldState) => {
    if (
      !io.boundary ||
      !identity ||
      !world.active ||
      world.finished ||
      world.dialogue ||
      firstChoice ||
      interrupted() ||
      recovered >= options.maxRecoveries
    )
      return
    await io.boundary({
      digest: signature(world),
      session: world.session,
      turn: world.turn,
      identity,
      deadline: options.deadline,
      model: options.model.version,
      memory,
      recovered,
      actions: world.turn === seenTurn ? actions : 0,
      stalled: world.turn === seenTurn ? stalled : 0,
    })
  }
  const reader = {
    ...io,
    paused: interrupted,
    dismissExit: async (...args: Parameters<GameIO['dismissExit']>) => {
      await io.boundary?.(null)
      return io.dismissExit(...args)
    },
    capture: async (params: Parameters<GameIO['capture']>[0]) => {
      if (pending) {
        pending = false
        return current
      }
      const next = await io.capture(params)
      if (
        next.ok &&
        (next.world.player !== initial.world.player ||
          next.world.host !== initial.world.host ||
          next.rawState.game.save_identity !== identity ||
          next.world.turn < current.world.turn)
      ) {
        throw new Error('对局、玩家或回合意外变化')
      }
      // A pause can arrive while persisting a new turn, before observeTurn returns it.
      if (next.ok && next.world.session === current.world.session) current = next
      return next
    },
  }
  for (;;) {
    if (interrupted())
      return stop(io.cancelled() ? 'intervened' : 'incomplete', io.cancelled() ? '手动停止' : '超出时间预算')
    const observed = await observeTurn(
      {
        session: current.world.session,
        previousTurn: seenTurn,
        stalledCycles: stalled,
        mode: 'auto',
        stopTurn: options.stopBeforeTurn ?? null,
        opponentPolls: 120,
      },
      reader,
    )
    if (observed.kind === 'paused') {
      if (observed.reason === 'requested')
        return stop(io.cancelled() ? 'intervened' : 'incomplete', observed.message)
      if (observed.reason === 'observation' && backup && !interrupted() && recovered < options.maxRecoveries) {
        await io.boundary?.(null)
        const restored = await io.recover(backup)
        validateRestore(restored, backup)
        current = restored
        memory = structuredClone(backup.memory)
        recovered++
        if (branch) branch.verified = false // a recovery must never create a causal training label
        actions = stalled = 0
        pending = true
        seenTurn = restored.world.turn
        lastSignature = ''
        expected = undefined
        continue
      }
      return stop(observed.reason === 'session' ? 'intervened' : 'incomplete', observed.message)
    }
    current = observed.snapshot
    const w = current.world
    if (w.finished) {
      const verified = await verifyTerminal(current, reader)
      current = verified.snapshot
      if (io.cancelled()) return stop('intervened', '手动停止')
      if (!verified.outcome) return stop('unverified', '游戏已结束，胜负证据不足')
      return stop(verified.outcome, verified.outcome === 'won' ? '胜利' : diagnosis(current.world))
    }
    if (options.stopBeforeTurn != null && w.turn >= options.stopBeforeTurn) {
      return stop('practice', `已按练习预算停在 T${w.turn}，未提交该回合操作`)
    }
    // Only compare stable own-turn states. Diplomacy and opponent turns may change asynchronously.
    if (
      expected?.active &&
      w.active &&
      !expected.dialogue &&
      !w.dialogue &&
      expected.turn === w.turn &&
      expected.blocker === w.blocker &&
      signature(expected) !== signature(w) &&
      !movementSettled(expected, w, confirmedMove)
    ) {
      return stop('intervened', '两次操作之间局面意外变化')
    }
    if (w.turn !== seenTurn) {
      seenTurn = w.turn
      actions = stalled = 0
    }
    await safePoint(w)
    if (++actions > 256) return stop('incomplete', '单回合动作预算耗尽')
    if (
      branch &&
      !branch.horizon &&
      w.active &&
      w.turn > branch.checkpoint.turn &&
      w.turn <= branch.checkpoint.turn + 40 &&
      !w.dialogue &&
      series.at(-1)?.turn !== w.turn &&
      w.economy?.science_per_turn != null &&
      w.economy.culture_per_turn != null &&
      Object.values(w.cities).every((c) => c.productionObserved !== false) &&
      w.militaryStrength != null
    ) {
      series.push(performanceAt(w, 'horizon'))
      const elapsed = w.turn - branch.checkpoint.turn
      if (elapsed === 20) branch.short = branchWindow(series, branch.checkpoint.turn, 20)
      if (elapsed === 40) branch.horizon = branchWindow(series, branch.checkpoint.turn, 40)
    }
    const review = updateStrategy(w, memory, options.goal)
    if (review && options.useAdvisor && !memory.alarm && !w.dialogue && !interrupted()) {
      const goal = await io.advise(w, memory).catch(() => null)
      if (goal) {
        memory.goal = goal
        coordinate(w, memory)
      }
    }
    if (
      w.active &&
      !w.dialogue &&
      options.saveEvery > 0 &&
      !interrupted() &&
      (lastSaved === 0 || w.turn - lastSaved >= options.saveEvery)
    ) {
      const point = checkpoint(current, memory)
      await io.save(point, 'backup')
      backup = point
      lastSaved = w.turn
      actions--
      expected = undefined
      continue
    }
    const orders = candidates(w, memory, options.model)
    const trainStrategy =
      options.trainAt != null && !branch && w.turn >= options.trainAt && options.trainingAction === 'strategy'
    const restoringStrategy = firstChoice && branch?.choices[0].code === 'strategy'
    const plans = strategies(w, memory, orders, options.model)
    const consider = plans.length > 0 && (trainStrategy || restoringStrategy || !!options.model.heads?.strategy)
    const list = consider ? plans.map((p) => p.choice) : orders
    const top = list[0]
    if (
      !top &&
      /^ENDTURN_BLOCKING_(GOVERNOR|PRODUCTION|RESEARCH|CIVIC|POLICY|COMMEMORATION|PANTHEON|UNITS|GREAT_PERSON|WORLD_CONGRESS)/i.test(
        w.blocker,
      ) &&
      blockedPolls++ < 15
    ) {
      io.report(w.turn, 'observing', `等待游戏同步强制选择 · ${w.blocker}`)
      await (io.wait ?? sleep)(Math.min(2400, 400 * blockedPolls))
      continue
    }
    if (!top)
      return stop(
        'incomplete',
        `没有可核验操作 · ${w.blocker} · ${w.dialogue?.type ?? w.readyUnit ?? '无待命单位'}`,
      )
    blockedPolls = 0
    if (firstChoice && branch) {
      // A matching save alone is insufficient if available choices or their inputs changed.
      if (
        top.key !== branch.choices[0].key ||
        !branch.choices.every((c) =>
          list.some(
            (v) =>
              v.key === c.key &&
              v.priority === c.priority &&
              v.task === c.task &&
              v.prior === c.prior &&
              identicalFeatures(v.x, c.x),
          ),
        )
      ) {
        return stop('incomplete', '分支恢复后首选、备选或决策特征不一致')
      }
      override = branch.choices[1].key
      firstChoice = false
    } else if (
      options.trainAt != null &&
      !branch &&
      w.active &&
      w.turn >= options.trainAt &&
      !w.dialogue &&
      (!options.trainingAction || top.code === options.trainingAction) &&
      trainable.has(top.code) &&
      (!options.targetAction || options.targetAction === top.code || w.turn >= options.trainAt + 15) &&
      Object.keys(top.x).length
    ) {
      const focus = options.focus
      const next = list.find(
        (v) =>
          v.task === top.task &&
          v.code === top.code &&
          v.priority === top.priority &&
          !identicalFeatures(v.x, top.x) &&
          (!focus ||
            focus === 'open' ||
            w.turn >= options.trainAt! + 15 ||
            (v.x[focus] ?? 0) !== (top.x[focus] ?? 0)),
      )
      if (next && !interrupted()) {
        const point = checkpoint(current, memory)
        await io.save(point, 'branch')
        branch = { checkpoint: point, choices: [top, next], verified: false }
        override = top.key
      }
    }
    const decision = override ? list.find((v) => v.key === override) : top
    if (!decision || decision.priority !== top.priority || decision.task !== top.task)
      return stop('incomplete', '分支选项已失效')
    if (interrupted()) continue
    await io.boundary?.(null)
    if (interrupted()) continue
    const plan = consider ? plans.find((p) => p.choice.key === decision.key) : undefined
    const selected = plan?.order ?? decision
    if (selected.code === 'strategy') throw new Error('阶段计划无法匹配当前游戏动作')
    const strategy = plans.length
      ? { selected: plan?.choice ?? plans[0].choice, choices: plans.map((p) => p.choice) }
      : undefined
    let receipt = await io.act(current, orders, selected, memory, strategy)
    // Mandatory choices may clear their blocker before the engine publishes the selected item.
    // Keep the continuation invalid until the exact submitted operation is settled.
    if (
      receipt.status === 'unverified' &&
      !receipt.terminalObservation &&
      !receipt.evidence.queued &&
      [
        'move_unit',
        'appoint_governor',
        'assign_governor',
        'promote_governor',
        'set_production',
        'research',
        'civic',
        'set_policy_slot',
        'found_city',
        'build_improvement',
        'choose_dedication',
        'choose_pantheon',
      ].includes(selected.code)
    ) {
      for (let n = 1; n <= 18 && !interrupted(); n++) {
        io.report(w.turn, 'observing', `等待已提交的 ${selected.code} 生效，暂不发送新指令`)
        await (io.wait ?? sleep)(Math.min(2400, n * 500))
        if (interrupted()) break
        const late = await reader.capture({ maxAttempts: 1, snapshotRecoveryWaitMs: 0 })
        if (!late.ok) continue
        if (late.world.session !== w.session || late.world.turn !== w.turn)
          return stop('intervened', '等待动作结算时会话或回合变化')
        if (late.world.finished) {
          receipt.terminalObservation = late
          break
        }
        const evidence = evaluateActionEvidence(selected.code, selected.args, w, late.world, true)
        if (evidence.playerOverrideDetected) return stop('intervened', evidence.summary)
        if (evidence.status !== 'confirmed' && !evidence.evidence.queued) continue
        await io.persist(late.world)
        const status = evidence.status === 'confirmed' ? 'confirmed' : 'unverified'
        receipt = {
          ...receipt,
          status,
          afterWorld: late.world,
          verificationStatus: status,
          verificationSummary: '延迟核实 · ' + evidence.summary,
          evidence: evidence.evidence,
        }
        await io.late?.(receipt)
        break
      }
      if (
        !interrupted() &&
        !receipt.terminalObservation &&
        receipt.status !== 'confirmed' &&
        !receipt.evidence.queued
      )
        return stop('incomplete', '等待动作结算超时，停止重复下单 · ' + receipt.verificationSummary)
    }
    if (plan && receipt.status === 'confirmed') {
      memory.program = plan.program
      memory.programReview = w.turn + 16
    }
    if (override && branch) {
      branch.verified =
        receipt.status === 'confirmed' &&
        (selected.code !== 'move_unit' || receipt.evidence.reached_exact === true)
      override = undefined
    }
    if (receipt.playerOverrideDetected) return stop('intervened', receipt.verificationSummary)
    if (receipt.terminalObservation) {
      if (
        receipt.terminalObservation.rawState.game.save_identity !== identity ||
        receipt.terminalObservation.world.player !== w.player ||
        receipt.terminalObservation.world.host !== w.host ||
        receipt.terminalObservation.world.session !== w.session ||
        receipt.terminalObservation.world.turn < w.turn
      ) {
        return stop('intervened', '终局与当前对局不一致')
      }
      current = receipt.terminalObservation
      pending = true
      continue
    }
    // Use the exact verified end-turn snapshot for reporting if the controller
    // stops here. The next decision still requires a fresh observation.
    const advanced = receipt.advancedObservation
    if (advanced && selected.code === 'end_turn' && receipt.status === 'confirmed') {
      if (
        advanced.rawState.game.save_identity !== identity ||
        advanced.world.session !== w.session ||
        advanced.world.player !== w.player ||
        advanced.world.host !== w.host ||
        advanced.world.turn <= w.turn
      )
        return stop('intervened', '回合结算与当前对局不一致')
      current = advanced
    }
    const preflight =
      receipt.status === 'blocked' &&
      receipt.submitStatus === 'blocked' &&
      receipt.beforeWorld?.session === w.session &&
      receipt.beforeWorld.turn === w.turn
    confirmedMove = receipt.status === 'confirmed' && selected.code === 'move_unit' ? selected : undefined
    const waiting = selected.code === 'end_turn' && receipt.status === 'waiting'
    expected =
      receipt.status === 'confirmed' &&
      !['end_turn', 'respond_to_dialogue', 'respond_to_deal'].includes(selected.code)
        ? receipt.afterWorld
        : undefined
    if (
      waiting &&
      receipt.afterWorld?.active &&
      receipt.afterWorld.canEnd &&
      !receipt.afterWorld.dialogue &&
      signature(w) === signature(receipt.afterWorld)
    ) {
      return stop('incomplete', '结束回合已提交但局面未变化，停止重复请求')
    }
    if (receipt.shouldHaltRemaining && !preflight && !waiting)
      return stop('incomplete', receipt.verificationSummary)
    // Do not resubmit uncertain operations. A fresh observation selects another legal option.
    if (!waiting && !(selected.code === 'send_envoy' && receipt.status === 'confirmed'))
      memory.tried.push(selected.key)
    // A late purchase acknowledgement could spend the same budget twice via another choice.
    if (
      receipt.status === 'unverified' &&
      receipt.evidence.deal_outcome !== 'refused' &&
      ['purchase_item', 'purchase_plot', 'upgrade_unit', 'propose_exchange'].includes(selected.code)
    ) {
      return stop('incomplete', '资源支出或交易结果待核实，已停止后续操作 · ' + receipt.verificationSummary)
    }
    if (!preflight && ['open_diplomacy', 'propose_exchange'].includes(selected.code)) {
      memory.contacts = { ...memory.contacts, [String(selected.args.target_player)]: w.turn + 10 }
    }
    if (receipt.status === 'confirmed' && selected.code === 'move_unit') {
      const u = receipt.afterWorld?.units[String(selected.args.unit_id)]
      if (u) memory.visited.unshift(`${u.x}:${u.y}`)
    }
    const stamp = signature(w)
    const voting = selected.code === 'congress_vote' && receipt.submitStatus === 'submitted'
    stalled = stamp === lastSignature && !preflight && !voting && receipt.status !== 'confirmed' ? stalled + 1 : 0
    lastSignature = stamp
    if (receipt.status === 'confirmed' && receipt.afterWorld) await safePoint(receipt.afterWorld)
  }
}
