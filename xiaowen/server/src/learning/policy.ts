import { cityHealthSummary } from "../domain/cityHealth.js"
import type { WorldState, WorldUnit } from '../domain/world.js'
import { UNIT_TYPE_ZH, translateCode } from '../domain/i18n.js'
import { analyzeMacroState, macroInputFromWorld } from './macroPacing.js'

export const VERSION = 'learning-2'
export const lessons = {
  fragile: [
    '唯一守军低血量出击',
    '唯一陆上守军生命不超过 35 时，优先比较恢复、驻防和撤回方案，避免冒险近战。',
    '有其他守军或生命恢复后重新判断。',
  ],
  exposed: [
    '建造者处于威胁范围',
    '先检查可达的己方城市和护送条件，再安排改良或待命。',
    '进城、获得同格保护或附近威胁消失后恢复任务。',
  ],
  abandon: [
    '近期受威胁时离开防区',
    '先确认平民和城市安全，再安排唯一守军外出探索。',
    '连续三回合未见近城威胁或有替代守军时解除。',
  ],
  idle: [
    '建造者连续待命',
    '核对剩余劳力、科技和扩边时间，指定下次检查回合，避免反复空等。',
    '有合法任务或已经移动时重新判断。',
  ],
  production: [
    '危机期间选择发展建筑',
    '比较补充防御和继续建设的代价，优先保障城市与平民安全。',
    '威胁解除或已有充足守军时按发展目标生产。',
  ],
} as const
export type Rule = keyof typeof lessons
export type Step = { status?: string; action_code: string; parameters: Record<string, unknown>; reason?: string; evidence?: Record<string, unknown> }
export type Frame = {
  id: string
  matchId?: string
  world: WorldState
  summary: string
  model: string
  instruction: string
  steps: Step[]
  submitted: Step[]
  failures: string[]
  actionMode?: string
  monitoredDomains?: import("./monitoring.js").MonitorDomain[]
  commitments?: import("./monitoring.js").Commitment[]
  planUpdates?: import("./monitoring.js").PlanUpdate[]
  protocolKey?: string
  protocolModel?: string
  parseFailed?: boolean
  overriddenCount?: number
  blockedCount?: number
  duration: number | null
  version: string
  applied: Rule[]
  appliedLessons?: string[]
  previous?: { goal: string; reviewBy: number; victory: string }
}
export interface SafetyWorld {
  units: Record<string, Pick<WorldUnit, 'id' | 'type' | 'x' | 'y' | 'damage'>>
  cities: Record<string, { id?: number; name?: string; x: number; y: number }>
  visibleHostiles: WorldState['visibleHostiles']
  builderTasks: WorldState['builderTasks']
  mapInfo?: WorldState['mapInfo']
}

export function defender(u: Pick<WorldUnit, 'type'>) {
  const cat = UNIT_TYPE_ZH[u.type]?.category
  return !!cat && !['civilian', 'support', 'air', 'naval'].includes(cat)
}
const same = (a: { x: number; y: number }, b: { x: number; y: number }) => a.x === b.x && a.y === b.y
function rawHexDistance(ax: number, ay: number, bx: number, by: number) {
  const dx = ax - Math.floor(ay / 2) - bx + Math.floor(by / 2)
  const dy = ay - by
  return Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dx + dy))
}
export function hexDistance(a: { x: number; y: number }, b: { x: number; y: number }, wrapWidth?: number) {
  if (!wrapWidth || wrapWidth <= 0) return rawHexDistance(a.x, a.y, b.x, b.y)
  return Math.min(
    rawHexDistance(a.x, a.y, b.x, b.y),
    rawHexDistance(a.x, a.y, b.x - wrapWidth, b.y),
    rawHexDistance(a.x, a.y, b.x + wrapWidth, b.y),
  )
}
const wrapWidthOf = (w: Pick<SafetyWorld, 'mapInfo'>) => (w.mapInfo?.wrap_x ? w.mapInfo.width : undefined)
const threats = (w: SafetyWorld) =>
  w.visibleHostiles.filter((h) => UNIT_TYPE_ZH[h.type || '']?.category !== 'civilian')
const nearby = (w: SafetyWorld) => threats(w).some((h) => (h.distance_to_own_city ?? 99) <= 3)
const guards = (w: SafetyWorld) => Object.values(w.units).filter(defender)
const builders = (w: SafetyWorld) => Object.values(w.units).filter((u) => u.type === 'UNIT_BUILDER')
export function isOwnCityTile(w: SafetyWorld, pos: { x: number; y: number }) {
  return Object.values(w.cities).some((c) => same(c, pos))
}
export function isSoleDefender(w: SafetyWorld, unitId: number) {
  const allGuards = guards(w)
  return allGuards.length === 1 && allGuards[0].id === unitId
}
export function departingUnits(steps: Step[]) {
  return new Set(
    steps
      .filter((s) => ['move_unit', 'explore', 'melee_attack'].includes(s.action_code))
      .map((s) => Number(s.parameters.unit_id)),
  )
}
export function exposed(w: SafetyWorld, u: { x: number; y: number }, departing = new Set<number>()) {
  const wrapWidth = wrapWidthOf(w)
  return (
    !isOwnCityTile(w, u) &&
    !guards(w).some((g) => same(g, u) && !departing.has(g.id)) &&
    threats(w).some((h) => hexDistance(h, u, wrapWidth) <= 2)
  )
}
function hasOtherCivilianAt(w: SafetyWorld, pos: { x: number; y: number }, selfUnitId?: number) {
  return Object.values(w.units).some(
    (other) =>
      other.id !== selfUnitId &&
      UNIT_TYPE_ZH[other.type]?.category === 'civilian' &&
      same(other, pos),
  )
}
export function findSafeRetreatCity(
  w: SafetyWorld,
  pos: { x: number; y: number },
  maxDist: number,
  selfUnitId?: number,
) {
  const wrapWidth = wrapWidthOf(w)
  const candidates = Object.values(w.cities)
    .filter((c) => typeof c.x === 'number' && typeof c.y === 'number')
    .map((c) => ({
      x: c.x,
      y: c.y,
      name: c.name || '己方城市',
      dist: hexDistance(pos, c, wrapWidth),
      occupied: hasOtherCivilianAt(w, c, selfUnitId),
    }))
    .filter((c) => c.dist > 0 && c.dist <= maxDist)
    .sort((a, b) => Number(a.occupied) - Number(b.occupied) || a.dist - b.dist)
  return candidates[0] || null
}
export function findSafeRetreatEscort(
  w: SafetyWorld,
  pos: { x: number; y: number },
  maxDist: number,
  departing = new Set<number>(),
  selfUnitId?: number,
) {
  const wrapWidth = wrapWidthOf(w)
  const candidates = guards(w)
    .filter((g) => !departing.has(g.id) && !hasOtherCivilianAt(w, g, selfUnitId))
    .map((g) => ({
      id: g.id,
      x: g.x,
      y: g.y,
      name: translateCode(g.type),
      dist: hexDistance(pos, g, wrapWidth),
    }))
    .filter((g) => g.dist > 0 && g.dist <= maxDist)
    .sort((a, b) => a.dist - b.dist)
  return candidates[0] || null
}

export function metrics(w: WorldState) {
  const cities = Object.values(w.cities || {})
  const macro = analyzeMacroState(macroInputFromWorld(w))
  return {
    turn: w.turn,
    cities: cities.length,
    cityHealth: cityHealthSummary(cities),
    victoryProgress: w.victoryProgress ?? null,
    player: w.player,
    population: cities.reduce((a, c) => a + c.population, 0),
    military: guards(w).length,
    militaryStrength: w.militaryStrength ?? null,
    techCount:w.techCount??null,
    civicCount:w.civicCount??null,
    diplomaticInfluence: w.cityStates?.reduce((n, c) => n + c.envoys_sent + (c.is_suzerain ? 3 : 0), 0) ?? null,
    builders: builders(w).length,
    settlers: Object.values(w.units || {}).filter((u) => u.type === 'UNIT_SETTLER').length,
    science: w.economy?.science_per_turn ?? null,
    culture: w.economy?.culture_per_turn ?? null,
    faithPerTurn: w.economy?.faith_per_turn ?? null,
    gold: w.economy?.gold ?? null,
    income: w.economy?.gold_per_turn ?? null,
    production: cities.reduce((a, c) => a + c.productionYield, 0),
    districts: macro.districts.specialtyTotal,
    campuses: macro.districts.campus,
    holySites: macro.districts.holySite,
    commercials: macro.districts.commercial,
    tradeUsed: macro.trade.used,
    tradeCapacity: macro.trade.capacity,
    contacts: (w.metCivs?.length ?? 0) + (w.cityStates?.length ?? 0),
    threats: w.combatObserved ? threats(w).length : null,
  }
}

export function memory(w: WorldState, history: Frame[], victory: string) {
  // Only contiguous, strictly earlier turns in this player's current load session.
  const prior: Frame[] = []
  for (let i = history.length - 1; i >= 0 && prior.length < 20; i--) {
    const f = history[i],
      p = f.world
    if (p.session !== w.session || p.host !== w.host || p.player !== w.player || p.ruleset !== w.ruleset)
      break
    if (p.turn >= w.turn) continue
    if (p.turn !== w.turn - 1 - prior.length) break
    prior.unshift(f)
  }
  const changes = prior.flatMap(({ world: p }, i) => {
    const next = prior[i + 1]?.world ?? w
    return Object.values(p.units)
      .filter((u) => (defender(u) || u.type === 'UNIT_BUILDER') && !next.units[u.id])
      .map((u) => ({
        turn: next.turn,
        id: u.id,
        type: u.type,
        hpBefore: 100 - u.damage,
        at: [u.x, u.y],
        submittedBefore: prior[i].submitted
          .filter((s) => Number(s.parameters.unit_id) === u.id)
          .map((s) => s.action_code),
        text: translateCode(u.type) + '不再可见，原因待核实',
      }))
  })
  const waiting = builders(w)
    .filter(
      (u) =>
        prior.length >= 2 &&
        prior
          .slice(-2)
          .every(
            (f) =>
              f.world.units[u.id] &&
              same(f.world.units[u.id], u) &&
              f.submitted.some((s) => s.action_code === 'skip_unit' && Number(s.parameters.unit_id) === u.id),
          ),
    )
    .map((u) => u.id)
  const recentlyThreatened = nearby(w) || prior.slice(-3).some((f) => nearby(f.world))
  const atRisk = builders(w)
    .filter((u) => exposed(w, u))
    .map((u) => u.id)
  const defenders = guards(w)
  const relevant: Rule[] = []
  if (defenders.length === 1 && defenders[0].damage >= 65) relevant.push('fragile')
  if (atRisk.length) relevant.push('exposed')
  if (waiting.length) relevant.push('idle')
  if (recentlyThreatened && defenders.length === 1) relevant.push('abandon')
  if (recentlyThreatened && defenders.length <= 1) relevant.push('production')
  const pantheonChosen = history.some(
    (f) =>
      f.world.session === w.session &&
      f.world.player === w.player &&
      f.world.turn < w.turn &&
      f.submitted.some((s) => s.action_code === 'choose_pantheon'),
  )
  const macro = analyzeMacroState(macroInputFromWorld(w), {
    victoryGoal: victory,
    pantheonChosenInHistory: pantheonChosen,
  })
  const crisis = !!atRisk.length || (recentlyThreatened && defenders.length <= 1)
  const topOpportunity = macro.districtOpportunities[0]
  let goal: string
  if (!Object.keys(w.cities).length) {
    goal = '建立首都'
  } else if (crisis) {
    goal = '保护平民，恢复首都周边安全'
  } else if (Object.keys(w.cities).length < 2) {
    goal = macro.pantheon.status === 'no_faith_source'
      ? '规划安全扩城，同时挂神王/补信仰抢万神殿'
      : '规划安全扩城，安排开拓者和护航'
  } else if (macro.pantheon.status === 'ready_to_choose') {
    goal = `立即选定万神殿并稳步推进${victory}`
  } else if (macro.pantheon.status === 'no_faith_source') {
    goal = `尽快开启万神殿信仰来源并铺开核心区域，推进${victory}`
  } else if (macro.gaps.some((g) => g.code === 'delayed_campus' || g.code === 'delayed_holy_site' || g.code === 'delayed_core_districts') && topOpportunity) {
    goal = `优先在${topOpportunity.city_name}拍下${topOpportunity.item_name}锁造价，推进${victory}`
  } else if (macro.gaps.some((g) => g.code === 'delayed_commercial' || g.code === 'unused_trade_route')) {
    goal = `补齐商业中心/港口与空闲商路，加速${victory}`
  } else if (macro.gaps.some((g) => g.code === 'slow_expansion_mid')) {
    goal = `补出开拓者继续铺城并落地核心区域，推进${victory}`
  } else if (topOpportunity && topOpportunity.priority === 'core' && macro.districts.specialtyTotal === 0) {
    goal = `评估在${topOpportunity.city_name}尽早拍下首座${topOpportunity.item_name}，推进${victory}`
  } else {
    goal = '提升城市产出，推进' + victory
  }
  const earlier = prior.at(-1)?.previous
  const continuing = earlier?.goal === goal && earlier.victory === victory && earlier.reviewBy > w.turn
  const blocked = prior
    .slice(-3)
    .flatMap((f) => f.failures)
    .slice(-3)
  return {
    victory,
    goal,
    reviewBy: continuing ? earlier.reviewBy : w.turn + (crisis ? 1 : 5),
    previousGoal: earlier?.goal,
    reassess: !continuing,
    openIssues: [
      ...atRisk.map((id) => '建造者 ' + id + ' 需要保护'),
      ...waiting.map((id) => '建造者 ' + id + ' 连续等待'),
      ...(crisis ? ['近期近城威胁尚未解除，复核城市生产和护送安排'] : []),
      ...(!crisis ? macro.gaps.slice(0, 2).map((g) => g.summary) : []),
      ...blocked,
    ],
    exit: crisis ? '威胁解除或防御恢复，再评估发展目标' : '目标完成或出现新威胁立即重算',
    recentlyThreatened,
    pantheonChosen,
    atRisk,
    waiting,
    relevant,
    changes: changes.slice(-10),
    recent: prior.slice(-5).map((f) => ({
      turn: f.world.turn,
      actions: f.submitted.map((s) => s.action_code),
      intention: f.submitted.length ? f.submitted.map(s => `${s.action_code}(${Object.entries(s.parameters).map(([key, value]) => `${key}=${value}`).join(',')}) [${s.status || 'unknown'}]`).join('；').slice(0, 350) : f.summary.slice(0, 120),
      failures: f.failures.slice(0, 3),
      threats: metrics(f.world).threats,
    })),
    period: prior.length ? { start: metrics(prior[0].world), now: metrics(w) } : null,
  }
}
export type Memory = ReturnType<typeof memory>
export function risks(w: SafetyWorld, steps: Step[], m: Memory) {
  const flags: { rule: Rule; unit?: number; high: boolean; text: string }[] = []
  const add = (rule: Rule, high: boolean, unit?: number) => {
    flags.push({ rule, unit, high, text: lessons[rule][0] + '。' + lessons[rule][1] })
  }
  const moving = departingUnits(steps)
  for (const s of steps) {
    const u = w.units[String(s.parameters.unit_id)]
    const a = s.action_code
    if (a === 'melee_attack' && u && defender(u) && guards(w).length === 1 && u.damage >= 65)
      add('fragile', true, u.id)
    if (a === 'explore' && u && defender(u) && guards(w).length === 1 && m.recentlyThreatened)
      add('abandon', true, u.id)
    if (a === 'move_unit' && u && defender(u) && guards(w).length === 1 && m.recentlyThreatened) {
      const tx = Number(s.parameters.x)
      const ty = Number(s.parameters.y)
      const ownCities = Object.values(w.cities || {})
      if (Number.isInteger(tx) && Number.isInteger(ty) && ownCities.length > 0) {
        const wrapWidth = wrapWidthOf(w)
        const dest = { x: tx, y: ty }
        const curDist = Math.min(...ownCities.map((c) => hexDistance(u, c, wrapWidth)))
        const destDist = Math.min(...ownCities.map((c) => hexDistance(dest, c, wrapWidth)))
        const intercepting = threats(w).some((h) => hexDistance(dest, h, wrapWidth) <= 1)
        if (destDist > 2 && destDist > curDist && !intercepting) {
          add('abandon', true, u.id)
        }
      }
    }
    if (
      a === 'set_production' &&
      String(s.parameters.item).startsWith('BUILDING_') &&
      m.relevant.includes('production')
    )
      add('production', false)
    if (u?.type === 'UNIT_BUILDER') {
      if (a === 'skip_unit' && m.waiting.includes(u.id)) add('idle', false, u.id)
      const dest = a === 'move_unit' ? { ...u, x: Number(s.parameters.x), y: Number(s.parameters.y) } : u
      if (
        exposed(w, dest, moving) &&
        !(a === 'build_improvement' && w.builderTasks.some((b) => b.unit_id === u.id && b.charges === 1))
      )
        add('exposed', true, u.id)
    }
  }
  return flags
}
