import { pool, queryAll } from '../db.js'
import { translateCode, UNIT_TYPE_ZH } from '../domain/i18n.js'
import { leaderPlan } from '../agent/leaderPlan.js'
import { restoreInspect } from '../domain/world.js'
import type { WorldState, WorldUnit } from '../domain/world.js'
import {
  analyzeMacroState,
  isSpecialtyDistrict,
  LOW_PRIORITY_FILLER_BUILDINGS,
  macroInputFromWorld,
  scaledTurn,
} from './macroPacing.js'
import { defender, exposed, memory, metrics, risks, type Frame, type Memory, type Step } from './policy.js'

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
): TurnEvaluation {
  const w = frame.world
  const actions: Step[] = frame.submitted.length > 0 ? frame.submitted : frame.steps
  const actionCodes = new Set(actions.map((s) => s.action_code))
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
  if (w.active && !frame.parseFailed) {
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
    if (idleCities.length > 0 && !actionCodes.has('set_production')) {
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
      actions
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
    if (nextCities < prevCities) {
      tacticalScore -= 45
      severeIncident = true
      deductions.push({
        dim: 'tactical',
        code: 'city_lost_t1',
        penalty: -45,
        severity: 'severe',
        detail: `下回合城市数量从 ${prevCities} 降至 ${nextCities}`,
      })
    }

    for (const u of Object.values(w.units)) {
      if (nextWorld.units[u.id]) continue
      const unitActions = actions
        .filter((s) => Number(s.parameters.unit_id) === u.id)
        .map((s) => s.action_code)

      if (u.type === 'UNIT_SETTLER') {
        const foundedCity = unitActions.includes('found_city') || nextCities > prevCities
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
        const expectedSpent =
          (unitActions.includes('build_improvement') || unitActions.includes('remove_feature')) &&
          (!task || task.charges <= 1)
        if (!expectedSpent) {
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
    const hasWork = (task.can_build_here?.length ?? 0) > 0 || (task.nearby_targets?.length ?? 0) > 0
    if (!hasWork) continue
    const worked = actions.some(
      (s) =>
        Number(s.parameters.unit_id) === u.id &&
        ['build_improvement', 'repair_improvement', 'remove_feature', 'move_unit'].includes(s.action_code),
    )
    if (!worked && !idleRiskFlags.some((f) => f.unit === u.id)) {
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
    const acted = actions.some(
      (s) =>
        Number(s.parameters.unit_id) === u.id &&
        ['found_city', 'move_unit'].includes(s.action_code),
    )
    if (!acted) {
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
          LOW_PRIORITY_FILLER_BUILDINGS.has(String(s.parameters.item || '')),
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

  // Positive concrete development bonuses (capped at 100)
  if (actionCodes.has('found_city')) economyScore += 5
  if (actionCodes.has('build_improvement')) economyScore += 4
  if (actionCodes.has('propose_exchange')) economyScore += 3
  if (actionCodes.has('upgrade_unit') || actionCodes.has('promote_unit')) economyScore += 3
  if (
    actions.some(
      (s) => s.action_code === 'set_production' && isSpecialtyDistrict(String(s.parameters.item || '')),
    )
  ) {
    economyScore += 5
  }
  if (
    macroNow.trade.needsTrader &&
    actions.some(
      (s) =>
        (s.action_code === 'set_production' || s.action_code === 'purchase_item') &&
        String(s.parameters.item) === 'UNIT_TRADER',
    )
  ) {
    economyScore += 4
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
    const dSci = (endM.science ?? 0) - (nowM.science ?? 0)
    const dCul = (endM.culture ?? 0) - (nowM.culture ?? 0)
    const dProd = endM.production - nowM.production

    if (dCities > 0) score += Math.min(24, dCities * 12)
    if (dPop > 0) score += Math.min(15, dPop * 3)
    if (dSci + dCul > 0) score += Math.min(15, (dSci + dCul) * 2)
    if (dProd > 0) score += Math.min(10, dProd * 1.5)

    if (dCities < 0 || dPop < 0) {
      score -= 25
      deductions.push({
        dim: 'tempo',
        code: 'tempo_contraction',
        penalty: -25,
        severity: 'severe',
        detail: `后续 ${span} 回合出现城市或人口萎缩（城 ${nowM.cities}→${endM.cities}，人口 ${nowM.population}→${endM.population}）`,
      })
    }
    if (endM.turn >= 4 && endM.cities === 0) {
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
    if (dCities <= 0 && dPop <= 0 && dSci <= 0 && dCul <= 0 && dProd <= 0) {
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
  let overall =
    tempoScore === null
      ? round1(finalExec * 0.3 + finalTact * 0.4 + finalEcon * 0.3)
      : round1(finalExec * 0.25 + finalTact * 0.3 + finalEcon * 0.2 + tempoScore * 0.25)
  // Prevent high scores in unaffected dimensions from masking a severe blunder (e.g. losing a settler or parse failure).
  if (severeIncident) {
    const weakest = Math.min(finalExec, finalTact, finalEcon)
    overall = round1(Math.min(overall, weakest + 25))
  }

  return {
    planId: frame.id,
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

export function evaluateTimeline(rows: Frame[]): TurnEvaluation[] {
  const timeline = collapseTurns(rows)
  let index = -1
  return rows
    .filter((r) => Boolean(r.id))
    .map((r, i) => {
      const w = r.world
      const prev = rows[i - 1]?.world
      if (!prev || !sameBranch(prev, w) || prev.turn !== w.turn) index++
      const past = timeline.slice(Math.max(0, index - 20), index)
      const mem = memory(w, past, '')
      const future: Frame[] = []
      for (const f of timeline.slice(index + 1, index + 16)) {
        if (!sameBranch(w, f.world) || f.world.turn !== w.turn + future.length + 1) break
        future.push(f)
      }
      return evaluateSingleFrame(r, mem, future, past)
    })
}

export async function persistTurnEvaluations(matchId: string, rows: Frame[]): Promise<TurnEvaluation[]> {
  const evals = evaluateTimeline(rows).map((e) => ({ ...e, matchId: e.matchId || matchId }))
  if (evals.length === 0) return evals

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const e of evals) {
      await client.query(
        `INSERT INTO turn_evaluations (
           plan_id, match_id, turn_number, session, ruleset,
           overall_score, execution_score, tactical_score, economy_score, tempo_score,
           horizon_settled, severe_incident, deductions_json, metrics_json, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,NOW())
         ON CONFLICT (plan_id) DO UPDATE SET
           overall_score = EXCLUDED.overall_score,
           execution_score = EXCLUDED.execution_score,
           tactical_score = EXCLUDED.tactical_score,
           economy_score = EXCLUDED.economy_score,
           tempo_score = EXCLUDED.tempo_score,
           horizon_settled = EXCLUDED.horizon_settled,
           severe_incident = EXCLUDED.severe_incident,
           deductions_json = EXCLUDED.deductions_json,
           metrics_json = EXCLUDED.metrics_json,
           updated_at = NOW()`,
        [
          e.planId,
          e.matchId,
          e.turn,
          e.session,
          e.ruleset,
          e.overallScore,
          e.executionScore,
          e.tacticalScore,
          e.economyScore,
          e.tempoScore,
          e.horizonSettled,
          e.severeIncident,
          JSON.stringify(e.deductions),
          JSON.stringify(e.metrics),
        ],
      )
    }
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
