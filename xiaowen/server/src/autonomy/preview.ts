import { randomUUID } from 'node:crypto'
import { fetchLiveSnapshot, callMcpTool } from '../bridge/mcpClient.js'
import { buildWorldStateFromBridge } from '../domain/world.js'
import { baseline } from './model.js'
import { initialMemory, updateStrategy, candidates, type Objective } from './policy.js'

// No save, session operations, prompts, learning writes, or game submissions.
export async function preview(goal: Objective) {
  const { state, inspect } = await fetchLiveSnapshot()
  const snap = buildWorldStateFromBridge(state, inspect)
  if (!snap.ok) throw new Error(snap.detail)
  const w = snap.world
  const memory = initialMemory()
  updateStrategy(w, memory, goal)
  const list = candidates(w, memory, baseline)
  const action = list[0]
  const result = action
    ? await callMcpTool<{ status: string; detail?: string }>('execute_game_action', {
        turn: w.turn,
        session: w.session,
        action: action.code,
        parameters: action.args,
        request_id: 'preview-' + randomUUID(),
        check_only: true,
      })
    : undefined
  return {
    turn: w.turn,
    leader: w.matchMeta?.leader_name,
    blocker: w.blocker,
    finished: w.finished,
    goal: memory.goal,
    action: action?.code,
    parameters: action?.args,
    count: list.length,
    ready: result?.status === 'ready',
    detail: result?.detail,
  }
}
