import { trackMove, type QueuedMove } from './tactics.js'
import { context, reviewGame } from './review.js'
import { randomUUID } from 'node:crypto'
import { pool, queryOne } from '../db.js'
import { broadcastMatchEvent, recordTurnSnapshot, updateRuntime } from '../agentGraph.js'
import { captureTrustedWorldState, persistObservation, type WorldState } from '../domain/world.js'
import type { Snapshot } from '../agent/turnController.js'
import { extractJsonObject, streamLocalChatCompletion } from '../agent/llmClient.js'
import { callMcpTool } from '../bridge/mcpClient.js'
import { executeVerifiedAction, extractPlannedBaseline } from '../execution/executor.js'
import { computeSpawnFingerprint, saveIdentityKey } from '../learning/experiments.js'
import type { Settings } from './settings.js'
import { objectives, type Objective } from './policy.js'
import { performanceAt, signature, type GameEnd, type GameIO } from './game.js'
import type { SessionAdapter } from './bridge.js'

export interface Scheduled {
  id: string
  campaign: string
  seq: number
  round: number
  seed: number
  role: 'train' | 'alternative' | 'control' | 'candidate' | 'play' | 'deity'
  stage?: 'noise' | 'screen' | 'full'
  version: string
}

export async function event(campaign: string, kind: string, data: unknown, game?: string) {
  await pool.query('INSERT INTO autonomy_events(campaign,game_id,kind,data) VALUES ($1,$2,$3,$4)', [
    campaign,
    game ?? null,
    kind,
    JSON.stringify(data),
  ])
}

export async function bindGame(g: Scheduled, s: Snapshot, c: Settings, paired: boolean) {
  const w = s.world
  const identity = saveIdentityKey(s.rawState.game.save_identity, w.player)
  if (!identity) throw new Error('存档标识格式错误')
  if (
    !paired &&
    c.source !== 'current' &&
    (await queryOne('SELECT 1 FROM autonomy_games WHERE identity=$1 LIMIT 1', [identity]))
  ) {
    throw new Error('该地图已用于此前对局，拒绝重复计入')
  }
  if (
    !paired &&
    c.mode !== 'play' &&
    (await queryOne('SELECT 1 FROM matches WHERE save_identity=$1 LIMIT 1', [identity]))
  ) {
    throw new Error('该存档已有历史记录，不能作为陌生地图')
  }
  const meta = w.matchMeta
  await pool.query(
    `INSERT INTO matches(id,title,leader,civilization,ruleset,status,current_turn,host_name,
      external_match_id,save_identity,spawn_fingerprint,difficulty,game_speed,map_type)
    VALUES($1,$2,$3,$4,$5,'ongoing',$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      g.id,
      `自主训练 · ${g.role} #${g.seq} · ${g.version}`,
      meta?.leader_name || c.leader,
      meta?.civilization_name || '实机文明',
      w.ruleset,
      w.turn,
      w.host,
      w.session,
      identity,
      computeSpawnFingerprint(w),
      meta?.difficulty_name || c.difficulty,
      meta?.game_speed_name || c.speed,
      meta?.map_name || c.map,
    ],
  )
  await pool.query(
    `INSERT INTO match_configs(match_id,action_mode,load_all_strategies,enable_long_term_plan,victory_goal)
    VALUES ($1,'auto',false,false,$2)`,
    [g.id, c.goal === 'culture' ? '文化胜利' : '科技胜利'],
  )
  await pool.query(`UPDATE autonomy_games SET identity=$2,turn=$3,difficulty=$4 WHERE id=$1`, [
    g.id,
    identity,
    w.turn,
    meta?.difficulty_type ?? '',
  ])
  await event(g.campaign, 'start', { seed: g.seed, version: g.version, identity, meta }, g.id)
  updateRuntime(g.id, {
    running: true,
    phase: 'observing',
    phaseDetail: '正在运行自主对局',
    actionMode: 'auto',
    turnNumber: w.turn,
  })
  return identity
}

async function advise(w: WorldState, goal: Objective): Promise<Objective | null> {
  const response = await streamLocalChatCompletion({
    maxTokens: 768,
    temperature: 0,
    callSite: 'autonomy.strategy',
    turnNumber: w.turn,
    messages: [
      {
        role: 'system',
        content:
          '根据文明 VI 的可见局面选择未来五回合的战略重点。仅返回 JSON {"goal":"science"}。可选 ' +
          objectives.join(', '),
      },
      {
        role: 'user',
        content: JSON.stringify({
          turn: w.turn,
          goal,
          cities: Object.values(w.cities).map((c) => [c.population, c.productionYield, c.productionType]),
          economy: w.economy,
          threats: w.visibleHostiles,
          progress: w.victoryProgress,
          units: Object.values(w.units).map((u) => u.type),
        }),
      },
    ],
  })
  const choice = extractJsonObject(response.content)?.goal as Objective
  return objectives.includes(choice) ? choice : null
}

export function liveIO(g: Scheduled, c: Settings, adapter: SessionAdapter, cancelled: () => boolean): GameIO {
  const id = g.id
  let turn = 0
  let session = ''
  let previousGoal = ''
  let waitingTurn: { id: string; requestId: string; session: string; turn: number } | undefined
  const pendingMoves = new Map<number, QueuedMove>()
  const wake = (phase: 'observing' | 'executing', detail: string, num: number) => {
    updateRuntime(id, { running: true, phase, turnNumber: num, phaseDetail: detail })
  }
  return {
    async boundary(value) {
      const result = await pool.query(
        `UPDATE autonomy_games g SET continuation=$2,recovered=COALESCE($3,recovered)
        FROM autonomy_campaigns c WHERE g.id=$1 AND g.result='running' AND c.id=g.campaign AND c.state='running'`,
        [id, value, value?.recovered ?? null],
      )
      if (!result.rowCount) throw new Error('对局已停止，拒绝提交')
      process.send?.({ type: 'progress' })
    },
    capture: captureTrustedWorldState,
    async late(receipt) {
      const queued = !!receipt.evidence.queued
      if (queued) {
        const unit = Number(receipt.evidence.unit_id)
        const [x, y] = receipt.evidence.target as number[]
        pendingMoves.set(unit, { id: receipt.stepId, session, turn, unit, x, y })
      }
      await pool.query(`UPDATE autonomy_decisions SET receipt=receipt||$2::jsonb WHERE id=$1 AND game_id=$3`, [
        receipt.stepId,
        {
          queued,
          status: queued ? 'queued' : receipt.status,
          summary: receipt.verificationSummary,
          after: receipt.afterWorld?.observationId,
          delayed: true,
        },
        id,
      ])
    },
    async persist(w) {
      await persistObservation(w, id)
      if (waitingTurn && (waitingTurn.session !== w.session || w.turn > waitingTurn.turn || w.finished)) {
        if (waitingTurn.session === w.session && w.turn > waitingTurn.turn) {
          await pool.query(`UPDATE autonomy_decisions SET receipt=receipt||$2::jsonb WHERE id=$1 AND game_id=$3`, [
            waitingTurn.id,
            {
              status: 'confirmed',
              delayed: true,
              resolvedTurn: w.turn,
              after: w.observationId,
              summary: `等待外交或对手结算后，已核实 T${waitingTurn.turn} → T${w.turn}`,
            },
            id,
          ])
        }
        waitingTurn = undefined
      }
      for (const [unit, move] of pendingMoves) {
        const result = trackMove(move, w)
        if (result === 'queued') continue
        const arrived = result === 'arrived'
        await pool.query(`UPDATE autonomy_decisions SET receipt=receipt||$2::jsonb WHERE id=$1`, [
          move.id,
          {
            status: arrived ? 'confirmed' : 'unverified',
            resolvedTurn: w.turn,
            after: w.observationId,
            summary: arrived
              ? `T${w.turn} 已核实排队移动抵达 (${move.x},${move.y})`
              : '排队移动未核实抵达，保留为未定',
          },
        ])
        pendingMoves.delete(unit)
      }
    },
    paused: cancelled,
    cancelled,
    report: (n, phase, msg) => wake(phase, msg, n),
    settle: async (w) => {
      if (!waitingTurn || waitingTurn.session !== w.session || waitingTurn.turn !== w.turn) return
      await callMcpTool('execute_game_action', {
        session: w.session,
        turn: w.turn,
        action: 'end_turn',
        parameters: {},
        request_id: waitingTurn.requestId,
        check_only: false,
        settle_only: true,
      })
    },
    dismissExit: (w, d) =>
      executeVerifiedAction({
        matchId: id,
        stepId: `exit-${d.id}-${d.serial}-${w.turn}-${id}`,
        actionCode: 'respond_to_dialogue',
        parameters: { dialogue_id: d.id, statement_serial: d.serial, choice: 'EXIT' },
        beforeGuard: (actual) =>
          !cancelled() &&
          actual.session === w.session &&
          actual.turn === w.turn &&
          actual.player === w.player &&
          !actual.finished &&
          actual.dialogue?.id === d.id &&
          actual.dialogue?.serial === d.serial &&
          actual.dialogue?.choices.length === 1 &&
          actual.dialogue.choices[0] === 'EXIT',
        expectedSession: w.session,
        expectedTurn: w.turn,
        host: w.host,
        actionMode: 'auto',
      }),
    async save(point, kind) {
      await adapter.save(point)
      if (kind !== 'branch')
        await pool.query(
          `UPDATE autonomy_games SET checkpoint=$2,
        opening=CASE WHEN $3='opening' THEN $2 ELSE opening END WHERE id=$1`,
          [id, point, kind],
        )
      await event(g.campaign, 'save', { kind, point }, id)
    },
    async recover(point) {
      await event(g.campaign, 'recover', { slot: point.slot, turn: point.turn }, id)
      return adapter.open(c, g.seed, point, true)
    },
    async advise(w, m) {
      const goal = await advise(w, m.goal)
      await event(g.campaign, 'strategy', { turn: w.turn, goal, previous: m.goal }, id)
      return goal
    },
    async act(s, choices, selected, m, strategy) {
      const w = s.world
      if (w.turn !== turn || w.session !== session) {
        if (turn > 0)
          await pool.query("UPDATE match_turns SET status='settled' WHERE match_id=$1 AND turn_number=$2", [
            id,
            turn,
          ])
        await recordTurnSnapshot(id, 'auto', s, null)
        await pool.query('UPDATE autonomy_games SET turn=$2 WHERE id=$1', [id, w.turn])
        turn = w.turn
        session = w.session
      }
      wake('executing', selected.task + ' · ' + selected.code, turn)
      if (previousGoal !== m.goal) {
        await event(
          g.campaign,
          'plan',
          {
            turn,
            goal: m.goal,
            alarm: m.alarm,
            rival: m.rival,
            review: m.review,
            tasks: m.tasks,
            plan: m.plan,
            intel: m.intel,
          },
          id,
        )
        previousGoal = m.goal
      }
      const key = randomUUID()
      const alternatives = choices.filter((a) => a.task === selected.task && a.priority === selected.priority)
      await pool.query(
        `INSERT INTO autonomy_decisions(id,game_id,turn,observation_id,goal,choices,selected,context)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          key,
          id,
          turn,
          w.observationId,
          m.goal,
          JSON.stringify(alternatives),
          selected,
          { ...context(w, m, selected), strategy },
        ],
      )
      if (cancelled()) throw new Error('已停止')
      const receipt = await executeVerifiedAction({
        matchId: id,
        stepId: key,
        actionCode: selected.code,
        parameters: selected.args,
        expectedSession: session,
        expectedTurn: turn,
        actionMode: 'auto',
        host: w.host,
        beforeGuard: (actual) => !cancelled() && signature(actual) === signature(w),
        plannedBaseline: extractPlannedBaseline(selected.code, selected.args, w),
      })
      if (selected.code === 'end_turn') {
        waitingTurn =
          receipt.status === 'waiting'
            ? { id: key, requestId: receipt.requestId, turn: w.turn, session: w.session }
            : undefined
      }
      const queued = selected.code === 'move_unit' && receipt.evidence.queued === true
      if (queued) {
        const unit = Number(selected.args.unit_id)
        pendingMoves.set(unit, {
          id: key,
          unit,
          session: w.session,
          turn: w.turn,
          x: Number(selected.args.x),
          y: Number(selected.args.y),
        })
      }
      const summary = {
        queued,
        initialStatus: receipt.status,
        status: queued ? 'queued' : receipt.status,
        summary: receipt.verificationSummary,
        request: receipt.requestId,
        before: receipt.beforeWorld?.observationId,
        after: receipt.afterWorld?.observationId,
        override: receipt.playerOverrideDetected,
      }
      await pool.query('UPDATE autonomy_decisions SET receipt=$2 WHERE id=$1', [key, summary])
      const item = {
        step_id: key,
        action_code: selected.code,
        action_label: selected.task,
        parameters: selected.args,
        execution_status: receipt.status,
        submit_status: receipt.submitStatus,
        verification_summary: receipt.verificationSummary,
        unit_id: selected.args.unit_id ?? -1,
        unit_name: selected.task,
        unit_type: '',
        coords: '',
        target: String(selected.args.item ?? ''),
        urgency: 'medium',
        reason: `${m.goal} · ${alternatives.length} 个候选 · ${selected.value.toFixed(2)}`,
      }
      await pool.query(
        `UPDATE match_turns SET unit_final_actions_json=unit_final_actions_json||$3::jsonb,
        status='in_progress',unit_action_count=unit_action_count+1,summary=$4 WHERE match_id=$1 AND turn_number=$2`,
        [id, turn, JSON.stringify([item]), selected.task + ' · ' + receipt.verificationSummary],
      )
      broadcastMatchEvent(id, 'turn_updated', { turnNumber: turn })
      return receipt
    },
  }
}

export async function endGame(g: Scheduled, end: GameEnd) {
  const w = end.final.world
  const ok = end.result === 'lost' || end.result === 'won'
  const diagnosis = await reviewGame(g.id, end)
  const reason = end.result === 'won' ? '胜利' : end.reason
  const status = ok || end.result === 'practice' ? 'settled' : 'unresolved'
  await recordTurnSnapshot(g.id, 'auto', end.final, null, w.finished ? { status, result: reason } : undefined)
  await pool.query(`UPDATE match_turns SET status=$2,summary=$3 WHERE match_id=$1 AND turn_number=$4`, [
    g.id,
    status,
    reason,
    w.turn,
  ])
  await pool.query(
    `UPDATE autonomy_games SET continuation=NULL,result=$2,turn=$3,reason=$4,recovered=$5,ending=$6,metrics=$7,diagnosis=$8,ended_at=now()
    WHERE id=$1`,
    [g.id, end.result, w.turn, reason, end.recovered, w.terminal ?? null, performanceAt(w, end.result), diagnosis],
  )
  updateRuntime(g.id, {
    running: false,
    phase: ok ? 'finished' : 'paused',
    paused: !ok,
    phaseDetail: reason,
    lastError: ok || end.result === 'practice' ? '' : reason,
    turnNumber: w.turn,
  })
}
