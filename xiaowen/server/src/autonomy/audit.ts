import { pool } from '../db.js'
import type { WorldState } from '../domain/world.js'
import { baseline, type Result } from './model.js'
import { initialMemory, updateStrategy, candidates, type Objective, type Choice } from './policy.js'
import { analyze, type Trace } from './review.js'

const details = (c: Choice | undefined) => (c ? { action: c.code, args: c.args } : null)

// Follow the observations and executed actions from the original trajectory. The
// baseline's suggestions neither advance the game nor become training evidence.
export async function auditGame(id: string) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const game = (
      await db.query<{ goal: Objective; result: Result; reason: string; recovered: number; world: WorldState }>(
        `SELECT c.config->>'goal' goal,g.result,g.reason,g.recovered,
      (SELECT world_json FROM observations WHERE match_id=g.id ORDER BY observed_at DESC LIMIT 1) world
      FROM autonomy_games g JOIN autonomy_campaigns c ON c.id=g.campaign
      WHERE g.id=$1 AND g.role IN ('train','play') AND g.ended_at IS NOT NULL`,
        [id],
      )
    ).rows[0]
    if (!game?.world) throw new Error('需要已有结束记录和观测的自主开发局或练习局，不能使用评测数据')
    const history: Trace[] = []
    const changes: { turn: number; previous: ReturnType<typeof details>; proposed: ReturnType<typeof details> }[] =
      []
    let memory = initialMemory()
    let session: string | undefined
    let missing = 0,
      changed = 0
    await db.query(
      `DECLARE decisions NO SCROLL CURSOR FOR
      SELECT d.turn,d.selected,d.choices,d.context,d.receipt,o.world_json AS world
      FROM autonomy_decisions d LEFT JOIN observations o ON o.id=d.observation_id AND o.match_id=d.game_id
      WHERE d.game_id=$1 ORDER BY d.created_at,d.id`,
      [id],
    )
    for (;;) {
      const { rows } = await db.query<Trace & { world: WorldState | null }>('FETCH 64 FROM decisions')
      if (!rows.length) break
      for (const { world, ...item } of rows) {
        history.push(item)
        if (!world || world.turn !== item.turn) {
          missing++
          session = undefined
          continue
        }
        if (session !== world.session) memory = initialMemory()
        session = world.session
        updateStrategy(world, memory, game.goal)
        const top = candidates(world, memory, baseline)[0]
        if (top?.key !== item.selected.key) {
          changed++
          if (changes.length < 30)
            changes.push({ turn: item.turn, previous: details(item.selected), proposed: details(top) })
        }
        if (
          item.receipt?.status !== 'waiting' &&
          !(item.selected.code === 'send_envoy' && item.receipt?.status === 'confirmed')
        )
          memory.tried.push(item.selected.key)
        if (
          item.receipt?.status === 'confirmed' &&
          ['open_diplomacy', 'propose_exchange'].includes(item.selected.code)
        )
          memory.contacts = { ...memory.contacts, [String(item.selected.args.target_player)]: item.turn + 10 }
      }
    }
    if (!history.length) throw new Error('该局没有可以复盘的决定')
    const analysis = analyze(history, { ...game, final: { world: game.world } })
    return { id, checked: history.length - missing, missing, changed, changes, analysis }
  } finally {
    try {
      await db.query('ROLLBACK')
    } finally {
      db.release()
    }
  }
}
