import { callGameSession } from '../bridge/mcpClient.js'
import { setTimeout as delay } from 'node:timers/promises'
import { captureTrustedWorldState } from '../domain/world.js'
import type { Snapshot } from '../agent/turnController.js'
import type { Checkpoint } from './game.js'
import type { Settings } from './settings.js'

type Operation =
  | { op: 'open'; seed: number; difficulty: string; speed: string; size: string; leader: string; map: string }
  | { op: 'load' | 'resume'; slot: string }
  | { op: 'menu'; identity: string; turn: number }
  | { op: 'save'; identity: string; turn: number; slot: string }
  | { op: 'activate' }

async function lifecycle(payload: Operation) {
  const { status } = await callGameSession(payload)
  if (!status) throw new Error('游戏桥接服务未确认操作')
  return status
}

export interface SessionAdapter {
  open: (cfg: Settings, seed: number, point?: Checkpoint, recovery?: boolean) => Promise<Snapshot>
  close: (snapshot: Snapshot) => Promise<void>
  save: (point: Checkpoint) => Promise<void>
}

export function liveAdapter(stopped: () => boolean): SessionAdapter {
  function ensureRunning() {
    if (stopped()) throw new Error('已停止')
  }
  return {
    async open(cfg, seed, point, recovery = false) {
      ensureRunning()
      const attached = cfg.source === 'current' && !point
      if (point) await lifecycle({ op: recovery ? 'resume' : 'load', slot: point.slot })
      else if (!attached)
        await lifecycle({
          op: 'open',
          seed,
          difficulty: cfg.difficulty,
          size: cfg.size,
          speed: cfg.speed,
          leader: cfg.leader,
          map: cfg.map,
        })
      const deadline = Date.now() + (attached ? 15000 : 180000)
      let error = '未收到游戏状态'
      while (Date.now() < deadline) {
        ensureRunning()
        if (!attached) {
          const state = await lifecycle({ op: 'activate' }).catch((e) => {
            error = String(e)
            return 'waiting'
          })
          if (state !== 'ready') {
            await delay(1100)
            continue
          }
        }
        ensureRunning()
        const snap = await captureTrustedWorldState({ maxAttempts: 1, snapshotRecoveryWaitMs: 0 })
        if (snap.ok) {
          if (snap.world.finished || !snap.rawState.game.save_identity) throw new Error('游戏已结束或缺少存档标识')
          if (point && point.identity !== snap.rawState.game.save_identity) throw new Error('读入的存档身份不匹配')
          return snap
        }
        error = snap.detail
        await delay(1100)
      }
      throw new Error('无法接入实机 · ' + error.slice(0, 200))
    },
    async close(snap) {
      ensureRunning()
      const identity = snap.rawState.game.save_identity
      if (!identity || !snap.world.finished) throw new Error('拒绝离开未结束或不属于本批次的游戏')
      await lifecycle({ op: 'menu', identity, turn: snap.world.turn })
      await delay(4000)
      const deadline = Date.now() + 25000
      while (Date.now() < deadline) {
        ensureRunning()
        try {
          const state = await lifecycle({ op: 'activate' })
          if (state === 'waiting') return
        } catch {
          // Scene teardown may temporarily drop FireTuner or report a transition error.
        }
        await delay(1500)
      }
    },
    async save(point) {
      ensureRunning()
      const status = await lifecycle({ op: 'save', identity: point.identity, turn: point.turn, slot: point.slot })
      if (status !== 'saved') throw new Error('存档写入未核实')
    },
  }
}
