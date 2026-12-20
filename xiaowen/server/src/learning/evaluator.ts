import { cityHealth, victorySummary } from "../domain/cityHealth.js"
import { pool, queryAll } from '../db.js'
import { translateCode, UNIT_TYPE_ZH } from '../domain/i18n.js'
import { leaderPlan } from '../agent/leaderPlan.js'
import { restoreInspect } from '../domain/world.js'
import type { WorldState, WorldUnit } from '../domain/world.js'
import { unitHasOngoingOrder } from '../domain/unitActivity.js'
import {
  analyzeMacroState,
  isSpecialtyDistrict,
  LOW_PRIORITY_FILLER_BUILDINGS,
  macroInputFromWorld,
  scaledTurn,
} from './macroPacing.js'
import { defender, exposed, memory, metrics, risks, type Frame, type Memory, type Step } from './policy.js'

export const EVALUATOR_VERSION = '2.2'
export type EvaluationDimension = 'execution' | 'tactical' | 'economy' | 'tempo'

export interface EvaluationDeduction {
  dim: EvaluationDimension
  code: string
  penalty: number // negative for deductions, positive for efficiency bonuses
  severity: 'info' | 'medium' | 'severe'
  detail: string
  unitId?: number
}

export interface TurnEvaluation {
  planId: string
  version?: string
  decisionQuality?: { cityManagement: number | null; opportunity: number | null; strategy: number | null }
  matchId: string
  turn: number
  session: string
  ruleset: string
  overallScore: number
  executionScore: number
  tacticalScore: number
  economyScore: number
  tempoScore: number | null
  horizonSettled: number // 0, 1, 5, or 15
  severeIncident: boolean
  deductions: EvaluationDeduction[]
  metrics: {
    wonderRush?: { available: number; confirmed: number; unattempted: number; candidates: number }
    decisionQuality?: TurnEvaluation['decisionQuality']
    victory?: ReturnType<typeof victorySummary>
    now: ReturnType<typeof metrics>
    t1?: ReturnType<typeof metrics> | null
    t5?: ReturnType<typeof metrics> | null
    t15?: ReturnType<typeof metrics> | null
  }
}

function clamp(n: number, min = 0, max = 100): number {
  return Math.max(min, Math.min(max, n))
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function sameBranch(a: WorldState, b: WorldState): boolean {
  return a.session === b.session && a.player === b.player && a.host === b.host && a.ruleset === b.ruleset
}

function collapseTurns(rows: Frame[]): Frame[] {
  const out: Frame[] = []
  for (const row of rows) {
    const prev = out.at(-1)
    if (prev && sameBranch(prev.world, row.world) && prev.world.turn === row.world.turn) {
      out[out.length - 1] = {
        ...row,
        world: prev.world,
        submitted: [...prev.submitted, ...row.submitted],
        failures: [...prev.failures, ...row.failures],
      }
    } else {
      out.push(row)
    }
  }
  return out
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - Math.floor(a.y / 2) - b.x + Math.floor(b.y / 2)
  const dy = a.y - b.y
  return Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dx + dy))
}

function hostileCombatants(w: WorldState) {
  return w.visibleHostiles.filter((h) => UNIT_TYPE_ZH[h.type || '']?.category !== 'civilian')
}

function isSettlerExposed(w: WorldState, settler: WorldUnit, departing: Set<number>): boolean {
  const inCity = Object.values(w.cities).some((c) => c.x === settler.x && c.y === settler.y)
  if (inCity) return false
  const hasGuard = Object.values(w.units).some(
    (g) => defender(g) && g.x === settler.x && g.y === settler.y && !departing.has(g.id),
  )
  if (hasGuard) return false
  return hostileCombatants(w).some((h) => distance(h, settler) <= 2)
}

function evaluateSingleFrame(
  frame: Frame,
  mem: Memory,
  future: Frame[],
  past: Frame[],
  laterPhases: Frame[] = [],
): TurnEvaluation {
  const w = frame.world
  const actions: Step[] = frame.submitted.length > 0 ? frame.submitted : frame.steps
  const observedActions = [frame, ...laterPhases].flatMap(f => f.submitted)
    .filter(step => step.status === 'confirmed' || step.status == null)
  const sameTurnActions = [...actions, ...laterPhases.flatMap(f => f.submitted)]
  const actionCodes = new Set(sameTurnActions.map((s) => s.action_code))
  const deductions: EvaluationDeduction[] = []
  const plan = w.matchMeta?.leader_type === 'LEADER_QIN' ? leaderPlan(restoreInspect(w), [], mem.atRisk) : undefined
  const rushes = frame.submitted.filter(s => s.action_code === 'rush_wonder')

  // ---------------- 1. Execution Health ----------------
  let execScore = 100
  let severeIncident = false

  if (frame.parseFailed) {
    execScore -= 50
    severeIncident = true
    deductions.push({
      dim: 'execution',
      code: 'parse_failed',
      penalty: -50,
      severity: 'severe',
      detail: '模型输出 JSON 解析失败，未能生成有效回合计划',
    })
  }

  const failureCount = frame.failures.length
  if (failureCount > 0) {
    const pen = Math.min(45, failureCount * 15)
    execScore -= pen
    if (failureCount >= 2) severeIncident = true
    deductions.push({
      dim: 'execution',
      code: 'action_failures',
      penalty: -pen,
      severity: failureCount >= 2 ? 'severe' : 'medium',
      detail: `本回合有 ${failureCount} 项执行受阻或未核验：${frame.failures.slice(0, 2).join('；')}`,
    })
  }

  const unverified = frame.submitted.filter(s => s.status === 'unverified').length
  if (unverified) deductions.push({ dim: 'execution', code: 'action_unverified', penalty: 0,
    severity: 'info', detail: `${unverified} 项动作提交后缺少完整核验证据` })
  const overrides = frame.overriddenCount ?? 0
  if (overrides > 0) {
    const pen = Math.min(20, overrides * 10)
    execScore -= pen
    deductions.push({
      dim: 'execution',
      code: 'player_override',
      penalty: -pen,
      severity: 'medium',
      detail: `玩家在等待期间手动覆写了 ${overrides} 项操作`,
    })
  }

  const cityList = Object.values(w.cities)
  if (w.active && !frame.parseFailed && (frame.actionMode !== 'advise_only')) {
    if (w.dialogue && Array.isArray(w.dialogue.choices) && w.dialogue.choices.length > 0 && !actionCodes.has('respond_to_dialogue')) {
      execScore -= 25
      deductions.push({
        dim: 'execution',
        code: 'missed_dialogue',
        penalty: -25,
        severity: 'severe',
        detail: '存在待处理的外交弹窗但未输出 respond_to_dialogue',
      })
    }
    if (!w.research && w.availableResearch.length > 0 && cityList.length > 0 && !actionCodes.has('research')) {
      execScore -= 15
      deductions.push({
        dim: 'execution',
        code: 'missed_research',
        penalty: -15,
        severity: 'medium',
        detail: '当前未选科技且有可选科技，计划未安排 research',
      })
    }
    if (!w.civic && w.availableCivics.length > 0 && cityList.length > 0 && !actionCodes.has('civic')) {
      execScore -= 15
      deductions.push({
        dim: 'execution',
        code: 'missed_civic',
        penalty: -15,
        severity: 'medium',
        detail: '当前未选市政且有可选市政，计划未安排 civic',
      })
    }
    const idleCities = cityList.filter((c) => c.productionHash === 0 || c.turnsLeft < 0)
    if (idleCities.some(c => !sameTurnActions.some(s => s.action_code === 'set_production' && Number(s.parameters.city_id) === c.id))) {
      execScore -= 15
      deductions.push({
        dim: 'execution',
        code: 'missed_production',
        penalty: -15,
        severity: 'medium',
        detail: `${idleCities.map((c) => c.name || `城市#${c.id}`).join('、')} 生产闲置但未下达 set_production`,
      })
    }
    const hasEmptyPolicy = Object.values(w.availablePolicies || {}).some((cands) => Array.isArray(cands) && cands.length > 0)
    if (hasEmptyPolicy && !actionCodes.has('set_policy_slot')) {
      execScore -= 10
      deductions.push({
        dim: 'execution',
        code: 'missed_policy',
        penalty: -10,
        severity: 'medium',
        detail: '存在空政策槽位但未配置政策卡',
      })
    }
  }

  // ---------------- 2. Tactical & Survival ----------------
  let tacticalScore = 100
  const riskFlags = risks(w, actions, mem)
  for (const flag of riskFlags) {
    if (flag.rule === 'idle') continue // counted under economy
    const pen = flag.high ? 22 : 10
    tacticalScore -= pen
    if (flag.high) severeIncident = true
    deductions.push({
      dim: 'tactical',
      code: `risk_${flag.rule}`,
      penalty: -pen,
      severity: flag.high ? 'severe' : 'medium',
      detail: flag.text,
      unitId: flag.unit,
    })
  }

  // Settler exposure check
  const departing = new Set(
    actions
      .filter((s) => ['move_unit', 'explore', 'melee_attack'].includes(s.action_code))
      .map((s) => Number(s.parameters.unit_id)),
  )
  for (const u of Object.values(w.units)) {
    if (u.type !== 'UNIT_SETTLER') continue
    const moveAction = actions.find(
      (s) => s.action_code === 'move_unit' && Number(s.parameters.unit_id) === u.id,
    )
    const founded = actions.some(
      (s) => s.action_code === 'found_city' && Number(s.parameters.unit_id) === u.id,
    )
    if (founded) continue
    const dest = moveAction
      ? { ...u, x: Number(moveAction.parameters.x), y: Number(moveAction.parameters.y) }
      : u
    if (isSettlerExposed(w, dest, departing)) {
      tacticalScore -= 28
      severeIncident = true
      deductions.push({
        dim: 'tactical',
        code: 'settler_exposed',
        penalty: -28,
        severity: 'severe',
        detail: `开拓者 #${u.id} 处于敌方战斗单位 2 格内且缺少同格守军/城市保护`,
        unitId: u.id,
      })
    }
  }

  // Missed free ranged/city attack
  const freeShots = (w.attackOptions || []).filter(
    (opt) => opt.action === 'city_ranged_attack' || opt.action === 'ranged_attack',
  )
  if (freeShots.length > 0) {
    const attackersWithShot = new Set(
      freeShots.map((o) =>
        o.action === 'city_ranged_attack'
          ? `city:${o.parameters.city_id}`
          : `unit:${o.parameters.unit_id}`,
      ),
    )
    const firedAttackers = new Set(
      sameTurnActions
        .filter((s) => s.action_code === 'city_ranged_attack' || s.action_code === 'ranged_attack')
        .map((s) =>
          s.action_code === 'city_ranged_attack'
            ? `city:${s.parameters.city_id}`
            : `unit:${s.parameters.unit_id}`,
        ),
    )
    let missedShots = 0
    for (const att of attackersWithShot) {
      if (!firedAttackers.has(att)) missedShots++
    }
    if (missedShots > 0) {
      const pen = Math.min(16, missedShots * 8)
      tacticalScore -= pen
      deductions.push({
        dim: 'tactical',
        code: 'missed_ranged_attack',
        penalty: -pen,
        severity: 'medium',
        detail: `有 ${missedShots} 个远程单位/城防可直接打击可见敌军但未开火`,
      })
    }
  }

  // T+1 outcome settlement (casualties / city loss)
  let horizonSettled = 0
  const nextWorld = future[0]?.world
  if (nextWorld) {
    horizonSettled = 1
    const prevCities = Object.keys(w.cities).length
    const nextCities = Object.keys(nextWorld.cities).length
    if (Object.keys(w.cities).some(id => !(id in nextWorld.cities)) && frame.actionMode !== 'advise_only') {
      tacticalScore -= 45
      severeIncident = true
      deductions.push({
        dim: 'tactical',
        code: 'city_lost_t1',
        penalty: -45,
        severity: 'severe',
        detail: `下回合有城市消失（城数 ${prevCities}→${nextCities}）`,
      })
    }

    for (const u of Object.values(w.units)) {
      if (nextWorld.units[u.id] || frame.actionMode === 'advise_only') continue
      const unitActions = observedActions
        .filter((s) => Number(s.parameters.unit_id) === u.id)
        .map((s) => s.action_code)

      if (u.type === 'UNIT_SETTLER') {
        const foundedCity = unitActions.includes('found_city') && nextCities > prevCities
        if (!foundedCity) {
          tacticalScore -= 35
          severeIncident = true
          deductions.push({
            dim: 'tactical',
            code: 'settler_lost_t1',
            penalty: -35,
            severity: 'severe',
            detail: `开拓者 #${u.id} 下回合消失且未新增城市，疑似被俘或阵亡`,
            unitId: u.id,
          })
        }
      } else if (u.type === 'UNIT_BUILDER') {
        const task = w.builderTasks.find((b) => b.unit_id === u.id)
        const spending = new Set(['build_improvement', 'remove_feature', 'harvest_resource', 'rush_wonder', 'rush_district'])
        const expectedSpent = [frame, ...laterPhases].some(phase => {
          const charges = phase.world.builderTasks.find(b => b.unit_id === u.id)?.charges
          const spent = phase.submitted.filter(s => Number(s.parameters.unit_id) === u.id &&
            spending.has(s.action_code) && (s.status === 'confirmed' || s.status == null)).length
          return charges != null && charges > 0 && spent >= charges
        })
        const uncertain = !task || sameTurnActions.some(s => Number(s.parameters.unit_id) === u.id &&
          spending.has(s.action_code) && s.status != null && s.status !== 'confirmed')
        if (!expectedSpent && uncertain) {
          deductions.push({ dim: 'tactical', code: 'builder_missing_unknown', penalty: 0,
            severity: 'info', unitId: u.id, detail: `建造者 #${u.id} 消失，劳力消耗或损失尚待核验` })
        } else if (!expectedSpent) {
          tacticalScore -= 25
          severeIncident = true
          deductions.push({
            dim: 'tactical',
            code: 'builder_lost_t1',
            penalty: -25,
            severity: 'severe',
            detail: `建造者 #${u.id} 下回合非预期消失（原位置 ${u.x},${u.y}）`,
            unitId: u.id,
          })
        }
      } else if (defender(u)) {
        tacticalScore -= 20
        severeIncident = true
        deductions.push({
          dim: 'tactical',
          code: 'defender_lost_t1',
          penalty: -20,
          severity: 'severe',
          detail: `${translateCode(u.type)} #${u.id} 下回合消失（战前血量 ${100 - u.damage}）`,
          unitId: u.id,
        })
      }
    }
  }

  // ---------------- 3. Economy & Efficiency ----------------
  let economyScore = 100

  // Idle builders (from risks 'idle' or skipped despite available safe tasks)
  const idleRiskFlags = riskFlags.filter((f) => f.rule === 'idle')
  for (const f of idleRiskFlags) {
    economyScore -= 15
    deductions.push({
      dim: 'economy',
      code: 'builder_stalled',
      penalty: -15,
      severity: 'medium',
      detail: f.text,
      unitId: f.unit,
    })
  }

  let missedBuilderWork = 0
  for (const task of w.builderTasks || []) {
    const u = w.units[String(task.unit_id)]
    if (!u || u.moves <= 0) continue
    if (exposed(w, u)) continue
    const hasWork =
      (task.can_build_here?.length ?? 0) > 0 ||
      Boolean(task.can_remove_feature) ||
      Boolean(task.can_harvest_resource) ||
      (task.nearby_targets?.length ?? 0) > 0 ||
      (task.nearby_chops?.length ?? 0) > 0
    if (!hasWork) continue
    const worked = sameTurnActions.some(
      (s) =>
        Number(s.parameters.unit_id) === u.id &&
        ['build_improvement', 'repair_improvement', 'remove_feature', 'harvest_resource', 'move_unit', 'rush_wonder', 'rush_district'].includes(s.action_code),
    )
    // An order can continue during end-turn settlement without a new move submission.
    const nextBuilder = nextWorld?.turn === w.turn + 1 ? nextWorld.units[String(u.id)] : undefined
    const continuingOrder = unitHasOngoingOrder(u.activity, u.autoExplore)
    const observedMovement = continuingOrder && nextBuilder && (nextBuilder.x !== u.x || nextBuilder.y !== u.y)
    const orderInterrupted = observedActions.some(s => Number(s.parameters.unit_id) === u.id &&
      ['skip_unit', 'sleep_unit', 'fortify_unit', 'alert_unit', 'heal_unit'].includes(s.action_code))
    const awaitingMovementReadback = continuingOrder && !orderInterrupted && nextWorld?.turn !== w.turn + 1
    if (!worked && !observedMovement && !awaitingMovementReadback && !idleRiskFlags.some((f) => f.unit === u.id)) {
      missedBuilderWork++
    }
  }
  if (missedBuilderWork > 0) {
    const pen = Math.min(24, missedBuilderWork * 12)
    economyScore -= pen
    deductions.push({
      dim: 'economy',
      code: 'builder_missed_task',
      penalty: -pen,
      severity: 'medium',
      detail: `有 ${missedBuilderWork} 名安全建造者存在可改良地块却未移动或改良`,
    })
  }

  // Idle settler in safe environment
  for (const u of Object.values(w.units)) {
    if (u.type !== 'UNIT_SETTLER' || u.moves <= 0) continue
    if (isSettlerExposed(w, u, new Set())) continue
    const acted = sameTurnActions.some(
      (s) =>
        Number(s.parameters.unit_id) === u.id &&
        ['found_city', 'move_unit'].includes(s.action_code),
    )
    const nextUnit = future[0]?.world.units[String(u.id)]
    const ongoingMovement = u.activity !== -1 && u.activity !== 1797587246 && nextUnit &&
      (nextUnit.x !== u.x || nextUnit.y !== u.y)
    if (!acted && !ongoingMovement) {
      economyScore -= 12
      deductions.push({
        dim: 'economy',
        code: 'settler_idle',
        penalty: -12,
        severity: 'medium',
        detail: `安全开拓者 #${u.id} 有剩余移动力但未建城或移动`,
        unitId: u.id,
      })
    }
  }

  // Wasted envoys / governor points / pantheon / great people / macro opportunities
  const macroNow = analyzeMacroState(macroInputFromWorld(w), {
    victoryGoal: mem.victory,
    pantheonChosenInHistory: mem.pantheonChosen,
  })
  const sf = macroNow.speedFactor
  const peacefulCityStates = (w.cityStates || []).filter(
    (c) => c.player_id !== 62 && c.name !== '自由城市' && !c.at_war,
  )
  if ((w.economy?.envoys_available ?? 0) >= 2 && peacefulCityStates.length > 0 && !actionCodes.has('send_envoy')) {
    economyScore -= 8
    deductions.push({
      dim: 'economy',
      code: 'unused_envoys',
      penalty: -8,
      severity: 'info',
      detail: `积压 ${w.economy?.envoys_available} 名可用使者但未派遣`,
    })
  }
  if ((w.governors?.points_available ?? 0) > 0 && !actionCodes.has('appoint_governor') && !actionCodes.has('promote_governor')) {
    economyScore -= 8
    deductions.push({
      dim: 'economy',
      code: 'unused_governor_title',
      penalty: -8,
      severity: 'info',
      detail: `存在 ${w.governors?.points_available} 点未使用的总督头衔`,
    })
  }
  if (w.religion?.can_choose_pantheon && !actionCodes.has('choose_pantheon')) {
    economyScore -= 15
    deductions.push({
      dim: 'economy',
      code: 'missed_pantheon',
      penalty: -15,
      severity: 'medium',
      detail: '可选择万神殿信条但未执行 choose_pantheon',
    })
  } else if (
    macroNow.pantheon.status === 'no_faith_source' &&
    macroNow.pantheon.canSlotGodKing &&
    !actions.some((s) => s.action_code === 'set_policy_slot' && String(s.parameters.item) === 'POLICY_GOD_KING')
  ) {
    economyScore -= 10
    deductions.push({
      dim: 'economy',
      code: 'god_king_missed',
      penalty: -10,
      severity: 'medium',
      detail: `至 T${w.turn} 回信为 0 且未开万神殿，空政策槽可选神王卡却未挂载`,
    })
  }
  if (
    macroNow.trade.needsTrader &&
    w.turn >= scaledTurn(25, sf) &&
    !actions.some(
      (s) =>
        (s.action_code === 'set_production' || s.action_code === 'purchase_item') &&
        String(s.parameters.item) === 'UNIT_TRADER',
    )
  ) {
    economyScore -= 8
    deductions.push({
      dim: 'economy',
      code: 'unused_trade_route',
      penalty: -8,
      severity: 'info',
      detail: `存在 ${macroNow.trade.unused} 条空闲商路槽（${macroNow.trade.used}/${macroNow.trade.capacity}）但未安排生产或购买商人`,
    })
  }
  if (!mem.recentlyThreatened && macroNow.districtOpportunities.length > 0) {
    const coreOppByCity = new Map(
      macroNow.districtOpportunities
        .filter((d) => d.priority === 'core' && d.turns <= 18)
        .map((d) => [d.city_id, d]),
    )
    if (coreOppByCity.size > 0 && macroNow.districts.specialtyTotal === 0) {
      const delayedPick = actions.find(
        (s) =>
          s.action_code === 'set_production' &&
          coreOppByCity.has(Number(s.parameters.city_id)) &&
          LOW_PRIORITY_FILLER_BUILDINGS.has(String(s.parameters.item || '')) &&
          (() => {
            const city = w.cities[String(s.parameters.city_id)]
            if (!city) return false
            const health = cityHealth(city)
            // Only diagnose a detour when all relevant growth inputs are available.
            return health.growthLimited === false && health.netFood != null && health.netFood > 0 &&
              health.amenityBalance != null && health.amenityBalance >= 0 && health.housingRoom != null &&
              health.housingRoom >= 2 && !sameTurnActions.some(a => a.action_code === 'set_production' &&
                a.parameters.city_id === s.parameters.city_id && isSpecialtyDistrict(String(a.parameters.item)))
          })(),
      )
      if (delayedPick) {
        const opp = coreOppByCity.get(Number(delayedPick.parameters.city_id))!
        economyScore -= 8
        deductions.push({
          dim: 'economy',
          code: 'core_district_delayed',
          penalty: -8,
          severity: 'medium',
          detail: `${opp.city_name}无军事危机且可拍核心区域 ${opp.item_name}（${opp.turns}回合），仍选择了常规过渡建筑 ${translateCode(String(delayedPick.parameters.item))}`,
        })
      }
    }
  }
  if ((w.greatPeople || []).some((g) => g.can_recruit) && !actionCodes.has('recruit_great_person') && !actionCodes.has('reject_great_person')) {
    economyScore -= 10
    deductions.push({
      dim: 'economy',
      code: 'missed_great_person',
      penalty: -10,
      severity: 'medium',
      detail: '有可招募伟人但未决策招募或跳过',
    })
  }

  // Surplus luxury idle for 3+ turns
  const hasSurplusLuxury = Object.values(w.extraLuxuries || {}).some((n) => n >= 2)
  const hasPeacefulCiv = w.metCivs.some((c) => !c.at_war)
  if (
    hasSurplusLuxury &&
    hasPeacefulCiv &&
    !actionCodes.has('propose_exchange') &&
    past.length >= 2 &&
    past.slice(-2).every((p) => Object.values(p.world.extraLuxuries || {}).some((n) => n >= 2))
  ) {
    economyScore -= 6
    deductions.push({
      dim: 'economy',
      code: 'unsold_surplus_luxury',
      penalty: -6,
      severity: 'info',
      detail: '多余奢侈品连续多回合未尝试向和平文明出售换金',
    })
  }

  // ---------------- 4. Mid/Long-term Tempo (T+5 / T+15) ----------------
  let tempoScore: number | null = null
  const t5World = future[4]?.world
  const t15World = future[14]?.world
  const tempoTarget = t15World ?? t5World
  if (tempoTarget) {
    horizonSettled = t15World ? 15 : 5
    const nowM = metrics(w)
    const endM = metrics(tempoTarget)
    const span = horizonSettled
    let score = 70

    const dCities = endM.cities - nowM.cities
    const dPop = endM.population - nowM.population
    const dSci = endM.science != null && nowM.science != null ? endM.science - nowM.science : null
    const dCul = endM.culture != null && nowM.culture != null ? endM.culture - nowM.culture : null
    const dProd = endM.production - nowM.production

    const horizonScale = 5 / span * sf
    if (dCities > 0) score += Math.min(24, dCities * 12 * horizonScale)
    if (dPop > 0) score += Math.min(15, dPop * 3 * horizonScale)
    const scienceCulture = dSci != null && dCul != null ? dSci + dCul : null
    if (scienceCulture != null && scienceCulture > 0) score += Math.min(15, scienceCulture * 2 * horizonScale)
    if (dProd > 0) score += Math.min(10, dProd * 1.5 * horizonScale)

    if (dCities < 0) {
      score -= 25
      deductions.push({
        dim: 'tempo',
        code: 'tempo_contraction',
        penalty: -25,
        severity: 'severe',
        detail: `后续 ${span} 回合出现城市或人口萎缩（城 ${nowM.cities}→${endM.cities}，人口 ${nowM.population}→${endM.population}）`,
      })
    }
    if (endM.turn >= scaledTurn(4, sf) && endM.cities === 0) {
      score -= 30
      deductions.push({
        dim: 'tempo',
        code: 'no_capital_late',
        penalty: -30,
        severity: 'severe',
        detail: `至 T${endM.turn} 仍未建立首都`,
      })
    } else if (endM.turn >= scaledTurn(35, sf) && endM.cities <= 1 && endM.settlers === 0) {
      score -= 18
      deductions.push({
        dim: 'tempo',
        code: 'slow_expansion',
        penalty: -18,
        severity: 'medium',
        detail: `至 T${endM.turn} 仍仅 1 座城市且无开拓者，扩张节奏明显落后`,
      })
    } else if (endM.turn >= scaledTurn(55, sf) && endM.cities <= 2 && endM.settlers === 0) {
      score -= 14
      deductions.push({
        dim: 'tempo',
        code: 'slow_expansion_mid',
        penalty: -14,
        severity: 'medium',
        detail: `至 T${endM.turn} 仍仅 ${endM.cities} 座城市且无开拓者，中期铺城明显偏慢`,
      })
    }
    const endPantheonChosen =
      mem.pantheonChosen ||
      future.slice(0, span).some((f) => f.submitted.some((s) => s.action_code === 'choose_pantheon'))
    const macroEnd = analyzeMacroState(macroInputFromWorld(tempoTarget), {
      victoryGoal: mem.victory,
      pantheonChosenInHistory: endPantheonChosen,
    })
    for (const gap of macroEnd.gaps) {
      if (gap.code === 'delayed_pantheon') {
        score -= 12
        deductions.push({
          dim: 'tempo',
          code: 'delayed_pantheon',
          penalty: -12,
          severity: 'medium',
          detail: gap.summary,
        })
      } else if (gap.code === 'delayed_campus' || gap.code === 'delayed_holy_site') {
        score -= 12
        deductions.push({
          dim: 'tempo',
          code: gap.code,
          penalty: -12,
          severity: 'medium',
          detail: gap.summary,
        })
      } else if (gap.code === 'delayed_core_districts') {
        score -= 10
        deductions.push({
          dim: 'tempo',
          code: 'delayed_core_districts',
          penalty: -10,
          severity: 'medium',
          detail: gap.summary,
        })
      } else if (gap.code === 'delayed_commercial') {
        score -= 8
        deductions.push({
          dim: 'tempo',
          code: 'delayed_commercial',
          penalty: -8,
          severity: 'info',
          detail: gap.summary,
        })
      } else if (gap.code === 'delayed_government') {
        score -= 10
        deductions.push({
          dim: 'tempo',
          code: 'delayed_government',
          penalty: -10,
          severity: 'medium',
          detail: gap.summary,
        })
      }
    }
    if (dCities <= 0 && dPop <= 0 && dSci != null && dCul != null && dSci <= 0 && dCul <= 0 && dProd <= 0) {
      score -= 15
      deductions.push({
        dim: 'tempo',
        code: 'tempo_stagnation',
        penalty: -15,
        severity: 'medium',
        detail: `后续 ${span} 回合城市、人口、科文与产能全面停滞`,
      })
    }
    tempoScore = round1(clamp(score))
  }

  const finalExec = round1(clamp(execScore))
  const finalTact = round1(clamp(tacticalScore))
  const finalEcon = round1(clamp(economyScore))
  // City management is evaluated only when a known bottleneck can be followed to T+5.
  const cityManagement = t5World ? evaluateCityManagement(w, t5World, sameTurnActions, mem, deductions) : null
  const opportunityDeductions = deductions.filter(d => ['core_district_delayed', 'unused_trade_route',
    'missed_pantheon', 'god_king_missed', 'missed_great_person', 'missed_ranged_attack'].includes(d.code))
  const hasOpportunity = macroNow.districtOpportunities.length > 0 || macroNow.trade.needsTrader || Boolean(w.religion?.can_choose_pantheon) || macroNow.pantheon.canSlotGodKing || freeShots.length > 0 || Boolean(w.greatPeople?.some(g=>g.can_recruit))
  const opportunity = opportunityDeductions.length || hasOpportunity ? clamp(100 + opportunityDeductions.reduce((n, d) => n + d.penalty, 0)) : null
  const decisionQuality = { cityManagement, opportunity, strategy: tempoScore }
  severeIncident ||= deductions.some(d => d.severity === 'severe')
  const overall = combineDecisionScores(finalExec, finalTact, finalEcon, decisionQuality, severeIncident)
  return {
    planId: frame.id,
    version: EVALUATOR_VERSION,
    decisionQuality,
    matchId: frame.matchId || '',
    turn: w.turn,
    session: w.session,
    ruleset: w.ruleset,
    overallScore: overall,
    executionScore: finalExec,
    tacticalScore: finalTact,
    economyScore: finalEcon,
    tempoScore,
    horizonSettled,
    severeIncident,
    deductions,
    metrics: {
      decisionQuality,
      victory: victorySummary(w.victoryProgress, w.player, mem.victory),
      now: metrics(w),
      wonderRush: plan && {
        available: plan.rush_now.length,
        confirmed: rushes.filter(s => s.status === 'confirmed').length,
        unattempted: plan.rush_now.filter(id => !rushes.some(s => s.parameters.unit_id === id)).length,
        candidates: plan.choices.length,
      },
      t1: nextWorld ? metrics(nextWorld) : null,
      t5: t5World ? metrics(t5World) : null,
      t15: t15World ? metrics(t15World) : null,
    },
  }
}

function evaluateCityManagement(now: WorldState, end: WorldState, actions: Step[], mem: Memory, deductions: EvaluationDeduction[]) {
  let known = 0
  let persistent = 0
  for (const city of Object.values(now.cities)) {
    const after = end.cities[String(city.id)]
    if (!after) continue
    const beforeHealth = cityHealth(city)
    const afterHealth = cityHealth(after)
    const production = now.availableProduction[String(city.id)] ?? []
    const purchases = now.purchaseOptions?.[String(city.id)] ?? []
    const housingBuildings = ['BUILDING_GRANARY','BUILDING_SEWER','DISTRICT_AQUEDUCT','DISTRICT_NEIGHBORHOOD']
    const housingOption = production.some(item=>housingBuildings.includes(item)) ||
      purchases.some(item=>housingBuildings.includes(item.item) && item.currency==='gold' && item.cost<=(now.economy?.gold ?? -1))
    const correctingHousing = housingBuildings.includes(city.productionType) ||
      actions.some(s=>Number(s.parameters.city_id)===city.id && housingBuildings.includes(String(s.parameters.item)))
    const amenityBuildings = ['DISTRICT_ENTERTAINMENT_COMPLEX', 'DISTRICT_WATER_ENTERTAINMENT_COMPLEX', 'BUILDING_ARENA', 'BUILDING_ZOO', 'BUILDING_STADIUM', 'BUILDING_FERRIS_WHEEL', 'BUILDING_AQUARIUM']
    const amenityOption = production.some(item => amenityBuildings.includes(item)) ||
      Object.values(now.extraLuxuries || {}).some(n => n >= 2)
    const correctingAmenity = amenityBuildings.includes(city.productionType) ||
      actions.some(s => (Number(s.parameters.city_id) === city.id && amenityBuildings.includes(String(s.parameters.item))) || s.action_code === 'propose_exchange')
    const checks = [
      { key:'住房', before:beforeHealth.growthLimited, after:afterHealth.growthLimited, actionable:housingOption&&!correctingHousing },
      { key:'宜居度', before:beforeHealth.amenityBalance == null ? null : beforeHealth.amenityBalance<0,
        after:afterHealth.amenityBalance == null ? null : afterHealth.amenityBalance<0, actionable:amenityOption && !correctingAmenity },
      { key:'净粮', before:beforeHealth.netFood == null ? null : beforeHealth.netFood<0,
        after:afterHealth.netFood == null ? null : afterHealth.netFood<0, actionable:false },
      { key:'忠诚度', before:beforeHealth.loyaltyRisk,after:afterHealth.loyaltyRisk, actionable:false },
    ]
    for (const check of checks) {
      if (check.before==null||check.after==null) continue
      // Score only resolved or unchanged healthy observations and documented safe actionable detours.
      // Other deficits remain visible in city health and are not treated as decision errors.
      if (!check.before || !check.after) known++
      if (check.before&&check.after) {
        deductions.push({dim:'economy',code:'city_bottleneck_persistent',penalty:0,severity:'info',
          detail:`${city.name} 的 ${check.key} 受限延续到 T+5`})
        const housingActionable = check.key === '住房' && check.actionable && !mem.recentlyThreatened && city.turnsLeft<=5 && beforeHealth.netFood!>0 &&
            city.population+1===beforeHealth.nextDistrictPopulation
        const amenityActionable = check.key === '宜居度' && check.actionable && !mem.recentlyThreatened && (beforeHealth.amenityBalance ?? 0) <= -2
        if (housingActionable || amenityActionable) {
          known++
          persistent++
        }
      }
    }
  }
  return known ? round1(100*(known-persistent)/known) : null
}

export function combineDecisionScores(execution: number, tactical: number, economy: number,
  quality: NonNullable<TurnEvaluation['decisionQuality']>, severe: boolean) {
  const parts: Array<[number | null, number]> = [[execution, 10], [tactical, 20], [economy, 15],
    [quality.cityManagement, 15], [quality.opportunity, 20], [quality.strategy, 20]]
  const observed = parts.filter((p): p is [number, number] => p[0] != null)
  const score = observed.reduce((n, [v, w]) => n + v * w, 0) / observed.reduce((n, [, w]) => n + w, 0)
  return round1(severe ? Math.min(score, 69, Math.min(execution, tactical, economy, quality.strategy ?? 100) + 25) : score)
}

/** One row per contiguous session and turn. Phase failures are retained; duplicate findings are counted once. */
export function aggregateTurnEvaluations(evals: TurnEvaluation[]): TurnEvaluation[] {
  const groups = new Map<string, TurnEvaluation[]>()
  for (const e of evals) {
    const key = JSON.stringify([e.matchId, e.session, e.turn])
    const group = groups.get(key) ?? []
    group.push(e)
    groups.set(key, group)
  }
  return Array.from(groups.values(), group => {
    const first = group[0]
    const last = group.at(-1)!
    const findings = new Map<string, EvaluationDeduction>()
    for (const e of group) for (const d of e.deductions) {
      // Tempo assesses the entire trajectory from the start-of-turn state.
      if (d.dim === 'tempo' && e !== first) continue
      const key = JSON.stringify([d.dim, d.code, d.unitId ?? '', d.detail])
      findings.set(key, d)
    }
    // Different phase descriptions of the same loss identify the same unit.
    const unique = new Map<string, EvaluationDeduction>()
    for (const d of findings.values()) {
      const key = JSON.stringify([d.dim, d.code, d.unitId ?? ''])
      if (!unique.has(key) || unique.get(key)!.penalty > d.penalty) unique.set(key, d)
    }
    const deductions = Array.from(unique.values())
    const score = (dim: EvaluationDimension) => clamp(100 + deductions.filter(d => d.dim === dim).reduce((n, d) => n + d.penalty, 0))
    const quality = { ...(first.decisionQuality ?? {cityManagement:null,opportunity:null,strategy:first.tempoScore}) }
    const opportunities=group.map(e=>e.decisionQuality?.opportunity).filter((value):value is number=>value!=null)
    quality.opportunity=opportunities.length?Math.min(...opportunities):null
    const severe = group.some(e => e.severeIncident)
    const executionScore = score('execution')
    const tacticalScore = score('tactical')
    const economyScore = score('economy')
    return { ...first, planId: last.planId, decisionQuality: quality,
      metrics: { ...first.metrics, decisionQuality: quality },
      deductions, executionScore, tacticalScore, economyScore,
      severeIncident: severe, overallScore: combineDecisionScores(executionScore, tacticalScore, economyScore, quality, severe) }
  })
}

export function evaluateTimeline(rows: Frame[], maxHorizon = 15, include = (_frame: Frame) => true): TurnEvaluation[] {
  const timeline = collapseTurns(rows)
  let index = -1
  return rows
    .flatMap((r, i) => {
      const w = r.world
      const prev = rows[i - 1]?.world
      if (!prev || !sameBranch(prev, w) || prev.turn !== w.turn) index++
      if (!include(r)) return []
      const past = timeline.slice(Math.max(0, index - 20), index)
      const mem = memory(w, past, r.previous?.victory || '')
      const future: Frame[] = []
      for (const f of timeline.slice(index + 1, index + 1 + maxHorizon)) {
        if (!sameBranch(w, f.world) || f.world.turn !== w.turn + future.length + 1) break
        future.push(f)
      }
      const later: Frame[] = []
      for (const f of rows.slice(i + 1)) {
        if (!sameBranch(w, f.world) || f.world.turn !== w.turn) break
        later.push(f)
      }
      return evaluateSingleFrame(r, mem, future, past, later)
    }).filter(e => Boolean(e.planId))
}

export async function persistTurnEvaluations(matchId: string, rows: Frame[], recentFromTurn?: number): Promise<TurnEvaluation[]> {
  const latest = rows.at(-1)?.world
  const include = (frame: Frame) => recentFromTurn == null || !latest ||
    (sameBranch(frame.world, latest) && frame.world.turn >= recentFromTurn)
  const evals = evaluateTimeline(rows, 15, include).map((e) => ({ ...e, matchId: e.matchId || matchId }))
  if (evals.length === 0) return evals

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`evaluation:${matchId}`])
    // Archive the old score once, including databases upgraded while an old worker is running.
    await client.query(
      `INSERT INTO evaluation_history (plan_id, evaluator_version, horizon, evaluation_json)
       SELECT plan_id, evaluator_version, horizon_settled, to_jsonb(e)
       FROM turn_evaluations e WHERE match_id=$1 AND evaluator_version='legacy'
       ON CONFLICT DO NOTHING`, [matchId])
    for (const horizon of [0, 1, 5, 15]) {
      const windows = (horizon === 15 ? evals : evaluateTimeline(rows, horizon, include))
        .filter(e => e.horizonSettled === horizon)
      if (!windows.length) continue
      await client.query(
        `INSERT INTO evaluation_history(plan_id,evaluator_version,horizon,evaluation_json)
         SELECT w->>'planId',$1,$2,w FROM jsonb_array_elements($3::jsonb) w
         ON CONFLICT(plan_id,evaluator_version,horizon) DO UPDATE SET latest_json=EXCLUDED.evaluation_json
         WHERE COALESCE(evaluation_history.latest_json,evaluation_history.evaluation_json) IS DISTINCT FROM EXCLUDED.evaluation_json`,
        [EVALUATOR_VERSION,horizon,JSON.stringify(windows)])
      const rollups=aggregateTurnEvaluations(windows)
      await client.query(
        `INSERT INTO turn_evaluation_rollups(match_id,session,turn_number,evaluator_version,horizon,evaluation_json)
         SELECT $1,w->>'session',(w->>'turn')::int,$2,$3,w FROM jsonb_array_elements($4::jsonb) w
         ON CONFLICT(match_id,session,turn_number,evaluator_version,horizon)
         DO UPDATE SET evaluation_json=EXCLUDED.evaluation_json,updated_at=NOW()
         WHERE turn_evaluation_rollups.evaluation_json IS DISTINCT FROM EXCLUDED.evaluation_json`,
        [matchId,EVALUATOR_VERSION,horizon,JSON.stringify(rollups)])

    }
    await client.query(
      `INSERT INTO turn_evaluations (
        plan_id, match_id, turn_number, session, ruleset,
        overall_score, execution_score, tactical_score, economy_score, tempo_score,
        horizon_settled, severe_incident, deductions_json, metrics_json, updated_at, evaluator_version
      ) SELECT e->>'planId',e->>'matchId',(e->>'turn')::int,e->>'session',e->>'ruleset',
          (e->>'overallScore')::float8,(e->>'executionScore')::float8,(e->>'tacticalScore')::float8,
          (e->>'economyScore')::float8,(e->>'tempoScore')::float8,(e->>'horizonSettled')::int,
          (e->>'severeIncident')::boolean,e->'deductions',e->'metrics',NOW(),$2
        FROM jsonb_array_elements($1::jsonb) e
      ON CONFLICT (plan_id) DO UPDATE SET
        overall_score=EXCLUDED.overall_score, execution_score=EXCLUDED.execution_score,
        tactical_score=EXCLUDED.tactical_score, economy_score=EXCLUDED.economy_score,
        tempo_score=EXCLUDED.tempo_score, horizon_settled=EXCLUDED.horizon_settled,
        severe_incident=EXCLUDED.severe_incident, deductions_json=EXCLUDED.deductions_json,
        metrics_json=EXCLUDED.metrics_json, evaluator_version=EXCLUDED.evaluator_version, updated_at=NOW()
      WHERE turn_evaluations.evaluator_version <> EXCLUDED.evaluator_version OR turn_evaluations.horizon_settled <= EXCLUDED.horizon_settled`,
      [JSON.stringify(evals), EVALUATOR_VERSION],
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
  return evals
}

export async function loadMatchEvaluations(matchId: string): Promise<TurnEvaluation[]> {
  const rows = await queryAll<{
    plan_id: string
    evaluator_version: string
    match_id: string
    turn_number: number
    session: string
    ruleset: string
    overall_score: number
    execution_score: number
    tactical_score: number
    economy_score: number
    tempo_score: number | null
    horizon_settled: number
    severe_incident: boolean
    deductions_json: EvaluationDeduction[]
    metrics_json: TurnEvaluation['metrics']
  }>(
    `SELECT * FROM turn_evaluations WHERE match_id = $1 ORDER BY turn_number ASC, updated_at ASC`,
    [matchId],
  )
  return rows.map((r) => ({
    planId: r.plan_id,
    version: r.evaluator_version,
    decisionQuality: r.metrics_json?.decisionQuality,
    matchId: r.match_id,
    turn: r.turn_number,
    session: r.session,
    ruleset: r.ruleset,
    overallScore: Number(r.overall_score),
    executionScore: Number(r.execution_score),
    tacticalScore: Number(r.tactical_score),
    economyScore: Number(r.economy_score),
    tempoScore: r.tempo_score == null ? null : Number(r.tempo_score),
    horizonSettled: r.horizon_settled,
    severeIncident: r.severe_incident,
    deductions: r.deductions_json || [],
    metrics: r.metrics_json || { now: metrics({} as WorldState) },
  }))
}
