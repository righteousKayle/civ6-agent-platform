import { createHash } from 'node:crypto'
import { modelIdentity } from '../learning/experimentProtocol.js'
import type { Snapshot } from '../agent/turnController.js'
import { objectives, trainable } from './policy.js'

export const release = 'autonomy-3'
const modes = ['play', 'train', 'compare', 'cycle', 'deity'] as const
const difficulties = ['SETTLER', 'CHIEFTAIN', 'WARLORD', 'PRINCE', 'KING', 'EMPEROR', 'IMMORTAL', 'DEITY'].map(
  (d) => 'DIFFICULTY_' + d,
)
const oneOf = <T extends string>(v: unknown, values: readonly T[], name: string): T => {
  if (!values.includes(v as T)) throw new Error('无效参数 · ' + name)
  return v as T
}
function count(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${name} 范围为 ${min} 至 ${max}`)
  return value
}
export function settings(raw: Record<string, unknown>) {
  const mode = oneOf(raw.mode, modes, '运行方式')
  const source = oneOf(raw.source ?? 'new', ['current', 'new'] as const, '开局方式')
  const leader = String(raw.leader ?? 'RANDOM')
  if (!/^(RANDOM|LEADER_[A-Z0-9_]{1,60})$/.test(leader)) throw new Error('领袖代码无效')
  const games = count(raw.games ?? 1, 1, 100, '对局数')
  if (source === 'current' && (mode !== 'play' || games !== 1)) throw new Error('当前对局只支持单局运行')
  const challenge = mode === 'compare' ? String(raw.challenge ?? '') : ''
  if (challenge && !/^rank-[0-9a-f]{20}$/.test(challenge)) throw new Error('无效的挑战模型')
  const cfg = {
    mode,
    challenge,
    source,
    leader,
    practiceTurns: source === 'current' ? count(raw.practiceTurns ?? 0, 0, 100, '练习回合数') : 0,
    games: mode === 'deity' ? 60 : games,
    pairs: count(raw.pairs ?? 8, 6, 100, '验证图数'),
    trainingAction:
      mode === 'cycle' || mode === 'train' ? oneOf(raw.trainingAction ?? '', ['', ...trainable], '采集动作') : '',
    training: count(raw.training ?? 8, 4, 100, '训练图数'),
    rounds: mode === 'cycle' ? count(raw.rounds ?? 1, 1, 10, '迭代次数') : 1,
    difficulty:
      mode === 'deity' ? 'DIFFICULTY_DEITY' : oneOf(raw.difficulty ?? 'DIFFICULTY_PRINCE', difficulties, '难度'),
    map: oneOf(
      raw.map ?? 'Continents.lua',
      ['Continents.lua', 'Pangaea.lua', 'Archipelago.lua', 'Fractal.lua', 'Island_Plates.lua', 'Lakes.lua'],
      '地图',
    ),
    size: oneOf(
      raw.size ?? 'MAPSIZE_STANDARD',
      ['DUEL', 'TINY', 'SMALL', 'STANDARD', 'LARGE', 'HUGE'].map((d) => 'MAPSIZE_' + d),
      '地图大小',
    ),
    speed: oneOf(
      raw.speed ?? 'GAMESPEED_STANDARD',
      ['ONLINE', 'QUICK', 'STANDARD', 'EPIC', 'MARATHON'].map((d) => 'GAMESPEED_' + d),
      '速度',
    ),
    goal: oneOf(raw.goal ?? 'science', objectives, '战略方向'),
    useAdvisor: raw.useAdvisor === true,
    scienceScreen: raw.scienceScreen === true,
    minutes: count(raw.minutes ?? 720, 1, 4320, '每局分钟数'),
    saveEvery: count(raw.saveEvery ?? 20, 0, 200, '存档间隔'),
    maxRecoveries: count(raw.maxRecoveries ?? 2, 0, 5, '恢复次数'),
    release,
  }
  return cfg
}
export type Settings = ReturnType<typeof settings>
export function scopeFor(c: Settings) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        release,
        c.difficulty,
        c.leader,
        c.goal,
        c.speed,
        c.size,
        c.map,
        c.useAdvisor ? modelIdentity() : null,
        c.minutes,
        c.saveEvery,
        c.maxRecoveries,
      ]),
    )
    .digest('hex')
}
export function verifyOpening(s: Snapshot, c: Settings) {
  const meta = s.world.matchMeta
  if (!s.rawState.game.save_identity || s.world.finished || s.world.turn !== 1)
    throw new Error('需要带存档标识的 T1 新开局')
  if (
    s.world.gameModes?.length ||
    s.world.ruleset !== 'RULESET_EXPANSION_2' ||
    meta?.difficulty_type !== c.difficulty ||
    meta.game_speed_type !== c.speed ||
    (c.leader !== 'RANDOM' && meta.leader_type !== c.leader) ||
    meta.map_size_type !== c.size ||
    meta.map_script?.split(/[\\/]/).pop()?.toLowerCase() !== c.map.toLowerCase()
  )
    throw new Error('实机规则、速度、地图、领袖或难度与登记条件不符')
}
