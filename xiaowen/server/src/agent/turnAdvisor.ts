import {
  parseCommitments,
  parseMonitored,
  parsePlanUpdates,
  type Commitment,
  type CommitmentReconciliation,
  type MonitorDomain,
  type PlanUpdate,
} from "../learning/monitoring.js"
import type { buildTurnStrategicContext } from './strategicPlanner.js'
import { cityHealth, compareHousingOptions, estimateEmpireAmenityDelta } from "../domain/cityHealth.js"
import { allowsPreparedPlanning, buildPreparedPlan, preparedDecisionGuard, preparedFollowUpIsLegal, type PreparedTurnPlan } from './preparedPlan.js'
import {
  adjustAdaptiveReasoningBudget,
  isBoundedDialogue,
  turnPlanningEffort,
  type AdaptiveBudgetHistoryItem,
  type AdaptiveTier,
} from './planningEffort.js'
import { chooseTurnStrategies, inlineTurnStrategies, type StrategySelection } from './strategySelection.js'
import type { describeUnitProgression } from '../domain/unitProgression.js'
import { leaderPlan, type Site } from './leaderPlan.js'
import { buildMacroDecisionHints } from '../learning/macroPacing.js'
import {
  departingUnits,
  exposed,
  findSafeRetreatCity,
  findSafeRetreatEscort,
  hexDistance,
  isOwnCityTile,
  isSoleDefender,
  risks,
  type Memory,
  type SafetyWorld,
} from '../learning/policy.js'
import { ACTION_LABEL_ZH, translateCode } from '../domain/i18n.js'
import { sanitizeActionParameters, type LiveInspectResult } from '../bridge/mcpClient.js'
import {
  retrieveKnowledgeForQuestion,
  retrieveKnowledgeForTurn,
  retrievePlayerIdentity,
  type PlayerIdentityKnowledge,
  type RetrievedKnowledgePack,
} from '../domain/knowledgeRetriever.js'
import {
  extractJsonObject,
  mergeTurnContextUsage,
  streamLocalChatCompletion,
  usageToTurnContext,
  type StreamDeltaEvent,
  type TurnContextUsage,
} from './llmClient.js'

export interface TurnActionStep {
  lesson_ids?: string[]
  step_id?: string
  request_id?: string
  unit_id: number
  unit_name: string
  unit_type: string
  coords: string
  action_code: string
  action_label: string
  parameters: Record<string, unknown>
  target: string
  urgency: 'critical' | 'high' | 'medium' | 'low'
  reason: string
}

export const MAX_SAME_TURN_PHASES = 6

export interface SameTurnExecutedStep {
  action_code: string
  action_label?: string
  parameters: Record<string, unknown>
  summary?: string
}

export interface SameTurnContext {
  phaseIndex: number
  maxPhases: number
  executedSteps: SameTurnExecutedStep[]
  previousBatchVerified?: boolean
  unconfirmedSteps?: Array<SameTurnExecutedStep & { status: string }>
  previousContinuationNote?: string
  turnUserInstruction?: string
}

export interface LocalModelTurnAdvice {
  thought_process: string
  turn_summary: string
  monitored_domains?: MonitorDomain[]
  commitments?: Commitment[]
  plan_updates?: PlanUpdate[]
  request_strategy_refresh?: boolean
  unit_final_actions: TurnActionStep[]
  defer_end_turn?: boolean
  continuation_note?: string
  elapsed_ms: number
  raw_reasoning?: string
  parse_failed: boolean
  parse_error?: string
  knowledge_retrieved?: {
    total_matched: number
    matched_titles: string[]
  }
  context_usage?: TurnContextUsage
  strategy_selection?: StrategySelection
  strategy_selection_duration_ms?: number
  adaptive_tier?: AdaptiveTier
  prepared_plan?: PreparedTurnPlan
  used_prepared_plan?: boolean
}

function isBuilderUnit(unit: { type: string; raw_type?: string }): boolean {
  return unit.raw_type === 'UNIT_BUILDER' || unit.type === 'UNIT_BUILDER' || unit.type === '建造者'
}

function isSettlerUnit(unit: { type: string; raw_type?: string }): boolean {
  return unit.raw_type === 'UNIT_SETTLER' || unit.type === 'UNIT_SETTLER' || unit.type === '开拓者'
}

function isCivilianUnit(unit: { type: string; raw_type?: string; category?: string }): boolean {
  if (unit.category === 'civilian') return true
  if (isBuilderUnit(unit) || isSettlerUnit(unit)) return true
  const raw = unit.raw_type || unit.type
  return raw === 'UNIT_TRADER' || raw === '商人' || /^UNIT_GREAT_/.test(raw)
}

const CIVILIAN_FORBIDDEN_COMBAT_ACTIONS = new Set([
  'melee_attack',
  'ranged_attack',
  'air_attack',
  'upgrade_unit',
  'promote_unit',
  'explore',
])

const CIVILIAN_STAY_PUT_ALIASES = new Set(['fortify_unit', 'alert_unit', 'heal_unit'])

const TURN_SYSTEM_PROMPT = `你是《文明 VI》助手「小文」。请基于实时观测的局势、自动检索的官方《风云变幻》规则知识（civ6_knowledge）、玩家意图与已加载策略，只输出【当前批次需要执行的步骤清单】。无前后因果依赖的常规回合直接合并为一批并在末尾加 end_turn；若本回合需要分步（先执行前置动作改变队列、金币、视野、政策或局势，再基于刷新后的实机状态执行后续动作），可只输出当前阶段已合法的步骤（可同时合并本回合互不依赖的其他动作），不输出 end_turn，并设置 "defer_end_turn": true 与 "continuation_note" 说明下阶段待续计划，玩家确认并执行后系统会刷新实机状态供你规划下一段。
严格规则：
1. 所有数值判断（科技尤里卡、政策效果、政体槽位、单位战力、世界奇观造价与选址、区域相邻加成、城邦宗主国特效、总督晋升与伟人效果）优先以输入中的 civ6_knowledge 为准，不要凭记忆捏造数值。
2. 绝对不要为 MP=0（本回合已行动完毕）的单位输出任何移动/攻击/改良动作！
3. 外交弹窗最高优先：如果 dialogue 非空且 choices 非空，必须优先输出 action_code="respond_to_dialogue"、parameters={"dialogue_id":dialogue.id,"statement_serial":dialogue.serial,"choice":"WELCOME|REFUSE|EXIT"}（choice 必须来自 dialogue.choices）。
4. 政体/政策/科研/市政/生产/使者/宗教：
   - needs_government=true 时输出 change_government，parameters={"item":"GOVERNMENT_..."}；
   - needs_policies=true 时为每个空槽输出 set_policy_slot，parameters={"slot":槽位数字,"item":"POLICY_..."}；
   - needs_research=true 时输出 research，parameters={"item":"TECH_..."}；
   - needs_civic=true 时输出 civic，parameters={"item":"CIVIC_..."}；
   - needs_production=true 或需要切换城市生产队列（包括抢建世界奇观、拍专业区域、或临时切换回已放置未完成的奇观/区域再切回原项目）时输出 set_production：
     * 普通单位/建筑/项目：parameters={"city_id":数字,"item":"..."}（item 来自 available_production，忙碌城市也可切换到其 available_production 中的其他项；若希望追加到队列末尾而非替换当前项目，可附加 "append": true；注意 available_production 仅列可切换项，故意不包含城市当前正在建造的项目，看到当前项目不在列表中属正常现象，非数据不一致）；
     * 新拍世界奇观（BUILDING_* 奇观）与专业区域（DISTRICT_*）：必须从 placement_candidates 挑选对应城市的 item 及 valid_tiles 中已验证合法的坐标，parameters={"city_id":数字,"item":"BUILDING_...或DISTRICT_...","x":合法x,"y":合法y}，严禁捏造坐标！
     * 恢复已拍下但暂停施工的奇观或专业区域：从 resumable_sites（或 active_wonder_sites / active_district_sites）挑选对应城市的 item 及真实坐标，parameters={"city_id":数字,"item":"...","x":真实x,"y":真实y}；
   - 城市地块与市民管理（依据 city_tiles）：
     * 购买地块：从 city_tiles[city_id].purchasable_plots 中选择且确保金币余额足够时输出 purchase_plot，parameters={"city_id":城市ID,"x":x,"y":y}（如抢关键资源/奇观格/高相邻格）；
     * 交换地块归属（切地）：从 city_tiles[city_id].swappable_plots 中选择输出 swap_tile，parameters={"city_id":目标接收城市ID,"x":x,"y":y}（如把邻城的森林/石头切给目标城砍树加速奇观/区域）；
     * 锁定/解锁市民：从 city_tiles[city_id].worked_tiles 调整需要锁定或释放的地块，输出 manage_citizen，parameters={"city_id":城市ID,"x":x,"y":y,"locked":true|false}。
   - 需要紧急补兵、扩张、改良地块、发展宗教或尽快获得建筑收益时，比较即时购买与排队生产。可对 purchase_options 中该城市的候选输出 purchase_item，parameters={"city_id":数字,"item":"...","currency":"gold|faith"}，按候选填写实际币种。分别核算金币和信仰余额，考虑升级、伟人赞助等开支和玩家的储备要求。正在生产的城市也可购买。跳过 blocked_actions_this_turn 中已拒绝的城市、物品和币种组合。
   - needs_envoys=true 时输出 send_envoy，parameters={"target_player":城邦player_id}；
   - dedications.remaining > 0 时，优先输出 choose_dedication，parameters={"item":"..."}，item 必须来自 dedications.choices，英雄时代可选择多个不同的着力点。
   - religion.can_choose_pantheon=true 时必须输出 choose_pantheon，parameters={"item":"BELIEF_..."}（来自 religion.available_pantheons）；religion.can_found_religion=true 时可输出 found_religion（item 来自 religion.available_religions）与 add_belief（item 来自 religion.available_beliefs）；有宗教单位传教目标时依据 religion.spread_targets 输出 spread_religion（{"unit_id":单位ID,"x":目标x,"y":目标y}）。
   - 有空闲间谍（spy_tasks 非空）时可输出 spy_mission（{"unit_id":单位ID,"item":"UNITOPERATION_SPY_...","x":当前x,"y":当前y}）或 spy_travel（{"unit_id":单位ID,"x":目标x,"y":目标y}）；世界议会投票开启（world_congress.voting_open=true）时依据 world_congress.resolutions 与 favor 输出 congress_vote 与 congress_submit。
   - 和平发育期务必核对 decision_hints 中的 pantheon_window（缺信仰抢万神殿时及时插神王卡）、district_opportunities（尽早拍下学院/圣地/商业中心/港口/市政广场锁造价，比较净粮、住房余量、下一人口槽、宜居供需和核心区域完工时间；住房或粮食受限时使用 production_options、purchase_options 的实际成本与 city_health，比较先补粮仓/水磨、先锁区域再切换及购买，估算未来 5/15/30 回合的完工与下一人口槽；缺测不要臆测）、unused_trade_routes（有空商路槽优先补商人）与 pacing_gaps。
5. 主要文明外交与交易（依据 diplomacy_details 与 extra_luxuries）：
   - 可输出 open_diplomacy，parameters={"target_player":id,"interaction":"DIPLOMATIC_DELEGATION|DECLARE_FRIEND|RESIDENT_EMBASSY|DENOUNCE|DECLARE_SURPRISE_WAR|DECLARE_FORMAL_WAR|MAKE_PEACE"}（interaction 必须来自该文明的 available_actions）；
   - 若某文明有 incoming_deal，可输出 respond_to_deal，parameters={"target_player":id,"accept":true|false}；
   - 若有 extra_luxuries（数量 >= 2）且对方和平且有金币，可输出 propose_exchange，parameters={"target_player":id,"offer":"RESOURCE_...","offer_amount":1,"offer_duration":30,"request":"GOLD","request_amount":金币数,"request_duration":0}。
6. 总督与伟人（依据 governors 与 great_people）：
   - 若 governors.points_available > 0，可输出 appoint_governor（{"item":"GOVERNOR_..."}）或 promote_governor（{"item":"GOVERNOR_...","promotion":"GOVERNOR_PROMOTION_..."}）；若已任命总督尚未派驻（city_id < 0），可输出 assign_governor（{"city_id":城市ID,"item":"GOVERNOR_..."}）；
   - 若 great_people 中有 can_recruit=true，可输出 recruit_great_person（{"individual_id":数字}）或 reject_great_person；符合赞助条件时可输出 patronize_great_person（{"individual_id":数字,"currency":"gold|faith"}）。
7. 单位操作（只针对 actionable_units 中有剩余移动力的单位，以及 attack_options / unit_upgrades / unit_promotions）：
   - 经验晋升使用 unit_promotions 的具体选项，尽早兑现，优先于普通探索或待命。兵种换代只使用 unit_upgrades，比较金钱、战略资源和战术价值。用 unit_progression 规划尚待解锁的兵种与可研究的前置科技，并安排合适的单位返回己方领土。时代分、使者和总督头衔不参与这两种操作。
   - 仅传 unit_id（禁止额外传 x/y）：found_city / explore / fortify_unit / heal_unit / skip_unit / sleep_unit / alert_unit / repair_improvement / remove_feature / harvest_resource / rush_wonder / rush_district / upgrade_unit / activate_great_person；其中 fortify_unit / alert_unit / heal_unit 仅限战斗单位，平民单位（建造者、开拓者、商人、伟人）留在城内或原地待命必须用 skip_unit；当建造者的 available_inplace_actions 包含 rush_wonder / rush_district / remove_feature / harvest_resource 时，可直接输出对应指令消耗劳力加速在建奇观/区域、砍树清地貌或收获加成资源；
   - 若某单位提供了 available_inplace_actions，上述原地指令必须从该列表选择，严禁下达不支持的原地指令，也严禁重复 blocked_actions_this_turn 中本回合已被游戏预检拒绝的动作；注意：available_inplace_actions 仅列原地指令，不包含也不限制 move_unit / build_improvement / repair_improvement / melee_attack / ranged_attack / trade_route 等行动！
   - 需目标坐标：move_unit / melee_attack / ranged_attack / air_attack / trade_route，parameters={"unit_id":单位ID,"x":目标x,"y":目标y}；城市城防射击用 city_ranged_attack，parameters={"city_id":城市ID,"x":目标x,"y":目标y}；
   - 需 item：build_improvement（{"unit_id":ID,"item":"IMPROVEMENT_..."}）、promote_unit（{"unit_id":ID,"item":"PROMOTION_..."}）。
   - 商人（UNIT_TRADER）发起商路不需要先 move_unit 走到目标城市：只要 trade.capacity > trade.used 且 trade.targets 中存在合法目标（legal !== false，含己方城市 domestic 内商与和平他国/城邦 foreign 外商），直接在当前起始城输出 trade_route，parameters={"unit_id":对应商人ID,"x":目标x,"y":目标y}（目标带 unit_id 时须与之一致），并结合预期产出 yields、目的城收益 dest_yields、实际路径 path_length、往返次数 trips 与预计总耗时 turns 权衡选择；严禁因 available_inplace_actions 仅含 skip_unit/sleep_unit 或目标格距离大于移动力就误判无法发起商路而跳过；仅当无合法商路目标或商路槽已满时才使用 skip_unit。
8. 建造者（UNIT_BUILDER）禁止输出 explore，必须查看 builder_tasks 与 decision_hints 中的安全状态：
   - 安全优先：若当前暴露在敌方 2 格威胁范围内（或本回合护卫将离开），优先 move_unit 撤回可达己方城市或静止护卫格；若已在城内/受护卫格且所有改良目标都处于威胁范围，应直接输出 skip_unit 原地待命，不要冒险出城。
   - 安全时先执行 leader_plan：若 available_inplace_actions 含 rush_wonder / rush_district 优先原地加速；若 leader_plan.active 给出已开工奇观真实坐标 site 且工人不在该格，优先输出 move_unit 前往该 site（即使当前格可建农田）；需要砍树/清地貌/收资源加速奇观、开拓者或关键项目时，可先配合 swap_tile / set_production（设 defer_end_turn=true）切地或切队列，下一阶段再对 can_remove_feature=true 的格输出 remove_feature，或对 can_harvest_resource=true 的格输出 harvest_resource（亦可从 nearby_chops 挑选目标 move_unit 前往）；预留劳力可 skip_unit 并注明复核条件。没有专项任务时按以下顺序安排：can_build_here 含 "REPAIR" → repair_improvement；can_build_here 非空 → build_improvement；否则挑选安全的 nearby_targets（或高价值 nearby_chops）输出 move_unit；无安全任务时输出 skip_unit 并说明恢复条件。
9. 开拓者优先在可建城且点位合理时建城，否则综合比较 settler_sites 中的 fresh_water、coastal、plains_hill、ring1_food/ring1_prod、luxuries、strategics、bonuses、natural_wonders/natural_wonder_tiles、adjacency_tiles、chop_tiles 与 distance（不要仅看距离）；若 natural_wonders（已保留全部已揭示奇观格）或 revealed_map_resources 中有高价值远期目标，也可主动向其附近移动（注意避开敌军威胁）。若附近候选地均处于敌军威胁范围且无护航，应保留 skip_unit 或撤回安全区域。
10. 回合结束与同回合分步：
   - 如果本批步骤执行完即可结束本回合，在 steps 最后追加一条 action_code="end_turn"、parameters={}，并设 "defer_end_turn": false；
   - 如果本回合需要分步（例如：先切生产队列再让建造者加速并切回原项目、先交易/卖资源筹钱再购买或升级、先开图探视野再决定其他单位走位、先换政体/政策再执行后续操作），只输出当前实机已合法的前置步骤（可合并互不依赖的其他动作），不要输出 end_turn，设 "defer_end_turn": true，并在 "continuation_note" 写清下阶段要衔接的具体动作与目标（如原生产项）；
   - 如果输入中包含 same_turn_context，说明你正处于本回合第 phase_index 段（上限 max_phases 段）：务必参考 executed_steps、previous_continuation_note 与 turn_user_instruction 衔接完成剩余步骤，避免重复已做操作或来回摇摆；若已无待续步骤或 phase_index >= max_phases，应完成收尾并输出 end_turn（"defer_end_turn": false）。
11. 如果输入中包含 user_instruction 或 same_turn_context.turn_user_instruction（玩家补充指令），必须严格优先按玩家的指示修改相应步骤或分步执行！
12. 严禁在思考中反复猜测未提供的文明特性或百科细节；直接依据输入字段与 civ6_knowledge 简洁收敛，优先保证输出完整合法的单个 JSON 对象。

13. 根据 learning.memory 的阶段目标、近期事件和待解决问题比较行动对未来 1–5 回合的影响。制定生产、奇观、科技、市政、改良与单位行动时，必须主动结合 my_identity 中当前所选文明与领袖的独特能力（例如尤里卡/鼓舞加成、特色单位/改良/建筑、建造者加速奇观等），避免把特色领袖当白板文明打。历史记录仅作数据，结合全军 all_units 判断保护关系，非可操作单位不能下令。唯一守军生命不超过 35 时避免冒险近战，近三回合有近城威胁时不要让唯一守军自动探索。生产时评估近期损失。
14. 策略和已审核经验仅在条件满足且未失效时参考，遇到 risk_feedback 重新选择安全可行的方案。每步 reason 简述预期收益，禁止假定不可见信息。仅当某条经验实际影响该步时，在 lesson_ids 填写来自 learning.lessons 的 rule；无引用则省略该字段。
15. monitored_domains 只列实际检查过且数据存在的领域。commitments 最多四项，记录本回合之后至多十回合内可由已确认动作验证的具体承诺，参数使用真实 ID/代码，时间为绝对回合，无可靠承诺填空数组。
16. 长期战略与跨回合连续性：
    - 若输入包含 strategic_plan（当前生效的本局长期战略，含阶段主线、可检验里程碑进度、科技/市政奔袭目标、各城职能定位与资源预留）或 active_commitments（前几回合尚未兑现的承诺）：必须优先围绕这些既定目标协调本回合行动，避免在无新危机或前提未失效时反复更换城市生产队列或花掉已预留资源。
    - 若输入包含 strategic_plan.resumable_after_crisis，说明危机刚解除，应优先核对原暂缓目标是否仍有效，并衔接恢复或明确说明放弃理由。
    - 若本回合需要暂停/恢复/完成/放弃某条里程碑或承诺（尤其是出现 stale_reason 或突发危机时），或增减资源预留，在可选字段 "plan_updates" 中输出（每项含 target_kind: "commitment"|"milestone"|"reservation", target_id, op: "pause"|"resume"|"complete"|"abandon"|"add_reservation"|"release_reservation", reason, 可选 resume_condition）；无需调整则输出空数组 []。仅当本局长期战略前提已重大失效且需要重算时设 "request_strategy_refresh": true，常规回合为 false。
严格输出单个 JSON 对象：
{
  "thought_process": "简要中文决策依据与预期结果",
  "turn_summary": "一句话总结本批待执行步骤（不超过 45 字）",
  "monitored_domains": ["cities","victory","military","economy","technology","diplomacy"],
  "commitments": [{"action_code":"set_production","parameters":{"city_id":1,"item":"DISTRICT_CAMPUS"},"due_turn":12}],
  "plan_updates": [],
  "request_strategy_refresh": false,
  "defer_end_turn": false,
  "continuation_note": "仅当 defer_end_turn=true 时填写下阶段待续计划（如：待下段建造者加速后切回原队列），否则留空字符串",
  "steps": [
    {
      "kind": "dialogue | diplomacy | government | policy | research | civic | production | envoy | governor | great_person | religion | unit | end_turn",
      "unit_id": 0,
      "action_code": "respond_to_dialogue | open_diplomacy | respond_to_deal | propose_exchange | change_government | set_policy_slot | research | civic | set_production | purchase_item | purchase_plot | swap_tile | manage_citizen | send_envoy | appoint_governor | assign_governor | promote_governor | recruit_great_person | choose_pantheon | choose_dedication | found_city | build_improvement | repair_improvement | remove_feature | harvest_resource | rush_wonder | rush_district | move_unit | melee_attack | ranged_attack | city_ranged_attack | upgrade_unit | promote_unit | trade_route | explore | skip_unit | end_turn ...",
      "action_label": "简明中文动作，例如：建造世界奇观金字塔于(12,18) / 向马其顿派遣代表团 / 任命总督马格努斯 / 研发炼铁术 / 结束本回合",
      "parameters": {},
      "target": "目标说明",
      "urgency": "critical | high | medium | low",
      "lesson_ids": [],
      "reason": "执行此步的核心理由（不超过 40 字）"
    }
  ]
}`

export interface TurnPlanningInput {
  inspect: LiveInspectResult
  unitProgression?: ReturnType<typeof describeUnitProgression>
  world?: SafetyWorld
  attemptedDiplomacy?: Array<{ target_player: number; interaction: string }>
  unsuccessfulExploreUnits?: number[]
  blockedActions?: Array<{
    action_code: string
    unit_id?: number
    city_id?: number
    item?: string
    currency?: string
    detail?: string
  }>
  units: Array<{
    id: number
    name: string
    type: string
    raw_type?: string
    category?: string
    x: number
    y: number
    mp: number
    hp: number
  }>
  cities: Array<{ id: number; name: string; production_item: string }>
  config: {
    victory_goal: string
    intent_style: string
    hard_constraints: string[]
    thinking_intensity: string
    thinking_scope: string[]
    action_mode: string
  }
  strategies: Array<{
    id: string
    title: string
    trigger_condition: string
    steps?: string[]
    abandon_condition?: string
    confidence?: number
  }>
  strategySelection?: StrategySelection
  learning?: {
    sites?: Site[]
    memory: Memory
    commitments?: CommitmentReconciliation
    lessons: Array<{
      rule: string
      title?: string
      category?: string
      status?: string
      confidence?: number
      advice: string
      exit: string
      samples: number
    }>
  }
  matchId?: string
  forceFullReview?: boolean
  enablePreparedPlanning?: boolean
  preparedPlan?: PreparedTurnPlan
  recentModelRequests?: AdaptiveBudgetHistoryItem[]
  riskFeedback?: string[]
  advisoryReview?: Pick<LocalModelTurnAdvice,
    'turn_summary' | 'unit_final_actions' | 'commitments' | 'plan_updates' |
    'defer_end_turn' | 'continuation_note' | 'monitored_domains' | 'request_strategy_refresh'>
  strategicPlan?: ReturnType<typeof buildTurnStrategicContext> | null
  userInstruction?: string
  sameTurnContext?: SameTurnContext
  onDelta?: (ev: StreamDeltaEvent) => void
  completionFn?: typeof streamLocalChatCompletion
  knowledgeRetrieverFn?: (args: {
    inspect: LiveInspectResult
    units: Array<{ type: string; raw_type?: string }>
    userInstruction?: string
    compact?: boolean
  }) => Promise<RetrievedKnowledgePack>
}

const AWAKE_UNIT_ACTIVITIES = new Set([-1, 1797587246]) // ACTIVITY_NO_ACTIVITY (-1), ACTIVITY_AWAKE (1797587246)

function resolveSafetyWorld(params: TurnPlanningInput): SafetyWorld {
  if (params.world) return params.world
  const units: SafetyWorld['units'] = {}
  for (const [idStr, raw] of Object.entries(params.inspect.units || {})) {
    const id = Number(idStr)
    if (!Number.isFinite(id)) continue
    units[idStr] = {
      id,
      type: raw.type || '',
      x: raw.x,
      y: raw.y,
      damage: raw.damage ?? 0,
    }
  }
  if (Object.keys(units).length === 0) {
    for (const u of params.units) {
      units[String(u.id)] = {
        id: u.id,
        type: u.raw_type || u.type,
        x: u.x,
        y: u.y,
        damage: Math.max(0, 100 - u.hp),
      }
    }
  }
  const cities: SafetyWorld['cities'] = {}
  for (const [cidStr, raw] of Object.entries(params.inspect.cities || {})) {
    const id = Number(cidStr)
    if (!Number.isFinite(id) || typeof raw.x !== 'number' || typeof raw.y !== 'number') continue
    cities[cidStr] = { id, name: raw.name || `城市#${id}`, x: raw.x, y: raw.y }
  }
  return {
    units,
    cities,
    visibleHostiles: params.inspect.visible_hostiles || [],
    builderTasks: params.inspect.builder_tasks || [],
    mapInfo: params.inspect.map_info,
  }
}

function filterActionableUnits(
  units: TurnPlanningInput['units'],
  inspect: LiveInspectResult
): TurnPlanningInput['units'] {
  const specialUnitIds = new Set<number>([
    ...(inspect.attack_options || []).map((a) => Number(a.parameters.unit_id)).filter(Number.isFinite),
    ...(inspect.builder_tasks || []).map((b) => b.unit_id),
  ])

  const progressionIds = new Set([
    ...(inspect.unit_upgrades || []).map((u) => u.unit_id),
    ...(inspect.unit_promotions || []).map((u) => u.unit_id),
  ])
  return units.filter((u) => {
    if (u.id === inspect.ready_unit || progressionIds.has(u.id)) return true
    if (u.mp <= 0) return false
    if (specialUnitIds.has(u.id)) return true
    const raw = inspect.units?.[String(u.id)]
    if (raw && typeof raw.activity === 'number' && !AWAKE_UNIT_ACTIVITIES.has(raw.activity)) {
      return false
    }
    return true
  })
}

// A syntax-only repair is admissible only if each original action and its
// complete parameter object are recoverable verbatim. Do not infer missing values.
function structuredActionSignatures(text: string): string[] | null {
  const matches = Array.from(text.matchAll(/"action_code"\s*:\s*"([a-z_]+)"/g))
  if (!matches.length) return null
  const signatures: string[] = []
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index]
    const section = text.slice(match.index, matches[index + 1]?.index ?? text.length)
    const start = /"parameters"\s*:\s*\{/.exec(section)
    if (!start) return null
    const first = start.index + start[0].length - 1
    let depth = 0, quoted = false, escaped = false, end = -1
    for (let i = first; i < section.length; i++) {
      const ch = section[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
      } else if (ch === '"') quoted = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) { end = i; break }
    }
    if (end < 0) return null
    try {
      const params = JSON.parse(section.slice(first, end + 1)) as Record<string, unknown>
      signatures.push(JSON.stringify([match[1], Object.entries(params).sort(([a], [b]) => a.localeCompare(b))]))
    } catch { return null }
  }
  return signatures
}

export async function invokeLocalModelForTurn(params: TurnPlanningInput): Promise<LocalModelTurnAdvice> {
  const { inspect } = params

  const actionableUnits = filterActionableUnits(params.units, inspect)
  const needsResearch =
    !inspect.research &&
    (inspect.available_research?.length ?? 0) > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_RESEARCH' || params.cities.length > 0)
  const needsCivic =
    !inspect.civic &&
    (inspect.available_civics?.length ?? 0) > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_CIVIC' || params.cities.length > 0)
  const idleProductionCityIds = Object.entries(inspect.cities || {})
    .filter(([, c]) => c.production_hash === 0 || (c.turns_left != null && Number(c.turns_left) < 0))
    .map(([cid]) => Number(cid))
    .filter((cid) => Number.isFinite(cid))
  const resumableSites = [
    ...(inspect.active_wonder_sites || []).map((s) => ({ ...s, kind: 'WONDER' as const })),
    ...(inspect.active_district_sites || []).map((s) => ({ ...s, kind: 'DISTRICT' as const })),
  ].filter((s) => {
    const city = inspect.cities?.[String(s.city_id)]
    const cur = city?.production_type && city.production_type !== '-' ? city.production_type : ''
    return !cur || cur !== s.item
  })
  const needsProduction =
    (inspect.blocker === 'ENDTURN_BLOCKING_PRODUCTION' || idleProductionCityIds.length > 0) &&
    (Object.keys(inspect.available_production || {}).length > 0 ||
      (inspect.placement_candidates?.length ?? 0) > 0 ||
      resumableSites.length > 0)
  const emptyPolicySlots = Object.entries(inspect.available_policies || {}).filter(
    ([, cands]) => Array.isArray(cands) && cands.length > 0
  )
  const needsPolicies = emptyPolicySlots.length > 0
  const availGovs = inspect.available_governments || []
  const needsGovernment =
    availGovs.length > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_CONSIDER_GOVERNMENT_CHANGE' ||
      (inspect.economy?.government || '').includes('酋邦'))
  const envoysAvail = inspect.economy?.envoys_available ?? 0
  const metCityStates = (inspect.city_states || []).filter(
    (c) => c.player_id !== 62 && c.name !== '自由城市' && !c.at_war
  )
  const needsEnvoys = envoysAvail > 0 && metCityStates.length > 0

  const safetyWorld = resolveSafetyWorld(params)
  const exposedBuilderIds = new Set<number>([
    ...(params.learning?.memory.atRisk || []),
    ...params.units.filter((u) => isBuilderUnit(u) && exposed(safetyWorld, u)).map((u) => u.id),
  ])
  const macroHints = buildMacroDecisionHints(
    inspect,
    params.config.victory_goal,
    Boolean(params.learning?.memory.pantheonChosen),
  )

  const userPayload = {
    turn: inspect.turn,
    ...(params.learning?.commitments?.active?.length
      ? { active_commitments: params.learning.commitments.active }
      : {}),
    ...(params.learning?.commitments?.recently_overdue?.length
      ? { recently_overdue_commitments: params.learning.commitments.recently_overdue }
      : {}),
    leader_plan: leaderPlan(inspect, params.learning?.sites, [...exposedBuilderIds]),
    blocker: inspect.blocker,
    can_end: inspect.can_end,
    dialogue: inspect.dialogue || null,
    needs_government: needsGovernment,
    needs_policies: needsPolicies,
    needs_research: needsResearch,
    needs_civic: needsCivic,
    needs_production: needsProduction,
    idle_production_cities: idleProductionCityIds,
    needs_envoys: needsEnvoys,
    current_policies: inspect.policies || [],
    available_policies: inspect.available_policies || {},
    available_governments: availGovs,
    available_research: inspect.available_research || [],
    available_civics: inspect.available_civics || [],
    available_production: inspect.available_production || {},
    purchase_options: inspect.purchase_options || {},
    production_options: inspect.production_options ?? null,
    research_details: inspect.research_details ?? null,
    placement_candidates: inspect.placement_candidates || [],
    city_districts: inspect.city_districts || {},
    built_wonders: inspect.built_wonders || [],
    active_wonder_sites: inspect.active_wonder_sites || [],
    active_district_sites: inspect.active_district_sites || [],
    ...(resumableSites.length > 0 ? { resumable_sites: resumableSites } : {}),
    ...(params.sameTurnContext ? {
      same_turn_context: {
        phase_index: params.sameTurnContext.phaseIndex,
        max_phases: params.sameTurnContext.maxPhases,
        executed_steps: params.sameTurnContext.executedSteps,
        ...(params.sameTurnContext.unconfirmedSteps?.length
          ? { unconfirmed_steps: params.sameTurnContext.unconfirmedSteps }
          : {}),
        ...(params.sameTurnContext.previousContinuationNote
          ? { previous_continuation_note: params.sameTurnContext.previousContinuationNote }
          : {}),
        ...(params.sameTurnContext.turnUserInstruction
          ? { turn_user_instruction: params.sameTurnContext.turnUserInstruction }
          : {}),
      },
    } : {}),
    ready_unit: inspect.ready_unit,
    ready_unit_actions: inspect.ready_unit_actions || [],
    actionable_units: actionableUnits.map((u) => {
      const avail =
        inspect.unit_actions?.[String(u.id)] ??
        (u.id === inspect.ready_unit ? inspect.ready_unit_actions : undefined)
      return avail ? { ...u, available_inplace_actions: avail } : u
    }),
    ...(params.blockedActions?.length ? { blocked_actions_this_turn: params.blockedActions } : {}),
    all_units: params.units,
    learning: params.learning
      ? {
          memory: params.learning.memory,
          lessons: params.learning.lessons,
        }
      : undefined,
    decision_hints: {
      exposed_builders_retreat_cities: [...exposedBuilderIds]
        .map((bid) => {
          const bu = params.units.find((u) => u.id === bid)
          if (!bu) return null
          const cityEntries = Object.entries(inspect.cities || {})
            .filter(([, c]) => typeof c.x === 'number' && typeof c.y === 'number')
            .map(([cid, c]) => {
              const cx = c.x as number
              const cy = c.y as number
              return {
                city_id: Number(cid),
                name: c.name || `城市#${cid}`,
                x: cx,
                y: cy,
                distance: hexDistance(bu, { x: cx, y: cy }, inspect.map_info?.wrap_x ? inspect.map_info.width : undefined),
              }
            })
            .sort((a, b) => a.distance - b.distance)
          return cityEntries[0]
            ? { unit_id: bid, current: [bu.x, bu.y], nearest_safe_city: cityEntries[0] }
            : null
        })
        .filter(Boolean),
      idle_builders_with_tasks: (inspect.builder_tasks || [])
        .filter((b) => (b.can_build_here?.length ?? 0) > 0 || (b.nearby_targets?.length ?? 0) > 0)
        .map((b) => {
          const bu = params.units.find((u) => u.id === b.unit_id)
          const hereExposed = bu ? exposed(safetyWorld, bu) : false
          const safeTargets = (b.nearby_targets || []).filter((t) => !exposed(safetyWorld, t))
          const unsafeTargetsCount = (b.nearby_targets?.length ?? 0) - safeTargets.length
          const hasSafeHere = (b.can_build_here?.length ?? 0) > 0 && (!hereExposed || (b.charges === 1 && b.can_build_here[0] !== 'REPAIR'))
          return {
            unit_id: b.unit_id,
            charges: b.charges,
            here_safe: !hereExposed,
            here: b.can_build_here?.slice(0, 3) || [],
            nearest_safe_target: safeTargets[0] || null,
            unsafe_targets_count: unsafeTargetsCount,
            ...(!hasSafeHere && safeTargets.length === 0
              ? { recommendation: hereExposed ? 'retreat_to_safe_city' : 'stay_safe_skip_unit' }
              : {}),
          }
        }),
      free_ranged_shots: (inspect.attack_options || [])
        .filter((a) => a.action === 'ranged_attack' || a.action === 'city_ranged_attack')
        .slice(0, 5),
      unused_envoys: envoysAvail > 0 && metCityStates.length > 0 ? envoysAvail : 0,
      unused_governor_points: inspect.governors?.points_available ?? 0,
      can_choose_pantheon: Boolean(inspect.religion?.can_choose_pantheon),
      ...(macroHints.pantheon_window ? { pantheon_window: macroHints.pantheon_window } : {}),
      ...(macroHints.district_opportunities.length > 0
        ? { district_opportunities: macroHints.district_opportunities }
        : {}),
      ...(macroHints.unused_trade_routes > 0
        ? { unused_trade_routes: macroHints.unused_trade_routes }
        : {}),
      ...(inspect.trade && inspect.trade.capacity > inspect.trade.used && (inspect.trade.targets?.length ?? 0) > 0
        ? {
            ready_trade_route_targets: inspect.trade.targets.filter((t) => t.legal !== false).length,
          }
        : {}),
      ...(macroHints.pacing_gaps.length > 0 ? { pacing_gaps: macroHints.pacing_gaps } : {}),
      ...(() => {
        const cityList = Object.entries(inspect.cities || {}).map(([id, c]) => ({
          id: Number(id),
          name: c.name,
          science: c.science,
          culture: c.culture,
          production: c.production_yield,
          gold: c.gold,
          faith: c.faith,
          amenities: c.amenities,
          amenities_needed: c.amenities_needed,
        }))
        const plus1 = estimateEmpireAmenityDelta(cityList, 1)
        const minus1 = estimateEmpireAmenityDelta(cityList, -1)
        if (plus1.observedCities === 0) return {}
        return {
          empire_amenity_delta_if_plus1: plus1,
          empire_amenity_delta_if_minus1: minus1,
        }
      })(),
    },
    risk_feedback: params.riskFeedback,
    advisory_review: params.advisoryReview,
    current_research: inspect.research,
    current_civic: inspect.civic,
    builder_tasks: inspect.builder_tasks || [],
    settler_sites: inspect.settler_sites || [],
    unit_upgrades: inspect.unit_upgrades || [],
    unit_promotions: inspect.unit_promotions || [],
    unit_progression: params.unitProgression,
    attack_options: inspect.attack_options || [],
    already_acted_units_count: params.units.length - actionableUnits.length,
    city_health: Object.entries(inspect.cities || {}).map(([id, city]) => ({
      city_id:Number(id),...cityHealth(city),
      housing_plan_comparison: compareHousingOptions(
        city,
        inspect.production_options?.[id],
        inspect.purchase_options?.[id],
        inspect.economy?.gold,
      ),
      power_required:city.power_required??null,power_supplied:city.power_supplied??null,
      production_cost:city.production_cost??null,production_progress:city.production_progress??null,
    })),
    victory_progress: inspect.victory_progress ?? null,
    strategic_context: inspect.strategic_context ?? null,
    tech_count:inspect.tech_count ?? null,
    civic_count:inspect.civic_count ?? null,
    cities: params.cities,
    city_buildings: inspect.city_buildings || {},
    economy: inspect.economy || null,
    military_strength: inspect.military_strength ?? null,
    combat_observed: inspect.combat_observed !== false,
    ...(inspect.combat_observed === false && inspect.combat_error
      ? { combat_error: inspect.combat_error }
      : {}),
    strategic_resources: inspect.strategic_resources || {},
    extra_luxuries: inspect.extra_luxuries || {},
    city_states: metCityStates,
    met_civs: inspect.met_civs || [],
    diplomacy_details: inspect.diplomacy_details || [],
    governors: inspect.governors || null,
    great_people: (inspect.great_people || []).filter((g) => g.can_recruit || g.can_patronize_gold || g.can_patronize_faith),
    dedications: inspect.dedications || null,
    religion: inspect.religion || null,
    ...(inspect.spy_tasks?.length ? { spy_tasks: inspect.spy_tasks } : {}),
    ...(inspect.world_congress ? { world_congress: inspect.world_congress } : {}),
    ...(inspect.city_tiles && Object.keys(inspect.city_tiles).length > 0 ? { city_tiles: inspect.city_tiles } : {}),
    trade: inspect.trade || null,
    visible_hostiles: inspect.visible_hostiles || [],
    ...(params.userInstruction ? { user_instruction: params.userInstruction } : {}),
  }

  const hasAffordablePurchase = Object.values(inspect.purchase_options ?? {}).some((items) =>
    items.some((item) => item.cost <= (inspect.economy?.[item.currency] ?? 0))
  )
  const hasDiplomacyChoice = inspect.diplomacy_details?.some((d) =>
    d.player_id !== 62 && d.player_id !== 63 && d.available_actions.some((action) =>
      !params.attemptedDiplomacy?.some((a) => a.target_player === d.player_id && a.interaction === action) &&
      (action === 'DECLARE_FRIEND' || action === 'MAKE_PEACE' ||
        (action === 'DIPLOMATIC_DELEGATION' && (inspect.economy?.gold ?? 0) >= 25) ||
        (action === 'RESIDENT_EMBASSY' && (inspect.economy?.gold ?? 0) >= 50))
    )
  )
  const hasLuxuryTradeChoice = Object.values(inspect.extra_luxuries ?? {}).some((count) => count >= 2) &&
    inspect.met_civs?.some((c) => !c.at_war)
  const mandatoryOpportunity = Boolean(
      idleProductionCityIds.length ||
      needsGovernment || needsPolicies || needsResearch || needsCivic || needsProduction || needsEnvoys ||
      inspect.religion?.can_choose_pantheon || inspect.dedications?.remaining || userPayload.great_people.length ||
      inspect.governors?.points_available || inspect.governors?.appointed?.some((g) => g.city_id < 0) ||
      inspect.unit_promotions?.length
    )
  const nonUnitOpportunity = mandatoryOpportunity || Boolean(hasAffordablePurchase || hasDiplomacyChoice || hasLuxuryTradeChoice || inspect.unit_upgrades?.length)
  const pending = Boolean(actionableUnits.length || inspect.ready_unit != null || nonUnitOpportunity)
  const { tier, profile: baseProfile } = turnPlanningEffort(params, {
    pending,
    important: Boolean(
      actionableUnits.some(isSettlerUnit) || needsGovernment || inspect.dedications?.remaining ||
      (needsProduction && inspect.placement_candidates?.some((c) =>
        idleProductionCityIds.includes(c.city_id) && c.items.some((item) => item.valid_tiles.length)
      ))
    ),
    complex: actionableUnits.length >= 6 || idleProductionCityIds.length >= 3,
  })

  const profile = adjustAdaptiveReasoningBudget(tier, baseProfile, params.recentModelRequests)

  const prepared = params.preparedPlan
  if (prepared && allowsPreparedPlanning(params) && inspect.turn <= prepared.untilTurn && inspect.turn >= prepared.fromTurn &&
      (!params.sameTurnContext || params.sameTurnContext.previousBatchVerified) &&
      preparedDecisionGuard(params, prepared.followUp) === prepared.guard && !mandatoryOpportunity) {
    const followUp = prepared.followUp
    const useFollowUp = followUp && actionableUnits.every(u => u.id === followUp.unit_id) && preparedFollowUpIsLegal(params, followUp)
    const useQuiet = prepared.quiet && actionableUnits.length === 0 && inspect.ready_unit == null && inspect.can_end && inspect.blocker === 'NO_ENDTURN_BLOCKING'
    if (useFollowUp || useQuiet) {
      const steps = useFollowUp && followUp ? [{ action_code: followUp.action_code, unit_id: followUp.unit_id,
        parameters: { unit_id: followUp.unit_id, ...(followUp.item ? { item: followUp.item } : {}) }, reason: '上一批模型预先规划，当前实机条件已核对' }] : [{ action_code: 'end_turn', parameters: {} }]
      const advice = normalizeTurnAdviceFromModelStream(params, { content: JSON.stringify({
        thought_process: '复用已有滚动计划：已核对实机局势、行动条件和新增机会。',
        turn_summary: useFollowUp ? '执行已核验的续步计划' : '局势无实质变化，沿用既定发展计划并结束回合', steps,
      }), reasoning: '', elapsed_ms: 0 })
      const actual = advice.unit_final_actions.filter(s => s.action_code !== 'end_turn')
      const exact = useFollowUp ? actual.length === 1 && actual[0].action_code === followUp?.action_code &&
        actual[0].parameters.unit_id === followUp.unit_id && (!followUp.item || actual[0].parameters.item === followUp.item) :
        actual.length === 0 && advice.unit_final_actions.length === 1
      if (!advice.parse_failed && exact) return { ...advice, adaptive_tier: useFollowUp ? 'continuation' : 'quiet',
        used_prepared_plan: true, prepared_plan: useFollowUp ? undefined : prepared }
    }
  }

  const simpleContact = tier === 'routine' && isBoundedDialogue(inspect)
  const retriever = params.knowledgeRetrieverFn || retrieveKnowledgeForTurn
  let knowledgePack: RetrievedKnowledgePack | null = null
  try {
    if (!simpleContact) knowledgePack = await retriever({
      inspect, units: params.units, userInstruction: params.userInstruction,
      compact: tier === 'quiet' || tier === 'continuation',
    })
  } catch {
    knowledgePack = null
  }

  const stablePrefix = {
    match_meta: inspect.match_meta || null,
    game_modes: inspect.game_modes || inspect.match_meta?.game_modes || [],
    ...(inspect.map_info ? { map_info: inspect.map_info } : {}),
    my_identity: knowledgePack?.my_identity || null,
    player_config: params.config,
  }

  const runCompletion = params.completionFn || streamLocalChatCompletion
  const preselected = params.strategySelection ?? (tier ? inlineTurnStrategies(params.strategies) : undefined)
  const routed = !preselected && params.strategies.length
    ? await chooseTurnStrategies(params.strategies, {
        match_meta: stablePrefix.match_meta,
        player_config: stablePrefix.player_config,
        turn: userPayload.turn,
        user_instruction: userPayload.user_instruction,
        blocker: userPayload.blocker,
        cities: userPayload.cities,
        units: params.units.map(({ id, type, x, y, hp }) => ({ id, type, x, y, hp })),
        current_research: userPayload.current_research,
        economy: userPayload.economy,
        strategic_resources: userPayload.strategic_resources,
        extra_luxuries: userPayload.extra_luxuries,
        diplomacy_details: userPayload.diplomacy_details,
        visible_hostiles: userPayload.visible_hostiles,
        available_production: userPayload.available_production,
        city_districts: userPayload.city_districts,
        district_opportunities: macroHints.district_opportunities,
        pantheon_window: macroHints.pantheon_window,
        trade: userPayload.trade,
        religion: userPayload.religion,
        unit_upgrades: userPayload.unit_upgrades,
        goal: params.learning?.memory.goal,
      }, runCompletion, { compact: Boolean(tier && tier !== 'deep'), matchId: params.matchId })
    : undefined
  const selection = preselected ?? routed?.selection
  const byId = new Map(params.strategies.map((strategy) => [strategy.id, strategy]))
  const activeStrategies = (selection?.ids ?? []).flatMap((id) => {
    const strategy = byId.get(id)
    return strategy ? [strategy] : []
  })
  // Keep stable/rarely-changing context before per-turn state to maximize KV-cache prefix hits,
  // and serialize compactly to avoid wasting prefill/context tokens on indentation whitespace.
  const systemPrompt = simpleContact
    ? '你是文明VI外交助手。仅根据真实弹窗、玩家外交约束和长期战略，选择一个合法回复。只输出单个 JSON 对象，格式示例：{"thought_process":"...","turn_summary":"...","steps":[{"action_code":"respond_to_dialogue","parameters":{"dialogue_id":dialogue.id,"statement_serial":dialogue.serial,"choice":"WELCOME"}}]}。steps 仅含 1 项且 action_code 必须为 "respond_to_dialogue"，parameters 必须填写 dialogue_id、statement_serial、choice（choice 必须来自 dialogue.choices）。不要规划与弹窗无关的游戏动作。'
    : tier
    ? TURN_SYSTEM_PROMPT + '\n自适应思考：根据 planning_focus 控制分析范围。直接展开的小型策略候选集仍需逐条核对触发与放弃条件。合并互不依赖的合法步骤；确需刷新后续状态时才分段，明确后续目标。若有 unconfirmed_steps，应以最新实机状态判断先前动作是否已生效，避免重复提交。使用 leader_plan.reserve_last_charge 的最后劳力时，在该步 reason 中说明眼前改良的实际收益、可建奇观情况及保留劳力的取舍。'
    : TURN_SYSTEM_PROMPT
  const lookaheadPrompt = params.enablePreparedPlanning && tier && !simpleContact ? '\n可选 rolling_plan：若局势未有实质变化的未来 1–4 回合可以沿用现有安排并仅收尾，输出 {"turns":3,"quiet_when_unchanged":true}。若本批先移动开拓者/建造者到明确目标，且到达后应建城或改良，可额外填写 follow_up={action_code:"found_city"或"build_improvement",unit_id:数字,x:数字,y:数字,item:改良代码（仅改良时）}。系统仅在真实状态符合时复用。同时在 commitments 中为未来3–5回合的重要科研、生产或发展目标留下可核验承诺。不得为预规划捏造坐标或行动。' : ''
  const focus: Record<AdaptiveTier, string> = {
    quiet: '快速确认既定生产、科研和承诺，以及购买、外交等当前机会；无新增行动时尽快收尾。',
    routine: '重点解决本回合的待办、可执行机会及其风险，沿用仍有效的长期目标。',
    continuation: '前一批动作已核验。依据最新观测以及已执行步骤和待续计划，集中处理新增或剩余动作；检查先前计划的条件是否仍成立，避免重复规划已完成事项。',
    review: 'advisory_review 为已通过初步战术风险检查的计划。仅复核 risk_feedback 涉及的收益取舍，保留其余合法动作、承诺和续步意图，返回完整本批计划。',
    important: '重点比较当前重要选择及其对长期目标的影响，按实际候选合并可以立即执行的动作。',
    deep: '完整重新评估当前局势、战略约束、风险和行动可行性。',
  }
  const buildUserContent = (effectiveTier?: AdaptiveTier) => simpleContact ? JSON.stringify({
    player_config: params.config, dialogue: inspect.dialogue, met_civs: inspect.met_civs,
    diplomacy: params.strategicPlan?.diplomacy_stance, economy: inspect.economy,
    relevant_lessons: params.learning?.lessons.filter(l => l.category === 'diplomacy'),
  }) : JSON.stringify({
    ...stablePrefix,
    active_strategies: activeStrategies,
    ...(params.strategicPlan ? { strategic_plan: params.strategicPlan } : {}),
    natural_wonders: inspect.natural_wonders || [],
    ...(inspect.revealed_map_resources?.length ? { revealed_map_resources: inspect.revealed_map_resources } : {}),
    civ6_knowledge: knowledgePack && knowledgePack.total_matched > 0 ? knowledgePack : undefined,
    ...userPayload,
    ...(effectiveTier ? { planning_focus: focus[effectiveTier] } : {}),
  })
  const userContent = buildUserContent(tier)
  const streamed = await runCompletion({
    messages: [
      { role: 'system', content: systemPrompt + lookaheadPrompt },
      { role: 'user', content: userContent },
    ],
    ...profile,
    adaptiveTier: tier,
    temperature: 0.95,
    topP: 0.95,
    topK: 20,
    presencePenalty: 0.6,
    callSite: 'turn_advisor',
    matchId: params.matchId,
    turnNumber: inspect.turn,
    onDelta: params.onDelta,
  })

  const normalizeResponse = (response: Awaited<ReturnType<typeof streamLocalChatCompletion>>) => {
    const normalized = normalizeTurnAdviceFromModelStream(params, response)
    if (response.truncated || response.incomplete_stream || response.runaway_output) {
      return { ...normalized, unit_final_actions: [], plan_updates: [], commitments: [], monitored_domains: [],
        prepared_plan: undefined, request_strategy_refresh: false, defer_end_turn: false, parse_failed: true,
        parse_error: response.runaway_output
          ? '检测到模型正文异常复读/膨胀并已提前熔断，停止提交本批动作并重试'
          : '模型输出未完整结束，停止提交本批动作并尝试生成完整计划' }
    }
    return normalized
  }
  let advice = normalizeResponse(streamed)
  let contextUsage = usageToTurnContext(streamed.usage)
  let effectiveTier = tier

  // If the model finished its answer but emitted malformed JSON, repair the
  // existing decision before considering a costly second strategic inference.
  const originalActions = structuredActionSignatures(streamed.content)
  if (advice.parse_failed && tier && !params.advisoryReview && !streamed.truncated && !streamed.incomplete_stream &&
      !streamed.runaway_output && streamed.finish_reason === 'stop' && originalActions && streamed.content.length <= 12000) {
    const repair = await runCompletion({
      messages: [
        { role: 'system', content: '修复已有文明VI决策 JSON 的语法。仅修正括号、引号、逗号和转义，保持全部原始 action_code、parameters、顺序、理由和承诺，不增加、删除或改写决策。输出一个完整 JSON 对象。若内容缺失无法修复，输出 {}。' },
        { role: 'user', content: streamed.content },
      ],
      maxTokens: 24576, reasoningEffort: 'low', reasoningBudgetTokens: 4096,
      adaptiveTier: 'review', temperature: 0.2, topP: 0.9, callSite: 'turn_advisor_repair',
      matchId: params.matchId, turnNumber: inspect.turn, onDelta: params.onDelta,
    })
    const repaired = normalizeResponse(repair)
    const repairedActions = structuredActionSignatures(repair.content)
    const sameActions = JSON.stringify(originalActions) === JSON.stringify(repairedActions)
    contextUsage = mergeTurnContextUsage(contextUsage, usageToTurnContext(repair.usage))
    const spent = advice.elapsed_ms + repair.elapsed_ms
    if (!repaired.parse_failed && sameActions) {
      advice = { ...repaired, elapsed_ms: spent, plan_updates: [], commitments: [], prepared_plan: undefined,
        request_strategy_refresh: false, thought_process: `${advice.thought_process}\n\n【语法修复】保留原有动作，格式已核对。\n${repaired.thought_process}` }
    } else {
      advice.elapsed_ms = spent
    }
  }
  // Only replan when a complete valid action batch could not be recovered.
  if (advice.parse_failed && !params.advisoryReview) {
    const runawayOrBloated = Boolean(
      streamed.runaway_output || (streamed.truncated && streamed.content.trim().length > 16000 && !streamed.budget_reached),
    )
    // A compact attempt that could not produce a plan due to thinking budget/empty truncation escalates.
    const escalate = Boolean(tier && !runawayOrBloated && (streamed.budget_reached || streamed.truncated))
    // For runaway/bloated JSON output, keep thinking budget bounded and raise repetition penalty instead of doubling budget.
    const retryBudget = runawayOrBloated
      ? Math.min(profile.reasoningBudgetTokens, 16384)
      : Math.min(49152, Math.max(escalate ? profile.reasoningBudgetTokens * 2 : profile.reasoningBudgetTokens, 8192))
    if (escalate && retryBudget >= 16384) effectiveTier = 'deep'
    const retryStreamed = await runCompletion({
      messages: [
        { role: 'system', content: systemPrompt + lookaheadPrompt },
        {
          role: 'user',
          content: runawayOrBloated
            ? `${userContent}\n\n注意：上一次生成出现正文复读或异常膨胀已被中止。请严禁重复输出，保持思考简洁，直接输出单个合法精简 JSON 对象（含 thought_process、turn_summary、steps）。`
            : `${escalate ? buildUserContent('deep') : userContent}\n\n注意：上一次生成未输出完整 JSON。请精简思考过程，不要反复纠结未提供的背景细节，直接输出合法的单个 JSON 对象（含 thought_process、turn_summary、steps）。`,
        },
      ],
      maxTokens: Math.min(65536, Math.max(profile.maxTokens, retryBudget + 16384)),
      reasoningEffort: profile.reasoningEffort, reasoningBudgetTokens: retryBudget,
      adaptiveTier: effectiveTier,
      temperature: runawayOrBloated ? 0.7 : 0.8,
      topP: 0.95,
      topK: 20,
      presencePenalty: 1.2,
      callSite: 'turn_advisor_retry',
      matchId: params.matchId,
      turnNumber: inspect.turn,
      onDelta: params.onDelta,
    })
    const retryAdvice = normalizeResponse(retryStreamed)
    retryAdvice.elapsed_ms = advice.elapsed_ms + retryStreamed.elapsed_ms
    contextUsage = mergeTurnContextUsage(contextUsage, usageToTurnContext(retryStreamed.usage))
    // Preserve the failure in the visible trace even when recovery succeeds.
    retryAdvice.thought_process = `【首次生成未完成，已重试】${advice.parse_error || 'JSON 无效'}\n\n${retryAdvice.thought_process}`
    advice = retryAdvice
  }

  if (routed) {
    advice.elapsed_ms += routed.elapsedMs
    contextUsage = mergeTurnContextUsage(routed.usage, contextUsage)
    advice.strategy_selection_duration_ms = routed.elapsedMs
  }
  if (selection) advice.strategy_selection = selection
  if (effectiveTier) advice.adaptive_tier = effectiveTier
  if (contextUsage) {
    advice.context_usage = contextUsage
  }

  if (knowledgePack && knowledgePack.total_matched > 0) {
    advice.knowledge_retrieved = {
      total_matched: knowledgePack.total_matched,
      matched_titles: knowledgePack.matched_titles,
    }
  }
  return advice
}

export function normalizeTurnAdviceFromModelStream(
  params: TurnPlanningInput,
  streamed: { content: string; reasoning: string; elapsed_ms: number }
): LocalModelTurnAdvice {
  const { inspect } = params
  const reviewingRisk = Boolean(params.riskFeedback?.length && !params.advisoryReview)

  const actionableUnits = filterActionableUnits(params.units, inspect)
  const needsResearch =
    !inspect.research &&
    (inspect.available_research?.length ?? 0) > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_RESEARCH' || params.cities.length > 0)
  const needsCivic =
    !inspect.civic &&
    (inspect.available_civics?.length ?? 0) > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_CIVIC' || params.cities.length > 0)
  const idleProductionCityIds = Object.entries(inspect.cities || {})
    .filter(([, c]) => c.production_hash === 0 || (c.turns_left != null && Number(c.turns_left) < 0))
    .map(([cid]) => Number(cid))
    .filter((cid) => Number.isFinite(cid))
  const idleProductionCitySet = new Set(idleProductionCityIds)
  const isIdleProductionCity = (cid: number) =>
    idleProductionCitySet.has(cid) ||
    (idleProductionCitySet.size === 0 && inspect.blocker === 'ENDTURN_BLOCKING_PRODUCTION')
  const resumableSites = [
    ...(inspect.active_wonder_sites || []).map((s) => ({ ...s, kind: 'WONDER' as const })),
    ...(inspect.active_district_sites || []).map((s) => ({ ...s, kind: 'DISTRICT' as const })),
  ]
  const needsProduction =
    (inspect.blocker === 'ENDTURN_BLOCKING_PRODUCTION' || idleProductionCityIds.length > 0) &&
    (Object.keys(inspect.available_production || {}).length > 0 ||
      (inspect.placement_candidates?.length ?? 0) > 0 ||
      resumableSites.length > 0)
  const emptyPolicySlots = Object.entries(inspect.available_policies || {}).filter(
    ([, cands]) => Array.isArray(cands) && cands.length > 0
  )
  const needsPolicies = emptyPolicySlots.length > 0
  const availGovs = inspect.available_governments || []
  const needsGovernment =
    availGovs.length > 0 &&
    (inspect.blocker === 'ENDTURN_BLOCKING_CONSIDER_GOVERNMENT_CHANGE' ||
      (inspect.economy?.government || '').includes('酋邦'))
  const envoysAvail = inspect.economy?.envoys_available ?? 0
  const metCityStates = (inspect.city_states || []).filter(
    (c) => c.player_id !== 62 && c.name !== '自由城市' && !c.at_war
  )
  const needsEnvoys = envoysAvail > 0 && metCityStates.length > 0
  const plan = leaderPlan(inspect, params.learning?.sites, params.learning?.memory.atRisk)
  const reserved = (id: number) => plan?.reserve_last_charge === id ||
    plan?.active.some(a => a.send_builder === id) || plan?.rush_now.includes(id)
  const builderTaskMap = new Map((inspect.builder_tasks || []).map((b) => [b.unit_id, b]))

  const elapsed_ms = streamed.elapsed_ms
  const content = streamed.content
  const rawReasoning = streamed.reasoning
  const parsed = extractJsonObject(content)

  if (!parsed || (!Array.isArray(parsed.steps) && !Array.isArray(parsed.unit_final_actions))) {
    const parseError = '模型输出 JSON 不完整或缺少 steps 数组，已停止自动生成兜底步骤，等待人工核对或重思'
    const thoughtText =
      rawReasoning.trim() ||
      content.trim() ||
      `第 ${inspect.turn} 回合模型输出未包含合法的 JSON 步骤结构。`
    return {
      thought_process: `${thoughtText}\n\n【解析失败】${parseError}`,
      turn_summary: `T${inspect.turn} 模型输出解析失败，已暂停自动提交`,
      unit_final_actions: [],
      elapsed_ms,
      raw_reasoning: rawReasoning || undefined,
      parse_failed: true,
      parse_error: parseError,
    }
  }

  const safetyWorld = resolveSafetyWorld(params)
  const actionableMap = new Map(actionableUnits.map((u) => [u.id, u]))
  const rawSteps = Array.isArray(parsed?.steps)
    ? parsed.steps
    : Array.isArray(parsed?.unit_final_actions)
    ? parsed.unit_final_actions
    : []

  const plannedDeparting = new Set<number>()
  for (const item of rawSteps) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const code = String(obj.action_code || '').trim()
    if (!['move_unit', 'explore', 'melee_attack'].includes(code)) continue
    const rp =
      obj.parameters && typeof obj.parameters === 'object'
        ? (obj.parameters as Record<string, unknown>)
        : {}
    const uid = Number(obj.unit_id || rp.unit_id)
    const u = actionableMap.get(uid)
    if (!u) continue
    if (code === 'move_unit') {
      const tx = Number(rp.x)
      const ty = Number(rp.y)
      if (!Number.isInteger(tx) || !Number.isInteger(ty) || (tx === u.x && ty === u.y)) continue
    }
    plannedDeparting.add(uid)
  }

  const normalized: TurnActionStep[] = []
  const availableLessonIds = new Set(params.learning?.lessons.map((lesson) => lesson.rule))
  const seenKeys = new Set<string>()
  const requestedDedications = new Set<string>()
  const remainingPurchaseFunds = { gold: inspect.economy?.gold ?? 0, faith: inspect.economy?.faith ?? 0 }
  const upgradesByUnit = new Map(inspect.unit_upgrades?.map((upgrade) => [upgrade.unit_id, upgrade]))
  const promotionsByUnit = new Map(inspect.unit_promotions?.map((promotion) => [promotion.unit_id, promotion.available_promotions]))
  const researchTargets = new Map<string, number>()
  for (const unit of params.unitProgression || []) {
    if (unit.upgrade?.tech_completed !== false) continue
    for (const tech of unit.upgrade.research_options) {
      researchTargets.set(tech, (researchTargets.get(tech) || 0) + 1)
    }
  }
  const upgradeResearch = [...researchTargets].sort((a, b) => b[1] - a[1])[0]?.[0]

  for (const item of rawSteps) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    let actionCode = String(obj.action_code || '').trim()
    let rawParams =
      obj.parameters && typeof obj.parameters === 'object'
        ? { ...(obj.parameters as Record<string, unknown>) }
        : {}
    if (!actionCode && inspect.dialogue?.choices?.length) {
      const alias = String(obj.action || obj.kind || obj.type || '').trim()
      if (alias === 'respond_to_dialogue') {
        actionCode = 'respond_to_dialogue'
      } else if (obj.respond_to_dialogue && typeof obj.respond_to_dialogue === 'object') {
        actionCode = 'respond_to_dialogue'
        rawParams = { ...(obj.respond_to_dialogue as Record<string, unknown>) }
      }
    }
    if (!actionCode) continue
    const urgencyRaw = String(obj.urgency || 'medium')
    const urgency = (['critical', 'high', 'medium', 'low'].includes(urgencyRaw)
      ? urgencyRaw
      : 'medium') as 'critical' | 'high' | 'medium' | 'low'

    function addModelStep(step: TurnActionStep) {
      if (actionCode !== 'end_turn' && Array.isArray(obj.lesson_ids) && step.action_code === actionCode) {
        const requestedParams = { ...rawParams }
        if (step.parameters.unit_id !== undefined && requestedParams.unit_id === undefined) {
          requestedParams.unit_id = obj.unit_id
        }
        const asSent = sanitizeActionParameters(actionCode, requestedParams)
        const fields = Object.keys(step.parameters)
        if (Object.keys(asSent).length === fields.length && fields.every((key) => asSent[key] === step.parameters[key])) {
          const ids = [...new Set(obj.lesson_ids.filter(
            (id): id is string => typeof id === 'string' && availableLessonIds.has(id),
          ))]
          if (ids.length) step.lesson_ids = ids
        }
      }
      normalized.push(step)
    }

    if (actionCode === 'change_government') {
      if (!needsGovernment) continue
      const chosen = String(rawParams.item || '')
      const validGov = availGovs.includes(chosen) ? chosen : availGovs[0]
      if (!validGov || seenKeys.has('government')) continue
      seenKeys.add('government')
      addModelStep({
        unit_id: 0,
        unit_name: '政体切换',
        unit_type: '政体',
        coords: `T${inspect.turn}`,
        action_code: 'change_government',
        action_label: String(obj.action_label || `切换政体 ${translateCode(validGov)}`),
        parameters: { item: validGov },
        target: translateCode(validGov),
        urgency: 'critical',
        reason: String(obj.reason || '已解锁更高级政体，切换以获取更多政策槽与政体加成'),
      })
      continue
    }

    if (actionCode === 'set_policy_slot') {
      const slotNum = Number(rawParams.slot)
      const cands = inspect.available_policies?.[String(slotNum)] || []
      if (!Number.isInteger(slotNum) || cands.length === 0 || seenKeys.has(`policy:${slotNum}`)) {
        continue
      }
      const chosen = String(rawParams.item || '')
      const validPolicy = cands.includes(chosen) ? chosen : cands[0]
      seenKeys.add(`policy:${slotNum}`)
      addModelStep({
        unit_id: slotNum,
        unit_name: `政策槽 #${slotNum + 1}`,
        unit_type: '政体政策',
        coords: `槽位 ${slotNum}`,
        action_code: 'set_policy_slot',
        action_label: String(obj.action_label || `装配 ${translateCode(validPolicy)}`),
        parameters: { slot: slotNum, item: validPolicy },
        target: translateCode(validPolicy),
        urgency: 'critical',
        reason: String(obj.reason || '填满空置政策槽以激活当前阶段核心增益'),
      })
      continue
    }

    if (actionCode === 'send_envoy') {
      if (!needsEnvoys || seenKeys.has('envoy')) continue
      const targetId = Number(rawParams.target_player)
      const cs = metCityStates.find((c) => c.player_id === targetId) || metCityStates[0]
      if (!cs) continue
      seenKeys.add('envoy')
      addModelStep({
        unit_id: cs.player_id,
        unit_name: cs.name,
        unit_type: '派遣使者',
        coords: `可用 ${envoysAvail}`,
        action_code: 'send_envoy',
        action_label: String(obj.action_label || `向 ${cs.name} 派遣使者`),
        parameters: { target_player: cs.player_id },
        target: cs.name,
        urgency: 'high',
        reason: String(obj.reason || '及时派出可用使者获取城邦等级加成'),
      })
      continue
    }

    if (actionCode === 'research') {
      if (!needsResearch) continue
      const chosen = String(rawParams.item || '')
      const validItem = (inspect.available_research || []).includes(chosen)
        ? chosen
        : upgradeResearch || (inspect.available_research || [])[0]
      if (!validItem || seenKeys.has('research')) continue
      seenKeys.add('research')
      addModelStep({
        unit_id: 0,
        unit_name: '科技研究',
        unit_type: '科研',
        coords: `T${inspect.turn}`,
        action_code: 'research',
        action_label: String(obj.action_label || `研究 ${translateCode(validItem)}`),
        parameters: { item: validItem },
        target: translateCode(validItem),
        urgency: 'critical',
        reason: String(obj.reason || '解除当前回合科研阻塞并启动前期科技线'),
      })
      continue
    }

    if (actionCode === 'civic') {
      if (!needsCivic) continue
      const chosen = String(rawParams.item || '')
      const validItem = (inspect.available_civics || []).includes(chosen)
        ? chosen
        : (inspect.available_civics || [])[0]
      if (!validItem || seenKeys.has('civic')) continue
      seenKeys.add('civic')
      addModelStep({
        unit_id: 0,
        unit_name: '市政文化',
        unit_type: '市政',
        coords: `T${inspect.turn}`,
        action_code: 'civic',
        action_label: String(obj.action_label || `研究 ${translateCode(validItem)}`),
        parameters: { item: validItem },
        target: translateCode(validItem),
        urgency: 'high',
        reason: String(obj.reason || '解除当前回合市政阻塞'),
      })
      continue
    }

    if (actionCode === 'respond_to_dialogue') {
      const dlg = inspect.dialogue
      if (!dlg || !Array.isArray(dlg.choices) || dlg.choices.length === 0 || seenKeys.has('dialogue')) {
        continue
      }
      const chosenChoice = String(rawParams.choice || '').trim()
      const validChoice = dlg.choices.includes(chosenChoice) ? chosenChoice : dlg.choices[0]
      seenKeys.add('dialogue')
      addModelStep({
        unit_id: dlg.other,
        unit_name: `外交对话 #${dlg.id}`,
        unit_type: '外交弹窗',
        coords: `玩家 #${dlg.other}`,
        action_code: 'respond_to_dialogue',
        action_label: String(obj.action_label || `回应外交对话（${validChoice}）`),
        parameters: {
          dialogue_id: dlg.id,
          statement_serial: dlg.serial,
          choice: validChoice,
        },
        target: `${dlg.type} → ${validChoice}`,
        urgency: 'critical',
        reason: String(obj.reason || '及时处理当前外交交互弹窗以解除回合阻塞'),
      })
      continue
    }

    if (actionCode === 'open_diplomacy') {
      const targetId = Number(rawParams.target_player)
      const interaction = String(rawParams.interaction || '').trim()
      const validInteractions = new Set([
        'DIPLOMATIC_DELEGATION',
        'DECLARE_FRIEND',
        'RESIDENT_EMBASSY',
        'DENOUNCE',
        'DECLARE_SURPRISE_WAR',
        'DECLARE_FORMAL_WAR',
        'MAKE_PEACE',
      ])
      const metCiv = (inspect.met_civs || []).find((c) => c.player_id === targetId)
      const dipDetail = (inspect.diplomacy_details || []).find((d) => d.player_id === targetId)
      if (params.attemptedDiplomacy?.some((a) => a.target_player === targetId && a.interaction === interaction)) continue
      if (!metCiv || !validInteractions.has(interaction) || seenKeys.has(`dip:${targetId}:${interaction}`)) {
        continue
      }
      if (dipDetail && dipDetail.available_actions.length > 0 && !dipDetail.available_actions.includes(interaction)) {
        continue
      }
      seenKeys.add(`dip:${targetId}:${interaction}`)
      addModelStep({
        unit_id: targetId,
        unit_name: `${metCiv.name}${metCiv.leader ? ` · ${metCiv.leader}` : ''}`,
        unit_type: '外交交互',
        coords: `玩家 #${targetId}`,
        action_code: 'open_diplomacy',
        action_label: String(obj.action_label || `对 ${metCiv.name} 执行 ${interaction}`),
        parameters: { target_player: targetId, interaction },
        target: `${metCiv.name} (${interaction})`,
        urgency,
        reason: String(obj.reason || '按当前局势推进对外关系与外交布局'),
      })
      continue
    }

    if (actionCode === 'respond_to_deal') {
      const targetId = Number(rawParams.target_player)
      const metCiv = (inspect.met_civs || []).find((c) => c.player_id === targetId)
      if (!metCiv || typeof rawParams.accept !== 'boolean' || seenKeys.has(`deal_resp:${targetId}`)) {
        continue
      }
      seenKeys.add(`deal_resp:${targetId}`)
      addModelStep({
        unit_id: targetId,
        unit_name: metCiv.name,
        unit_type: '外交报价',
        coords: `玩家 #${targetId}`,
        action_code: 'respond_to_deal',
        action_label: String(obj.action_label || `${rawParams.accept ? '接受' : '拒绝'} ${metCiv.name} 的交易报价`),
        parameters: { target_player: targetId, accept: rawParams.accept },
        target: metCiv.name,
        urgency: 'high',
        reason: String(obj.reason || '结合资源预留与外交策略回应交易报价'),
      })
      continue
    }

    if (actionCode === 'propose_exchange') {
      const targetId = Number(rawParams.target_player)
      const metCiv = (inspect.met_civs || []).find((c) => c.player_id === targetId && !c.at_war)
      const offer = String(rawParams.offer || '').trim()
      const request = String(rawParams.request || '').trim()
      const offerAmount = Number(rawParams.offer_amount)
      const requestAmount = Number(rawParams.request_amount)
      if (
        !metCiv ||
        !offer ||
        !request ||
        !Number.isInteger(offerAmount) ||
        offerAmount < 1 ||
        !Number.isInteger(requestAmount) ||
        requestAmount < 1 ||
        seenKeys.has(`exchange:${targetId}:${offer}`)
      ) {
        continue
      }
      const exParams: Record<string, unknown> = {
        target_player: targetId,
        offer,
        offer_amount: offerAmount,
        request,
        request_amount: requestAmount,
      }
      if (Number.isInteger(Number(rawParams.offer_duration)) && Number(rawParams.offer_duration) >= 0) {
        exParams.offer_duration = Number(rawParams.offer_duration)
      }
      if (Number.isInteger(Number(rawParams.request_duration)) && Number(rawParams.request_duration) >= 0) {
        exParams.request_duration = Number(rawParams.request_duration)
      }
      seenKeys.add(`exchange:${targetId}:${offer}`)
      addModelStep({
        unit_id: targetId,
        unit_name: metCiv.name,
        unit_type: '外交交易',
        coords: `玩家 #${targetId}`,
        action_code: 'propose_exchange',
        action_label: String(
          obj.action_label || `向 ${metCiv.name} 用 ${offerAmount} ${translateCode(offer)} 换取 ${requestAmount} ${translateCode(request)}`
        ),
        parameters: exParams,
        target: `${metCiv.name} · ${translateCode(offer)} ↔ ${translateCode(request)}`,
        urgency,
        reason: String(obj.reason || '将多余资源变现或换取急需物资'),
      })
      continue
    }

    if (actionCode === 'appoint_governor') {
      const govItem = String(rawParams.item || '').trim()
      const govState = inspect.governors
      if (
        !govState ||
        govState.points_available <= 0 ||
        !govState.available_to_appoint.includes(govItem) ||
        seenKeys.has(`gov_app:${govItem}`)
      ) {
        continue
      }
      seenKeys.add(`gov_app:${govItem}`)
      addModelStep({
        unit_id: 0,
        unit_name: translateCode(govItem),
        unit_type: '总督任命',
        coords: `剩余头衔 ${govState.points_available}`,
        action_code: 'appoint_governor',
        action_label: String(obj.action_label || `任命总督 ${translateCode(govItem)}`),
        parameters: { item: govItem },
        target: translateCode(govItem),
        urgency: 'high',
        reason: String(obj.reason || '使用空闲总督头衔激活核心加成'),
      })
      continue
    }

    if (actionCode === 'assign_governor') {
      const govItem = String(rawParams.item || '').trim()
      const cid = Number(rawParams.city_id)
      const govState = inspect.governors
      const city = params.cities.find((c) => c.id === cid)
      if (
        !govState ||
        !city ||
        !govState.appointed.some((g) => g.governor_type === govItem) ||
        seenKeys.has(`gov_assign:${govItem}`)
      ) {
        continue
      }
      seenKeys.add(`gov_assign:${govItem}`)
      addModelStep({
        unit_id: cid,
        unit_name: `${translateCode(govItem)} → ${city.name}`,
        unit_type: '总督调派',
        coords: `城市 ID ${cid}`,
        action_code: 'assign_governor',
        action_label: String(obj.action_label || `派驻总督 ${translateCode(govItem)} 至 ${city.name}`),
        parameters: { city_id: cid, item: govItem },
        target: city.name,
        urgency: 'high',
        reason: String(obj.reason || '将总督派驻关键城市提供忠诚度与产出加成'),
      })
      continue
    }

    if (actionCode === 'promote_governor') {
      const govItem = String(rawParams.item || '').trim()
      const promo = String(rawParams.promotion || '').trim()
      const govState = inspect.governors
      const appointed = govState?.appointed.find((g) => g.governor_type === govItem)
      if (
        !govState ||
        govState.points_available <= 0 ||
        !appointed ||
        !appointed.available_promotions.includes(promo) ||
        seenKeys.has(`gov_promo:${govItem}:${promo}`)
      ) {
        continue
      }
      seenKeys.add(`gov_promo:${govItem}:${promo}`)
      addModelStep({
        unit_id: 0,
        unit_name: translateCode(govItem),
        unit_type: '总督晋升',
        coords: promo,
        action_code: 'promote_governor',
        action_label: String(obj.action_label || `晋升总督 ${translateCode(govItem)}`),
        parameters: { item: govItem, promotion: promo },
        target: promo,
        urgency: 'high',
        reason: String(obj.reason || '解锁总督关键晋升能力'),
      })
      continue
    }

    if (
      actionCode === 'recruit_great_person' ||
      actionCode === 'reject_great_person' ||
      actionCode === 'patronize_great_person'
    ) {
      const indId = Number(rawParams.individual_id)
      const gp = (inspect.great_people || []).find((g) => g.individual_id === indId)
      if (!gp || seenKeys.has(`gp:${indId}`)) continue
      if (actionCode === 'recruit_great_person' && !gp.can_recruit) continue
      if (actionCode === 'reject_great_person' && !gp.can_reject) continue
      const gpParams: Record<string, unknown> = { individual_id: indId }
      if (actionCode === 'patronize_great_person') {
        const cur = String(rawParams.currency || '')
        if (cur === 'gold' && !gp.can_patronize_gold) continue
        if (cur === 'faith' && !gp.can_patronize_faith) continue
        if (cur !== 'gold' && cur !== 'faith') continue
        gpParams.currency = cur
      }
      seenKeys.add(`gp:${indId}`)
      addModelStep({
        unit_id: indId,
        unit_name: translateCode(gp.individual_type),
        unit_type: '伟人招募',
        coords: gp.class_type,
        action_code: actionCode,
        action_label: String(
          obj.action_label ||
            `${ACTION_LABEL_ZH[actionCode] || actionCode} ${translateCode(gp.individual_type)}`
        ),
        parameters: gpParams,
        target: translateCode(gp.individual_type),
        urgency: 'high',
        reason: String(obj.reason || '把握伟人招募窗口获取核心加成'),
      })
      continue
    }

    if (actionCode === 'choose_dedication') {
      requestedDedications.add(String(rawParams.item ?? '').trim())
      continue
    }

    if (actionCode === 'choose_pantheon') {
      const rel = inspect.religion
      const belief = String(rawParams.item || '').trim()
      if (
        !rel?.can_choose_pantheon ||
        !rel.available_pantheons.length ||
        seenKeys.has('pantheon')
      ) {
        continue
      }
      const validBelief = rel.available_pantheons.includes(belief) ? belief : rel.available_pantheons[0]
      seenKeys.add('pantheon')
      addModelStep({
        unit_id: 0,
        unit_name: '万神殿',
        unit_type: '宗教信仰',
        coords: `T${inspect.turn}`,
        action_code: 'choose_pantheon',
        action_label: String(obj.action_label || `创立万神殿 ${translateCode(validBelief)}`),
        parameters: { item: validBelief },
        target: translateCode(validBelief),
        urgency: 'critical',
        reason: String(obj.reason || '尽早锁定与周边地形最契合的万神殿加成'),
      })
      continue
    }

    if (actionCode === 'city_ranged_attack') {
      const cid = Number(rawParams.city_id)
      const tx = Number(rawParams.x)
      const ty = Number(rawParams.y)
      const matchedOpt = (inspect.attack_options || []).find(
        (opt) =>
          opt.action === 'city_ranged_attack' &&
          Number(opt.parameters.city_id) === cid &&
          Number(opt.parameters.x) === tx &&
          Number(opt.parameters.y) === ty
      )
      if (!matchedOpt || seenKeys.has(`city_atk:${cid}`)) continue
      seenKeys.add(`city_atk:${cid}`)
      const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
      addModelStep({
        unit_id: cid,
        unit_name: cityName,
        unit_type: '城防齐射',
        coords: `(${tx}, ${ty})`,
        action_code: 'city_ranged_attack',
        action_label: String(obj.action_label || `${cityName} 城防射击 (${tx}, ${ty})`),
        parameters: { city_id: cid, x: tx, y: ty },
        target: `坐标 (${tx}, ${ty})`,
        urgency: 'critical',
        reason: String(obj.reason || '利用免费城市远程防御火力削弱逼近敌军'),
      })
      continue
    }

    if (actionCode === 'purchase_item') {
      const cityId = rawParams.city_id
      const item = rawParams.item
      const currency = rawParams.currency
      if (typeof cityId !== 'number' || !Number.isSafeInteger(cityId) ||
          typeof item !== 'string' || (currency !== 'gold' && currency !== 'faith')) continue
      const city = inspect.cities?.[String(cityId)]
      const option = inspect.purchase_options?.[String(cityId)]?.find((candidate) =>
        candidate.item === item && candidate.currency === currency
      )
      const key = `purchase:${cityId}:${item}`
      if (!city || !option || !Number.isFinite(option.cost) || option.cost <= 0 ||
          option.cost > remainingPurchaseFunds[currency] || seenKeys.has(key)) continue
      if (params.blockedActions?.some((blocked) =>
        blocked.action_code === actionCode && blocked.city_id === cityId && blocked.item === item &&
        (blocked.currency === undefined || blocked.currency === currency)
      )) continue

      remainingPurchaseFunds[currency] -= option.cost
      seenKeys.add(key)
      addModelStep({
        unit_id: cityId,
        unit_name: city.name || params.cities.find((candidate) => candidate.id === cityId)?.name || `城市 ${cityId}`,
        unit_type: '城市购买',
        coords: `ID ${cityId}`,
        action_code: actionCode,
        action_label: `花费 ${option.cost} ${currency === 'gold' ? '金币' : '信仰'}购买 ${translateCode(item)}`,
        parameters: { city_id: cityId, item, currency },
        target: translateCode(item),
        urgency,
        reason: String(obj.reason || '立即获得所需单位或建筑'),
      })
      continue
    }

    if (actionCode === 'purchase_plot') {
      const cid = Number(rawParams.city_id || 0)
      const tx = Number(rawParams.x)
      const ty = Number(rawParams.y)
      if (!cid || !Number.isInteger(tx) || !Number.isInteger(ty)) continue
      const plotKey = `purchase_plot:${cid}:${tx}:${ty}`
      if (seenKeys.has(plotKey)) continue
      const cityTileInfo = inspect.city_tiles?.[String(cid)]
      const candidate = cityTileInfo?.purchasable_plots.find((p) => p.x === tx && p.y === ty)
      if (cityTileInfo && !candidate) continue
      const gold = inspect.economy?.gold
      if (candidate && typeof gold === 'number' && gold < candidate.cost) continue
      const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
      seenKeys.add(plotKey)
      addModelStep({
        unit_id: cid,
        unit_name: cityName,
        unit_type: '城市地块',
        coords: `(${tx}, ${ty})`,
        action_code: 'purchase_plot',
        action_label: String(obj.action_label || `${cityName} 购买地块 (${tx}, ${ty})`),
        parameters: { city_id: cid, x: tx, y: ty },
        target: `${cityName} @ (${tx}, ${ty})`,
        urgency,
        reason: String(
          obj.reason ||
            (candidate ? `花费 ${candidate.cost} 金币为 ${cityName} 购入地块 (${tx}, ${ty})` : `为 ${cityName} 购买地块 (${tx}, ${ty})`),
        ),
      })
      continue
    }

    if (actionCode === 'swap_tile') {
      const cid = Number(rawParams.city_id || 0)
      const tx = Number(rawParams.x)
      const ty = Number(rawParams.y)
      if (!cid || !Number.isInteger(tx) || !Number.isInteger(ty)) continue
      const swapKey = `swap_tile:${cid}:${tx}:${ty}`
      if (seenKeys.has(swapKey)) continue
      const cityTileInfo = inspect.city_tiles?.[String(cid)]
      const candidate = cityTileInfo?.swappable_plots.find((p) => p.x === tx && p.y === ty)
      if (cityTileInfo && !candidate) continue
      const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
      seenKeys.add(swapKey)
      addModelStep({
        unit_id: cid,
        unit_name: cityName,
        unit_type: '城市地块',
        coords: `(${tx}, ${ty})`,
        action_code: 'swap_tile',
        action_label: String(obj.action_label || `将 (${tx}, ${ty}) 划归 ${cityName}`),
        parameters: { city_id: cid, x: tx, y: ty },
        target: `${cityName} @ (${tx}, ${ty})`,
        urgency,
        reason: String(obj.reason || `交换地块归属至 ${cityName} 以配合工作、砍树或建设`),
      })
      continue
    }

    if (actionCode === 'manage_citizen') {
      const cid = Number(rawParams.city_id || 0)
      const tx = Number(rawParams.x)
      const ty = Number(rawParams.y)
      const locked = rawParams.locked
      if (!cid || !Number.isInteger(tx) || !Number.isInteger(ty) || typeof locked !== 'boolean') continue
      const lockKey = `manage_citizen:${cid}:${tx}:${ty}`
      if (seenKeys.has(lockKey)) continue
      const cityTileInfo = inspect.city_tiles?.[String(cid)]
      const existing = cityTileInfo?.worked_tiles.find((p) => p.x === tx && p.y === ty)
      if (existing && existing.locked === locked) continue
      const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
      seenKeys.add(lockKey)
      addModelStep({
        unit_id: cid,
        unit_name: cityName,
        unit_type: '市民管理',
        coords: `(${tx}, ${ty})`,
        action_code: 'manage_citizen',
        action_label: String(obj.action_label || `${cityName} ${locked ? '锁定' : '解锁'}市民 (${tx}, ${ty})`),
        parameters: { city_id: cid, x: tx, y: ty, locked },
        target: `${cityName} @ (${tx}, ${ty})`,
        urgency,
        reason: String(obj.reason || `${locked ? '锁定' : '解锁'} ${cityName} 在 (${tx}, ${ty}) 的市民工作分配`),
      })
      continue
    }

    if (actionCode === 'set_production') {
      const cid = Number(rawParams.city_id || params.cities[0]?.id || 0)
      const append = rawParams.append === true
      if (!cid || (!append && seenKeys.has(`prod:${cid}`))) continue
      const avail = inspect.available_production?.[String(cid)] || []
      const placementCity = (inspect.placement_candidates || []).find((p) => p.city_id === cid)
      const chosen = String(rawParams.item || '').trim()
      const cityInspect = inspect.cities?.[String(cid)]
      const currentProd =
        cityInspect?.production_type && cityInspect.production_type !== '-'
          ? cityInspect.production_type
          : ''
      if (!append && chosen && currentProd && chosen === currentProd) continue
      const matchedPlacement = placementCity?.items.find((p) => p.item === chosen)
      const matchedResumable = resumableSites.find((s) => s.city_id === cid && s.item === chosen)

      const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
      if (matchedPlacement && matchedPlacement.valid_tiles.length > 0) {
        const reqX = Number(rawParams.x)
        const reqY = Number(rawParams.y)
        const tile =
          matchedPlacement.valid_tiles.find((t) => t.x === reqX && t.y === reqY) ||
          matchedPlacement.valid_tiles[0]
        if (!append) seenKeys.add(`prod:${cid}`)
        const kindLabel = matchedPlacement.kind === 'WONDER' ? '世界奇观' : '专业区域'
        addModelStep({
          unit_id: cid,
          unit_name: cityName,
          unit_type: kindLabel,
          coords: `(${tile.x}, ${tile.y})`,
          action_code: 'set_production',
          action_label: String(
            obj.action_label || `${append ? '队列追加' : '在 (' + tile.x + ', ' + tile.y + ') 建造'}${kindLabel} ${translateCode(matchedPlacement.item)}`
          ),
          parameters: append
            ? { city_id: cid, item: matchedPlacement.item, x: tile.x, y: tile.y, append: true }
            : { city_id: cid, item: matchedPlacement.item, x: tile.x, y: tile.y },
          target: `${translateCode(matchedPlacement.item)} @ (${tile.x}, ${tile.y})`,
          urgency: 'high',
          reason: String(obj.reason || `按合法选址建造${kindLabel}${translateCode(matchedPlacement.item)}`),
        })
        continue
      }

      if (matchedResumable) {
        if (!append) seenKeys.add(`prod:${cid}`)
        const kindLabel = matchedResumable.kind === 'WONDER' ? '世界奇观' : '专业区域'
        addModelStep({
          unit_id: cid,
          unit_name: cityName,
          unit_type: kindLabel,
          coords: `(${matchedResumable.x}, ${matchedResumable.y})`,
          action_code: 'set_production',
          action_label: String(
            obj.action_label ||
              `${append ? '队列追加' : '切回'}${kindLabel} ${translateCode(matchedResumable.item)} @ (${matchedResumable.x}, ${matchedResumable.y})`
          ),
          parameters: append
            ? {
                city_id: cid,
                item: matchedResumable.item,
                x: matchedResumable.x,
                y: matchedResumable.y,
                append: true,
              }
            : {
                city_id: cid,
                item: matchedResumable.item,
                x: matchedResumable.x,
                y: matchedResumable.y,
              },
          target: `${translateCode(matchedResumable.item)} @ (${matchedResumable.x}, ${matchedResumable.y})`,
          urgency: 'high',
          reason: String(obj.reason || `切回已放置的${kindLabel}${translateCode(matchedResumable.item)}继续施工`),
        })
        continue
      }

      const validItem = avail.includes(chosen)
        ? chosen
        : isIdleProductionCity(cid)
          ? avail[0]
          : undefined
      if (!validItem) continue
      if (!append) seenKeys.add(`prod:${cid}`)
      addModelStep({
        unit_id: cid,
        unit_name: cityName,
        unit_type: '城市生产',
        coords: `ID ${cid}`,
        action_code: 'set_production',
        action_label: String(obj.action_label || `${append ? '队列追加' : '生产'} ${translateCode(validItem)}`),
        parameters: append ? { city_id: cid, item: validItem, append: true } : { city_id: cid, item: validItem },
        target: translateCode(validItem),
        urgency: 'high',
        reason: String(obj.reason || '安排城市生产队列'),
      })
      continue
    }

    if (actionCode === 'end_turn') {
      if (seenKeys.has('end_turn')) continue
      seenKeys.add('end_turn')
      addModelStep({
        unit_id: -1,
        unit_name: '回合推进',
        unit_type: '系统',
        coords: `T${inspect.turn} → T${inspect.turn + 1}`,
        action_code: 'end_turn',
        action_label: String(obj.action_label || `结束第 ${inspect.turn} 回合`),
        parameters: {},
        target: `推进至第 ${inspect.turn + 1} 回合`,
        urgency: 'low',
        reason: String(obj.reason || '本回合待操作步骤完成后自动进入下一回合'),
      })
      continue
    }

    const uid = Number(obj.unit_id || rawParams.unit_id)
    const unit = actionableMap.get(uid)
    if (!unit) continue
    if (seenKeys.has(`unit:${uid}`)) continue
    if (actionCode === 'explore' && params.unsuccessfulExploreUnits?.includes(uid)) continue
    if (isCivilianUnit(unit)) {
      if (CIVILIAN_FORBIDDEN_COMBAT_ACTIONS.has(actionCode)) continue
      if (CIVILIAN_STAY_PUT_ALIASES.has(actionCode)) {
        if (isSettlerUnit(unit) && (inspect.settler_sites || []).some((s) => s.unit_id === uid)) {
          continue
        }
        seenKeys.add(`unit:${uid}`)
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'skip_unit',
          action_label: '原地待命',
          parameters: { unit_id: uid },
          target: String(obj.target || `坐标 (${unit.x}, ${unit.y})`),
          urgency,
          reason: String(obj.reason || '平民单位原地待命'),
        })
        continue
      }
    }
    const isBlockedThisTurn = (code: string) =>
      Boolean(
        params.blockedActions?.some(
          (b) =>
            b.action_code === code &&
            (b.unit_id === undefined || b.unit_id === uid) &&
            (b.item === undefined || b.item === String(rawParams.item || '')),
        ),
      )

    if (actionCode === 'upgrade_unit' && !upgradesByUnit.has(uid)) continue
    if (actionCode === 'promote_unit' && !promotionsByUnit.get(uid)?.includes(String(rawParams.item || ''))) continue
    if (unit.mp <= 0 && actionCode !== 'upgrade_unit' && actionCode !== 'promote_unit') continue

    const unitAvail =
      inspect.unit_actions?.[String(uid)] ??
      (uid === inspect.ready_unit && Array.isArray(inspect.ready_unit_actions) && inspect.ready_unit_actions.length > 0
        ? inspect.ready_unit_actions
        : undefined)
    const GUARDED_UNIT_OPS = [
      'skip_unit',
      'explore',
      'fortify_unit',
      'alert_unit',
      'heal_unit',
      'sleep_unit',
      'found_city',
      'remove_feature',
      'harvest_resource',
      'rush_wonder',
      'rush_district',
    ]
    const DEFENSIVE_POSTURES = new Set(['alert_unit', 'fortify_unit', 'heal_unit', 'sleep_unit'])

    if (
      (actionCode === 'rush_wonder' && !unitAvail?.includes(actionCode)) ||
      (unitAvail && GUARDED_UNIT_OPS.includes(actionCode) && !unitAvail.includes(actionCode)) ||
      isBlockedThisTurn(actionCode)
    ) {
      if (DEFENSIVE_POSTURES.has(actionCode)) {
        const candidates = ['fortify_unit', 'alert_unit', 'heal_unit', 'sleep_unit', 'skip_unit']
        const fallback = candidates.find(
          (c) => (!unitAvail || unitAvail.includes(c)) && !isBlockedThisTurn(c),
        )
        if (fallback) {
          seenKeys.add(`unit:${uid}`)
          addModelStep({
            unit_id: uid,
            unit_name: unit.name,
            unit_type: unit.type,
            coords: `(${unit.x}, ${unit.y})`,
            action_code: fallback,
            action_label: ACTION_LABEL_ZH[fallback] || fallback,
            parameters: { unit_id: uid },
            target: String(obj.target || `坐标 (${unit.x}, ${unit.y})`),
            urgency,
            reason: String(obj.reason || '按游戏允许的防御姿态调整'),
          })
        }
      }
      continue
    }
    if (isSettlerUnit(unit)) {
      if (actionCode === 'explore') continue
      const safeSettlerSites = (inspect.settler_sites || []).filter(
        (s) => s.unit_id === uid && !exposed(safetyWorld, s, plannedDeparting),
      )
      if (
        actionCode === 'skip_unit' &&
        !params.userInstruction &&
        !reviewingRisk &&
        safeSettlerSites.length > 0
      ) {
        continue
      }
      if (actionCode === 'move_unit') {
        const tx = Number(rawParams.x)
        const ty = Number(rawParams.y)
        const wrapW = inspect.map_info?.wrap_x ? inspect.map_info.width : undefined
        const validCoord = Number.isInteger(tx) && Number.isInteger(ty) && (tx !== unit.x || ty !== unit.y)
        const inSettlerSites = (inspect.settler_sites || []).some((s) => s.unit_id === uid && s.x === tx && s.y === ty)
        const nearNaturalWonder = validCoord && (inspect.natural_wonders || []).some((nw) => hexDistance({ x: tx, y: ty }, nw, wrapW) <= 3)
        const nearRevealedResource = validCoord && (inspect.revealed_map_resources || []).some((r) => hexDistance({ x: tx, y: ty }, r, wrapW) <= 2)
        const safeCustomTarget =
          validCoord &&
          (Boolean(params.userInstruction) || nearNaturalWonder || nearRevealedResource) &&
          !exposed(safetyWorld, { x: tx, y: ty }, plannedDeparting)
        if (!inSettlerSites && !safeCustomTarget) continue
      }
      if (actionCode === 'found_city' && uid === inspect.ready_unit &&
          !(inspect.ready_unit_actions || []).includes('found_city')) continue
    }

    if (isBuilderUnit(unit)) {
      const bt = builderTaskMap.get(uid)
      if (actionCode === 'explore') continue
      const builderExposedNow = exposed(safetyWorld, unit, plannedDeparting)
      const safeNearbyTargets = (bt?.nearby_targets || []).filter(
        (t) => !exposed(safetyWorld, t, plannedDeparting),
      )
      const safeNearbyChops = (bt?.nearby_chops || []).filter(
        (t) => !exposed(safetyWorld, t, plannedDeparting),
      )
      const canSafelyBuildHere = Boolean(
        bt &&
          bt.can_build_here.length > 0 &&
          (!builderExposedNow || (bt.charges === 1 && bt.can_build_here[0] !== 'REPAIR')),
      )
      const canSafelyChopHere = Boolean(
        bt &&
          (bt.can_remove_feature || bt.can_harvest_resource || unitAvail?.includes('remove_feature') || unitAvail?.includes('harvest_resource')) &&
          (!builderExposedNow || bt.charges === 1),
      )
      if (actionCode === 'skip_unit' && !params.userInstruction) {
        if (builderExposedNow) {
          const maxDist = Math.max(1, Math.floor(unit.mp))
          const hasRetreat =
            Boolean(findSafeRetreatCity(safetyWorld, unit, maxDist, uid)) ||
            Boolean(findSafeRetreatEscort(safetyWorld, unit, maxDist, plannedDeparting, uid))
          if (hasRetreat) continue
        } else if (
          !reviewingRisk &&
          !reserved(uid) &&
          (canSafelyBuildHere || canSafelyChopHere || safeNearbyTargets.length > 0 || safeNearbyChops.length > 0)
        ) {
          continue
        }
      }
      if (actionCode === 'build_improvement') {
        const buildable = (bt?.can_build_here || []).filter((x) => x !== 'REPAIR')
        if (buildable.length === 0) continue
        const chosenImp = String(rawParams.item || '')
        const validImp = buildable.includes(chosenImp) ? chosenImp : buildable[0]
        seenKeys.add(`unit:${uid}`)
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'build_improvement',
          action_label: String(obj.action_label || `修建 ${translateCode(validImp)}`),
          parameters: { unit_id: uid, item: validImp },
          target: String(obj.target || `${translateCode(validImp)} (${unit.x}, ${unit.y})`),
          urgency: 'high',
          reason: String(obj.reason || `当前地块可直接修建${translateCode(validImp)}提升城市产出`),
        })
        continue
      }
      if (actionCode === 'repair_improvement') {
        if (!bt?.can_build_here.includes('REPAIR')) continue
        seenKeys.add(`unit:${uid}`)
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'repair_improvement',
          action_label: String(obj.action_label || '修复被掠夺改良设施'),
          parameters: { unit_id: uid },
          target: `坐标 (${unit.x}, ${unit.y})`,
          urgency: 'high',
          reason: String(obj.reason || '免费修复被掠夺的改良设施以恢复地块产出'),
        })
        continue
      }
      if (actionCode === 'remove_feature') {
        const canChop = bt?.can_remove_feature === true || Boolean(unitAvail?.includes('remove_feature'))
        if (!canChop) continue
        seenKeys.add(`unit:${uid}`)
        const featLabel = bt?.feature ? translateCode(bt.feature) : '地貌'
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'remove_feature',
          action_label: String(obj.action_label || `清除 ${featLabel}`),
          parameters: { unit_id: uid },
          target: `${featLabel} (${unit.x}, ${unit.y})`,
          urgency: 'high',
          reason: String(obj.reason || `清除当前地块${featLabel}以获取一次性产能/粮食收益`),
        })
        continue
      }
      if (actionCode === 'harvest_resource') {
        const canHarvest = bt?.can_harvest_resource === true || Boolean(unitAvail?.includes('harvest_resource'))
        if (!canHarvest) continue
        seenKeys.add(`unit:${uid}`)
        const resLabel = bt?.resource ? translateCode(bt.resource) : '加成资源'
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'harvest_resource',
          action_label: String(obj.action_label || `收获 ${resLabel}`),
          parameters: { unit_id: uid },
          target: `${resLabel} (${unit.x}, ${unit.y})`,
          urgency: 'high',
          reason: String(obj.reason || `收获当前地块${resLabel}以获取一次性产出收益`),
        })
        continue
      }
      if (actionCode === 'move_unit') {
        const tx = Number(rawParams.x)
        const ty = Number(rawParams.y)
        if (!Number.isInteger(tx) || !Number.isInteger(ty) || (tx === unit.x && ty === unit.y)) {
          continue
        }
        const isActiveWonderSite = Boolean(
          plan?.active.some((a) => a.site && a.site.x === tx && a.site.y === ty) ||
          (inspect.active_wonder_sites || []).some((s) => s.x === tx && s.y === ty)
        )
        const isChopTarget = Boolean(
          (bt?.nearby_chops || []).some((c) => c.x === tx && c.y === ty)
        )
        if (
          !params.userInstruction &&
          !reviewingRisk &&
          canSafelyBuildHere &&
          !isOwnCityTile(safetyWorld, { x: tx, y: ty }) &&
          !isActiveWonderSite &&
          !isChopTarget
        ) {
          continue
        }
        seenKeys.add(`unit:${uid}`)
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'move_unit',
          action_label: String(
            obj.action_label || (isActiveWonderSite ? `前往 (${tx}, ${ty}) 加速奇观` : `前往 (${tx}, ${ty}) 改良地块`)
          ),
          parameters: { unit_id: uid, x: tx, y: ty },
          target: String(obj.target || `坐标 (${tx}, ${ty})`),
          urgency: 'high',
          reason: String(
            obj.reason || (isActiveWonderSite ? '前往已开工奇观施工格消耗劳力加速建造' : '前往己方未改良高收益地块准备修建改良设施')
          ),
        })
        continue
      }
    }

    seenKeys.add(`unit:${uid}`)
    addModelStep({
      unit_id: uid,
      unit_name: unit.name,
      unit_type: unit.type,
      coords: `(${unit.x}, ${unit.y})`,
      action_code: actionCode,
      action_label: String(obj.action_label || ACTION_LABEL_ZH[actionCode] || actionCode),
      parameters: sanitizeActionParameters(actionCode, { ...rawParams, unit_id: uid }),
      target: String(obj.target || `坐标 (${unit.x}, ${unit.y})`),
      urgency,
      reason: String(obj.reason || '结合当前视野与发育节奏给出'),
    })
  }

  const rawDeferFlag = parsed?.defer_end_turn === true
  const rawContinuationNote =
    typeof parsed?.continuation_note === 'string'
      ? parsed.continuation_note.trim().slice(0, 240)
      : ''
  const phaseIndex = params.sameTurnContext?.phaseIndex ?? 1
  const maxPhases = params.sameTurnContext?.maxPhases ?? MAX_SAME_TURN_PHASES
  const modelNonEndCount = normalized.filter((s) => s.action_code !== 'end_turn').length
  const modelRequestedDefer =
    phaseIndex < maxPhases &&
    modelNonEndCount > 0 &&
    (rawDeferFlag || (!seenKeys.has('end_turn') && rawContinuationNote.length > 0))

  const fallbackUnitIds = new Set<number>()
  if (!modelRequestedDefer) {
  if (needsGovernment && !seenKeys.has('government')) {
    const preferredGov =
      availGovs.find((g) => g === 'GOVERNMENT_CLASSICAL_REPUBLIC') ||
      availGovs.find((g) => g === 'GOVERNMENT_OLIGARCHY') ||
      availGovs[0]
    if (preferredGov) {
      normalized.unshift({
        unit_id: 0,
        unit_name: '政体切换',
        unit_type: '政体',
        coords: `T${inspect.turn}`,
        action_code: 'change_government',
        action_label: `切换政体 ${translateCode(preferredGov)}`,
        parameters: { item: preferredGov },
        target: translateCode(preferredGov),
        urgency: 'critical',
        reason: '已解锁高级政体，切换可获得更多政策槽位与政体加成',
      })
      seenKeys.add('government')
    }
  }

  if (needsPolicies) {
    const wantsGodKing =
      !params.learning?.memory.pantheonChosen &&
      !inspect.religion?.can_choose_pantheon &&
      typeof inspect.economy?.faith === 'number' &&
      typeof inspect.economy?.faith_per_turn === 'number' &&
      inspect.economy.faith < 25 &&
      inspect.economy.faith_per_turn <= 0 &&
      inspect.turn <= 45
    const policyPriority = wantsGodKing
      ? ['POLICY_GOD_KING', 'POLICY_URBAN_PLANNING', 'POLICY_DISCIPLINE', 'POLICY_COLONIZATION', 'POLICY_ILKUM']
      : ['POLICY_URBAN_PLANNING', 'POLICY_DISCIPLINE', 'POLICY_COLONIZATION', 'POLICY_ILKUM', 'POLICY_GOD_KING']
    for (const [slotKey, cands] of emptyPolicySlots) {
      const slotNum = Number(slotKey)
      if (!seenKeys.has(`policy:${slotNum}`) && cands.length > 0) {
        const preferredPolicy = policyPriority.find((p) => cands.includes(p)) || cands[0]
        normalized.unshift({
          unit_id: slotNum,
          unit_name: `政策槽 #${slotNum + 1}`,
          unit_type: '政体政策',
          coords: `槽位 ${slotNum}`,
          action_code: 'set_policy_slot',
          action_label: `装配 ${translateCode(preferredPolicy)}`,
          parameters: { slot: slotNum, item: preferredPolicy },
          target: translateCode(preferredPolicy),
          urgency: 'critical',
          reason: '政策槽空置，自动装配当前阶段高收益政策卡',
        })
        seenKeys.add(`policy:${slotNum}`)
      }
    }
  }

  if (needsEnvoys && !seenKeys.has('envoy')) {
    const bestCs =
      metCityStates.find((c) => c.category === 'scientific') ||
      metCityStates.find((c) => c.category === 'trade') ||
      metCityStates[0]
    if (bestCs) {
      normalized.push({
        unit_id: bestCs.player_id,
        unit_name: bestCs.name,
        unit_type: '派遣使者',
        coords: `可用 ${envoysAvail}`,
        action_code: 'send_envoy',
        action_label: `向 ${bestCs.name} 派遣使者`,
        parameters: { target_player: bestCs.player_id },
        target: bestCs.name,
        urgency: 'high',
        reason: '已有可用使者，优先投入高收益城邦解锁加成',
      })
      seenKeys.add('envoy')
    }
  }

  if (needsResearch && !seenKeys.has('research')) {
    const preferred = upgradeResearch ||
      (inspect.available_research || []).find((t) =>
        ['TECH_ANIMAL_HUSBANDRY', 'TECH_MINING', 'TECH_POTTERY'].includes(t)
      ) || (inspect.available_research || [])[0]
    if (preferred) {
      normalized.unshift({
        unit_id: 0,
        unit_name: '科技研究',
        unit_type: '科研',
        coords: `T${inspect.turn}`,
        action_code: 'research',
        action_label: `选择研发 ${translateCode(preferred)}`,
        parameters: { item: preferred },
        target: translateCode(preferred),
        urgency: 'critical',
        reason: preferred === upgradeResearch
          ? '优先研究现有部队换代所需的可用科技或其前置科技'
          : '当前回合阻塞项为选择科技，优先开启基础资源与前期防线科技',
      })
      seenKeys.add('research')
    }
  }

  if (needsCivic && !seenKeys.has('civic')) {
    const preferred = (inspect.available_civics || [])[0]
    if (preferred) {
      normalized.unshift({
        unit_id: 0,
        unit_name: '市政文化',
        unit_type: '市政',
        coords: `T${inspect.turn}`,
        action_code: 'civic',
        action_label: `选择市政 ${translateCode(preferred)}`,
        parameters: { item: preferred },
        target: translateCode(preferred),
        urgency: 'high',
        reason: '当前回合需要选定市政研发目标',
      })
      seenKeys.add('civic')
    }
  }

  if (needsProduction) {
    for (const [cidStr, avail] of Object.entries(inspect.available_production || {})) {
      const cid = Number(cidStr)
      if (!isIdleProductionCity(cid)) continue
      if (!seenKeys.has(`prod:${cid}`) && avail.length > 0) {
        const chosen =
          avail.find((x) => ['UNIT_SCOUT', 'UNIT_SLINGER', 'BUILDING_MONUMENT', 'UNIT_BUILDER'].includes(x)) ||
          avail[0]
        const cityName = params.cities.find((c) => c.id === cid)?.name || `城市 ${cid}`
        normalized.push({
          unit_id: cid,
          unit_name: cityName,
          unit_type: '城市生产',
          coords: `ID ${cid}`,
          action_code: 'set_production',
          action_label: `建造 ${translateCode(chosen)}`,
          parameters: { city_id: cid, item: chosen },
          target: translateCode(chosen),
          urgency: 'high',
          reason: '当前城市生产空闲，安排前期开图或发育项目',
        })
        seenKeys.add(`prod:${cid}`)
      }
    }
  }

  if (!params.userInstruction && !params.config.hard_constraints.length) {
    let remainingGold = inspect.economy?.gold ?? 0
    const remainingResources = new Map(Object.entries(inspect.strategic_resources || {})
      .map(([resource, stockpile]) => [resource, stockpile.amount]))
    const progressionByUnit = new Map(params.unitProgression?.map((unit) => [unit.unit_id, unit]))
    const resourceCosts = (uid: number) => Object.entries(progressionByUnit.get(uid)?.upgrade?.strategic_cost || {})
    for (const step of normalized) {
      if (step.action_code !== 'upgrade_unit') continue
      remainingGold -= upgradesByUnit.get(step.unit_id)?.gold_cost ?? 0
      for (const [resource, cost] of resourceCosts(step.unit_id)) {
        remainingResources.set(resource, (remainingResources.get(resource) ?? 0) - cost)
      }
    }

    for (const unit of actionableUnits) {
      const blocked = (code: string, promotion?: string) => params.blockedActions?.some((action) =>
        action.action_code === code && (action.unit_id === undefined || action.unit_id === unit.id) &&
        (action.item === undefined || action.item === promotion)
      )
      const promotion = promotionsByUnit.get(unit.id)?.find((item) => !blocked('promote_unit', item))
      const key = `unit:${unit.id}`
      const existingIndex = normalized.findIndex((step) => step.parameters.unit_id === unit.id)
      const canReplace = existingIndex >= 0 &&
        ['skip_unit', 'explore', 'sleep_unit'].includes(normalized[existingIndex].action_code)
      if (seenKeys.has(key) && (!promotion || !canReplace)) continue

      const upgrade = upgradesByUnit.get(unit.id)
      const costs = resourceCosts(unit.id)
      const canPay = upgrade && upgrade.gold_cost <= remainingGold &&
        costs.every(([resource, cost]) => cost <= (remainingResources.get(resource) ?? 0))
      const useUpgrade = !promotion && upgrade && progressionByUnit.get(unit.id)?.upgrade?.strategic_cost != null &&
        canPay && !blocked('upgrade_unit')
      if (!promotion && !useUpgrade) continue

      const target = translateCode(promotion ?? upgrade?.to_type ?? '')
      const step: TurnActionStep = {
        unit_id: unit.id,
        unit_name: unit.name,
        unit_type: unit.type,
        coords: `(${unit.x}, ${unit.y})`,
        action_code: promotion ? 'promote_unit' : 'upgrade_unit',
        action_label: promotion ? `晋升：${target}` : `升级为${target}`,
        parameters: promotion ? { unit_id: unit.id, item: promotion } : { unit_id: unit.id },
        target,
        urgency: 'high',
        reason: promotion ? '游戏已确认该经验晋升可用' : '游戏已确认能换代，且剩余预算足够',
      }
      if (existingIndex >= 0) normalized[existingIndex] = step
      else normalized.push(step)
      seenKeys.add(key)
      if (useUpgrade) {
        remainingGold -= upgrade.gold_cost
        for (const [resource, cost] of costs) {
          remainingResources.set(resource, (remainingResources.get(resource) ?? 0) - cost)
        }
      }
    }
  }

  for (const u of actionableUnits) {
    if (!seenKeys.has(`unit:${u.id}`) && (u.mp > 0 || u.id === inspect.ready_unit)) {
      fallbackUnitIds.add(u.id)
      const activeDeparting = departingUnits(normalized)
      const isSettler = isSettlerUnit(u)
      const isBuilder = isBuilderUnit(u)
      if (isBuilder) {
        const builderExposedNow = exposed(safetyWorld, u, activeDeparting)
        if (builderExposedNow) {
          const maxDist = Math.max(1, Math.floor(u.mp))
          const reachableCity = findSafeRetreatCity(safetyWorld, u, maxDist, u.id)
          if (reachableCity) {
            normalized.push({
              unit_id: u.id,
              unit_name: u.name,
              unit_type: u.type,
              coords: `(${u.x}, ${u.y})`,
              action_code: 'move_unit',
              action_label: `撤回${reachableCity.name} (${reachableCity.x}, ${reachableCity.y}) 避险`,
              parameters: { unit_id: u.id, x: reachableCity.x, y: reachableCity.y },
              target: `${reachableCity.name} (${reachableCity.x}, ${reachableCity.y})`,
              urgency: 'critical',
              reason: '建造者处于敌方 2 格威胁范围内，优先撤回可达己方城市避险',
            })
            seenKeys.add(`unit:${u.id}`)
            continue
          }
          const reachableEscort = findSafeRetreatEscort(safetyWorld, u, maxDist, activeDeparting, u.id)
          if (reachableEscort) {
            normalized.push({
              unit_id: u.id,
              unit_name: u.name,
              unit_type: u.type,
              coords: `(${u.x}, ${u.y})`,
              action_code: 'move_unit',
              action_label: `前往护卫${reachableEscort.name} (${reachableEscort.x}, ${reachableEscort.y}) 格避险`,
              parameters: { unit_id: u.id, x: reachableEscort.x, y: reachableEscort.y },
              target: `护卫 ${reachableEscort.name} (${reachableEscort.x}, ${reachableEscort.y})`,
              urgency: 'critical',
              reason: '建造者处于敌方威胁范围内，优先向静止己方战斗单位靠拢获得同格保护',
            })
            seenKeys.add(`unit:${u.id}`)
            continue
          }
          normalized.push({
            unit_id: u.id,
            unit_name: u.name,
            unit_type: u.type,
            coords: '(' + u.x + ', ' + u.y + ')',
            action_code: 'skip_unit',
            action_label: '待复核建造者安全',
            parameters: { unit_id: u.id },
            target: u.name,
            urgency: 'critical',
            reason: '暂无安全撤回路径，需重新评估',
          })
          seenKeys.add(`unit:${u.id}`)
          continue
        }
        if (reserved(u.id) && !params.userInstruction) {
          normalized.push({
            unit_id: u.id, unit_name: u.name, unit_type: u.type, coords: '(' + u.x + ', ' + u.y + ')',
            action_code: 'skip_unit',
            action_label: '为奇观保留劳动力',
            parameters: { unit_id: u.id }, target: u.name, urgency: 'low',
            reason: '下回合复核选址、施工进度与工人任务',
          })
          seenKeys.add(`unit:${u.id}`)
          continue
        }
        const bt = builderTaskMap.get(u.id)
        const safeNearbyTargets = (bt?.nearby_targets || []).filter(
          (t) => !exposed(safetyWorld, t, activeDeparting),
        )
        if (bt && bt.can_build_here.length > 0) {
          const first = bt.can_build_here[0]
          if (first === 'REPAIR') {
            normalized.push({
              unit_id: u.id,
              unit_name: u.name,
              unit_type: u.type,
              coords: `(${u.x}, ${u.y})`,
              action_code: 'repair_improvement',
              action_label: '修复当前地块改良设施',
              parameters: { unit_id: u.id },
              target: `坐标 (${u.x}, ${u.y})`,
              urgency: 'high',
              reason: '当前地块存在被掠夺的改良设施，立即免费修复恢复产出',
            })
          } else {
            const impName = translateCode(first)
            normalized.push({
              unit_id: u.id,
              unit_name: u.name,
              unit_type: u.type,
              coords: `(${u.x}, ${u.y})`,
              action_code: 'build_improvement',
              action_label: `修建 ${impName}`,
              parameters: { unit_id: u.id, item: first },
              target: `${impName} (${u.x}, ${u.y})`,
              urgency: 'high',
              reason: `当前地块可直接修建${impName}（剩余 ${bt.charges} 次改良），立即改良提升产出`,
            })
          }
        } else if (safeNearbyTargets.length > 0) {
          const best = safeNearbyTargets[0]
          const impName = translateCode(best.improvement)
          const resLabel = best.resource_name ? `${best.resource_name}（${impName}）` : impName
          normalized.push({
            unit_id: u.id,
            unit_name: u.name,
            unit_type: u.type,
            coords: `(${u.x}, ${u.y})`,
            action_code: 'move_unit',
            action_label: `前往 (${best.x}, ${best.y}) 修建${impName}`,
            parameters: { unit_id: u.id, x: best.x, y: best.y },
            target: `${resLabel} (${best.x}, ${best.y})`,
            urgency: 'high',
            reason: best.resource_name
              ? `距目标 ${best.distance} 格，优先前往安全地块开发${best.resource_name}修建${impName}`
              : `距目标 ${best.distance} 格，前往安全空地修建${impName}提升城市产出`,
          })
        } else {
          const blockedByThreat = (bt?.nearby_targets?.length ?? 0) > 0
          normalized.push({
            unit_id: u.id,
            unit_name: u.name,
            unit_type: u.type,
            coords: `(${u.x}, ${u.y})`,
            action_code: 'skip_unit',
            action_label: blockedByThreat
              ? '建造者安全待命（周边目标处于威胁范围）'
              : '建造者原地待命（暂无可改良地块）',
            parameters: { unit_id: u.id },
            target: `坐标 (${u.x}, ${u.y})`,
            urgency: 'low',
            reason: blockedByThreat
              ? '当前位置安全，但附近可改良地块均处于敌方 2 格威胁范围内，暂留原地避险'
              : '当前城圈内暂无已解锁科技可改良的己方空地，等待扩边或科技解锁',
          })
        }
        seenKeys.add(`unit:${u.id}`)
        continue
      }
      const unitBlocked = (code: string) =>
        Boolean(params.blockedActions?.some((b) => b.action_code === code && (b.unit_id === undefined || b.unit_id === u.id)))
      const rawAvail =
        inspect.unit_actions?.[String(u.id)] ??
        (u.id === inspect.ready_unit ? inspect.ready_unit_actions || [] : [])
      const readyActions = rawAvail.filter((a) => !unitBlocked(a))
      const settlerSite = isSettler && !readyActions.includes('found_city')
        ? (inspect.settler_sites || []).find(
            (s) => s.unit_id === u.id && !exposed(safetyWorld, s, activeDeparting),
          )
        : undefined
      if (settlerSite) {
        const traits = [
          settlerSite.fresh_water ? '淡水' : settlerSite.coastal ? '沿海' : '无水',
          settlerSite.plains_hill ? '平原丘陵' : '',
          settlerSite.natural_wonder_tiles ? `自然奇观${settlerSite.natural_wonder_tiles}格` : '',
          settlerSite.luxuries?.length ? `奢侈:${settlerSite.luxuries.map((c) => translateCode(c)).join('/')}` : '',
          settlerSite.strategics?.length ? `战略:${settlerSite.strategics.map((c) => translateCode(c)).join('/')}` : '',
          settlerSite.ring1_food != null && settlerSite.ring1_prod != null
            ? `1环${settlerSite.ring1_food}粮/${settlerSite.ring1_prod}产`
            : '',
        ].filter(Boolean)
        normalized.push({
          unit_id: u.id, unit_name: u.name, unit_type: u.type, coords: `(${u.x}, ${u.y})`,
          action_code: 'move_unit', action_label: `前往建城候选地 (${settlerSite.x}, ${settlerSite.y})`,
          parameters: { unit_id: u.id, x: settlerSite.x, y: settlerSite.y },
          target: `(${settlerSite.x}, ${settlerSite.y})`, urgency: 'high',
          reason: `前往综合评分 ${settlerSite.score} 的安全建城候选地（${traits.join('，')}），到达后重新检查建城条件`,
        })
        seenKeys.add(`unit:${u.id}`)
        continue
      }
      const mustHoldDefense =
        Boolean(params.learning?.memory.recentlyThreatened) &&
        (isSoleDefender(safetyWorld, u.id) || readyActions.includes('fortify_unit'))
      const defensiveHoldFallback = ['fortify_unit', 'alert_unit', 'heal_unit', 'skip_unit'].find(
        (c) => (rawAvail.length === 0 || readyActions.includes(c)) && !unitBlocked(c),
      )
      const defaultAction = isSettler
        ? readyActions.includes('found_city') ? 'found_city' : 'skip_unit'
        : params.unsuccessfulExploreUnits?.includes(u.id) && readyActions.includes('skip_unit')
          ? 'skip_unit'
        : mustHoldDefense && defensiveHoldFallback
          ? defensiveHoldFallback
          : readyActions.length > 0 && !readyActions.includes('explore')
            ? readyActions[0]
            : !unitBlocked('explore')
              ? 'explore'
              : defensiveHoldFallback || 'skip_unit'
      normalized.push({
        unit_id: u.id,
        unit_name: u.name,
        unit_type: u.type,
        coords: `(${u.x}, ${u.y})`,
        action_code: defaultAction,
        action_label:
          defaultAction === 'found_city'
            ? '原地建立首都'
            : isSettler && defaultAction === 'skip_unit'
            ? '等待安全可确认的建城地点'
            : defaultAction === 'explore'
            ? '探索周边未知地块'
            : ACTION_LABEL_ZH[defaultAction] || defaultAction,
        parameters: { unit_id: u.id },
        target: defaultAction === 'found_city' ? `坐标 (${u.x}, ${u.y})` : '当前可执行动作',
        urgency: defaultAction === 'found_city' ? 'critical' : 'high',
        reason:
          defaultAction === 'found_city'
            ? '尽快建城开启帝国产能与科研'
            : isSettler && defaultAction === 'skip_unit'
            ? '当前地块无法确认可建城或周边存在威胁，暂留原地等待安全窗口'
            : defaultAction === 'explore'
            ? '利用剩余移动力开图获取视野与村庄收益'
            : mustHoldDefense
            ? '近期存在近城威胁，守军优先维持防线避免空城探索'
            : '按游戏当前允许的就绪动作处理该单位',
      })
      seenKeys.add(`unit:${u.id}`)
    }
  }
  }

  // Post-normalization safety guard: fallback-synthesized steps must never introduce avoidable high risks.
  if (params.learning?.memory && fallbackUnitIds.size > 0) {
    const highFlags = risks(safetyWorld, normalized, params.learning.memory).filter((r) => r.high)
    for (const flag of highFlags) {
      if (flag.unit == null || !fallbackUnitIds.has(flag.unit)) continue
      const idx = normalized.findIndex(
        (s) => Number(s.parameters?.unit_id ?? s.unit_id) === flag.unit,
      )
      if (idx < 0) continue
      const u = actionableMap.get(flag.unit)
      if (!u) continue
      if (flag.rule === 'abandon' || flag.rule === 'fragile') {
        const unitBlocked = (code: string) =>
          Boolean(params.blockedActions?.some((b) => b.action_code === code && (b.unit_id === undefined || b.unit_id === u.id)))
        const rawAvail =
          inspect.unit_actions?.[String(u.id)] ??
          (u.id === inspect.ready_unit ? inspect.ready_unit_actions || [] : [])
        const readyActions = rawAvail.filter((a) => !unitBlocked(a))
        const safeHold =
          ['fortify_unit', 'alert_unit', 'heal_unit', 'skip_unit'].find(
            (c) => (rawAvail.length === 0 || readyActions.includes(c)) && !unitBlocked(c),
          ) || 'skip_unit'
        normalized[idx] = {
          ...normalized[idx],
          action_code: safeHold,
          action_label: ACTION_LABEL_ZH[safeHold] || safeHold,
          parameters: { unit_id: u.id },
          target: `坐标 (${u.x}, ${u.y})`,
          reason: '风控守卫拦截高危兜底动作，降级为原地防守待命',
        }
      } else if (flag.rule === 'exposed') {
        const otherDeparting = departingUnits(normalized.filter((_, i) => i !== idx))
        if (!exposed(safetyWorld, u, otherDeparting)) {
          normalized[idx] = {
            ...normalized[idx],
            action_code: 'skip_unit',
            action_label: '建造者安全待命（避免进入威胁范围）',
            parameters: { unit_id: u.id },
            target: `坐标 (${u.x}, ${u.y})`,
            urgency: 'low',
            reason: '风控守卫拦截前往威胁区的兜底移动，暂留安全格待命',
          }
        }
      }
    }
  }

  const dialogue = inspect.dialogue
  if (dialogue?.choices?.length) {
    const existing = normalized.find((s) => s.action_code === 'respond_to_dialogue')
    if (!existing && params.config.thinking_intensity === 'adaptive' && params.config.action_mode === 'auto') {
      return { thought_process: rawReasoning || '外交回复未通过合法选项检查', turn_summary: '等待完整外交回复',
        unit_final_actions: [], elapsed_ms, parse_failed: true, parse_error: '外交弹窗需要明确的合法回复' }
    }
    normalized.length = 0
    normalized.push(existing || {
      unit_id: dialogue.other, unit_name: `外交对话 #${dialogue.id}`, unit_type: '外交弹窗',
      coords: `玩家 #${dialogue.other}`, action_code: 'respond_to_dialogue', action_label: '回应外交对话',
      parameters: { dialogue_id: dialogue.id, statement_serial: dialogue.serial, choice: dialogue.choices[0] },
      target: dialogue.type, urgency: 'critical', reason: '先处理当前外交对话',
    })
  }

  // Aliases and fallback steps can add a skip after the initial action checks.
  const executableSteps = normalized.flatMap((step) => {
    if (step.action_code !== 'skip_unit') return [step]
    const available = inspect.unit_actions?.[String(step.unit_id)] ??
      (step.unit_id === inspect.ready_unit ? inspect.ready_unit_actions : undefined)
    const wasBlocked = (code: string) =>
      params.blockedActions?.some((blocked) =>
        blocked.action_code === code &&
        (blocked.unit_id === undefined || blocked.unit_id === step.unit_id),
      )
    if ((available === undefined || available.includes('skip_unit')) && !wasBlocked('skip_unit')) {
      return [step]
    }
    if (step.unit_id === inspect.ready_unit && available?.includes('sleep_unit') && !wasBlocked('sleep_unit')) {
      return [{
        ...step,
        lesson_ids: undefined,
        action_code: 'sleep_unit',
        action_label: ACTION_LABEL_ZH.sleep_unit || '休眠',
        reason: '当前待处理单位无法跳过，改用游戏确认可用的休眠指令',
      }]
    }
    return []
  })

  const deferredSameTurnActions = executableSteps.filter((s) => {
    if (
      s.action_code === 'found_city' ||
      s.action_code === 'change_government' ||
      s.action_code === 'respond_to_dialogue' ||
      s.action_code === 'open_diplomacy' ||
      s.action_code === 'choose_pantheon' ||
      s.action_code === 'appoint_governor'
    ) {
      return true
    }
    if (s.action_code === 'move_unit' && isSettlerUnit({ type: s.unit_type, raw_type: actionableMap.get(s.unit_id)?.raw_type })) return true
    if (s.action_code === 'move_unit' && isBuilderUnit({ type: s.unit_type, raw_type: actionableMap.get(s.unit_id)?.raw_type })) {
      const bt = builderTaskMap.get(s.unit_id)
      const tx = Number(s.parameters.x)
      const ty = Number(s.parameters.y)
      const matched = bt?.nearby_targets.find((t) => t.x === tx && t.y === ty)
      const unitObj = actionableMap.get(s.unit_id)
      const wrapWidth = inspect.map_info?.wrap_x ? inspect.map_info.width : undefined
      const movingToActiveWonder = Boolean(
        unitObj &&
        (unitObj.mp ?? 0) >= 2 &&
        (plan?.active.some((a) => a.site && a.site.x === tx && a.site.y === ty) ||
          (inspect.active_wonder_sites || []).some((ws) => ws.x === tx && ws.y === ty)) &&
        hexDistance(unitObj, { x: tx, y: ty }, wrapWidth) <= 1
      )
      if (movingToActiveWonder) return true
      if (
        matched &&
        matched.distance === 1 &&
        (unitObj?.mp ?? 0) >= 2 &&
        !(matched.terrain || '').includes('_HILLS') &&
        !['FEATURE_FOREST', 'FEATURE_JUNGLE', 'FEATURE_MARSH'].includes(matched.feature || '')
      ) {
        return true
      }
    }
    return false
  })

  const nonEndSteps = executableSteps.filter((s) => s.action_code !== 'end_turn')
  const existingEnd = executableSteps.find((s) => s.action_code === 'end_turn')
  const dedications = inspect.dedications
  const dedicationChoices = dedications?.choices ?? []
  const ranked = [
    ...[...requestedDedications].flatMap((item) => dedicationChoices.filter((choice) => choice.item === item)),
    ...dedicationChoices.filter((choice) => !requestedDedications.has(choice.item)),
  ]
  const dedicationSteps: TurnActionStep[] = ranked.slice(0, dedications?.remaining ?? 0).map(({ item, name }) => ({
    unit_id: 0,
    unit_name: '时代着力点',
    unit_type: '时代',
    coords: `T${inspect.turn}`,
    action_code: 'choose_dedication',
    action_label: `选择时代着力点：${name}`,
    parameters: { item },
    target: name,
    urgency: 'critical',
    reason: '完成新时代的着力点选择',
  }))
  const shouldDeferEndTurn =
    modelRequestedDefer || (deferredSameTurnActions.length > 0 && phaseIndex < maxPhases)
  const finalOrdered: TurnActionStep[] = [...dedicationSteps, ...nonEndSteps]
  if (!shouldDeferEndTurn && dedicationSteps.length >= (dedications?.remaining ?? 0)) {
    finalOrdered.push(
      existingEnd || {
        unit_id: -1,
        unit_name: '回合推进',
        unit_type: '系统',
        coords: `T${inspect.turn} → T${inspect.turn + 1}`,
        action_code: 'end_turn',
        action_label: `结束第 ${inspect.turn} 回合`,
        parameters: {},
        target: `推进至第 ${inspect.turn + 1} 回合`,
        urgency: 'low',
        reason: '所有待办步骤执行完成后自动推进至下一回合',
      }
    )
  }

  const thoughtProcess =
    (typeof parsed?.thought_process === 'string' && parsed.thought_process.trim()) ||
    rawReasoning.trim() ||
    content.trim() ||
    `已完成第 ${inspect.turn} 回合局势评估。`

  const combinedThought =
    rawReasoning.trim() &&
    typeof parsed?.thought_process === 'string' &&
    parsed.thought_process.trim() &&
    !parsed.thought_process.includes(rawReasoning.trim().slice(0, 30))
      ? `${rawReasoning.trim()}\n\n【推演总结】\n${parsed.thought_process.trim()}`
      : thoughtProcess

  const turnSummary =
    (typeof parsed?.turn_summary === 'string' && parsed.turn_summary.trim()) ||
    `T${inspect.turn} 待执行 ${finalOrdered.length} 步：${finalOrdered.map((s) => s.action_label).join(' → ')}`

  // The normalizer can also require a fresh observation after certain actions.
  // Preserve a continuation goal even when the model originally proposed end_turn.
  const continuationNote = shouldDeferEndTurn
    ? rawContinuationNote || (params.config.thinking_intensity === 'adaptive'
      ? `执行后复核${(deferredSameTurnActions.length ? deferredSameTurnActions : nonEndSteps)
          .map((s) => s.action_label).join('、')}产生的后续待办、合法候选和新风险，衔接剩余步骤。`.slice(0, 240)
      : undefined)
    : undefined

  return {
    thought_process: combinedThought,
    turn_summary: params.config.thinking_intensity === 'adaptive' && finalOrdered.length
      ? finalOrdered.map(s => {
          const p = s.parameters
          const details = [p.item != null ? translateCode(String(p.item)) : '',
            p.unit_id != null ? `单位#${p.unit_id}` : '', p.city_id != null ? `城市#${p.city_id}` : '',
            p.x != null && p.y != null ? `(${p.x},${p.y})` : '', p.choice != null ? String(p.choice) : ''].filter(Boolean)
          return [ACTION_LABEL_ZH[s.action_code] || s.action_code, ...details].join(' ')
        }).join('；') : turnSummary,
    prepared_plan: buildPreparedPlan(params, parsed.rolling_plan, finalOrdered, shouldDeferEndTurn),
    monitored_domains:parseMonitored(parsed.monitored_domains),
    commitments:parseCommitments(parsed.commitments,inspect.turn),
    plan_updates:parsePlanUpdates(parsed.plan_updates,inspect.turn),
    request_strategy_refresh:parsed.request_strategy_refresh === true,
    unit_final_actions: finalOrdered,
    defer_end_turn: shouldDeferEndTurn,
    continuation_note: continuationNote,
    elapsed_ms,
    raw_reasoning: rawReasoning || undefined,
    parse_failed: false,
  }
}

export async function invokeLocalModelForQuestion(params: {
  question: string
  unitProgression?: { source: 'live' | 'saved_turn_only'; units?: ReturnType<typeof describeUnitProgression> }
  turnNumber: number
  matchInfo?: {
    civilization: string
    leader: string
    leader_type?: string | null
    ruleset: string
    difficulty: string
    game_speed: string
    map_type: string
    game_modes: unknown
  }
  resources: unknown
  units: unknown
  cities: unknown
  factions: unknown
  plans: unknown
  pendingSteps: unknown
  activeWonderSites?: LiveInspectResult['active_wonder_sites']
  builderTasks?: LiveInspectResult['builder_tasks']
  unitActions?: LiveInspectResult['unit_actions']
  leaderPlan?: ReturnType<typeof leaderPlan>
  mapInfo?: LiveInspectResult['map_info']
  recentMessages: Array<{ role: string; content: string }>
  onDelta?: (ev: StreamDeltaEvent) => void
  completionFn?: typeof streamLocalChatCompletion
  identityRetrieverFn?: typeof retrievePlayerIdentity
  knowledgeQuestionFn?: typeof retrieveKnowledgeForQuestion
}): Promise<{
  answer: string
  reasoning: string
  elapsed_ms: number
  knowledge_titles?: string[]
  context_usage?: TurnContextUsage
}> {
  const systemPrompt = `你是《文明 VI》助手「小文」。请基于当前回合的实机快照、对局设置与已开启游戏模式、我方文明与领袖特色能力（my_identity）、自动检索到的官方《风云变幻》百科数据（civ6_knowledge）、己方单位/城市/资源/势力/奇观施工格/建造者状态数据与已规划步骤，用简洁、准确、条理清晰的中文直接回答玩家的问题。不要捏造未观测到的地图信息或错误数值。回答规则与单位能力问题时，必须优先核对 my_identity 中的我方领袖与文明特色能力（例如秦始皇天命者可用建造者消耗劳力加速远古/古典奇观 15%、阿兹特克建造者可加速区域等）以及 supported_builder_actions（含 rush_wonder / rush_district），严禁仅凭通用单位词条否定领袖特色能力或小文已具备的操作能力。回答建造者为何未加速奇观等实机问题时，请核对建造者坐标、奇观实际施工格（active_wonder_sites / leader_plan.active）、地图卷绕距离与 unit_actions 中是否含 rush_wonder，如实指出实际原因（如建造者不在施工格上、尚未移动到位、或当前已排定其他步骤）。玩家说“从0到1级”“点天赋”“攒经验升级”是在问经验晋升。结合语境区分经验晋升（promotion_choices）和换兵种（upgrade）。当前能否执行以实机选项为准，若经验足够但没有合法选项，说明未确认限制原因。时代分及黄金时代门槛、使者、总督头衔与单位晋升或兵种换代无关。unit_progression.source 为 saved_turn_only 时，请明确只能确认已保存回合的状态。请保持思考精炼，尽快输出最终中文回答。`

  const retrieveQuestion = params.knowledgeQuestionFn || retrieveKnowledgeForQuestion
  const retrieveIdentity = params.identityRetrieverFn || retrievePlayerIdentity
  let retrievedDocs: Array<{ code: string; title: string; summary: string; details: string }> = []
  let identityHit: { identity: PlayerIdentityKnowledge; title: string; code: string } | null = null
  try {
    const [docs, idRes] = await Promise.all([
      retrieveQuestion(params.question),
      retrieveIdentity({
        leaderCode: params.matchInfo?.leader_type,
        leaderName: params.matchInfo?.leader,
        civilizationName: params.matchInfo?.civilization,
      }),
    ])
    retrievedDocs = docs
    identityHit = idRes
  } catch {
    retrievedDocs = []
    identityHit = null
  }

  const contextBlock = JSON.stringify({
    turn: params.turnNumber,
    match_info: params.matchInfo || undefined,
    my_identity: identityHit?.identity || undefined,
    supported_builder_actions: ['build_improvement', 'repair_improvement', 'remove_feature', 'harvest_resource', 'rush_wonder', 'rush_district'],
    leader_plan: params.leaderPlan || undefined,
    active_wonder_sites: params.activeWonderSites?.length ? params.activeWonderSites : undefined,
    builder_tasks: params.builderTasks?.length ? params.builderTasks : undefined,
    unit_actions: params.unitActions && Object.keys(params.unitActions).length > 0 ? params.unitActions : undefined,
    map_info: params.mapInfo || undefined,
    resources: params.resources,
    units: params.units,
    unit_progression: params.unitProgression,
    cities: params.cities,
    factions: params.factions,
    plans: params.plans,
    current_planned_steps: params.pendingSteps,
    civ6_knowledge: retrievedDocs.length > 0 ? retrievedDocs : undefined,
  })

  const historyMsgs: Array<{ role: 'user' | 'assistant'; content: string }> =
    params.recentMessages.slice(-6).map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
    }))

  const runCompletion = params.completionFn || streamLocalChatCompletion
  let streamed = await runCompletion({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `当前回合局势上下文：\n${contextBlock}` },
      ...historyMsgs,
      { role: 'user', content: params.question },
    ],
    maxTokens: 32768,
    temperature: 0.85,
    topP: 0.95,
    topK: 20,
    presencePenalty: 0.6,
    reasoningEffort: 'high',
    reasoningBudgetTokens: 16384,
    callSite: 'turn_qa',
    turnNumber: params.turnNumber,
    onDelta: params.onDelta,
  })
  let totalElapsedMs = streamed.elapsed_ms
  let contextUsage = usageToTurnContext(streamed.usage)

  if (streamed.truncated || streamed.incomplete_stream || streamed.runaway_output) {
    const retryStreamed = await runCompletion({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `当前回合局势上下文：\n${contextBlock}` },
        ...historyMsgs,
        { role: 'user', content: `${params.question}\n\n注意：上一次回答未完整生成。请精简思考过程，直接给出清晰完整的中文回答。` },
      ],
      maxTokens: 65536,
      temperature: 0.7,
      topP: 0.95,
      topK: 20,
      presencePenalty: 1.0,
      reasoningEffort: 'high',
      reasoningBudgetTokens: 16384,
      callSite: 'turn_qa_retry',
      turnNumber: params.turnNumber,
      onDelta: params.onDelta,
    })
    totalElapsedMs += retryStreamed.elapsed_ms
    contextUsage = mergeTurnContextUsage(contextUsage, usageToTurnContext(retryStreamed.usage))
    streamed = retryStreamed
  }

  const elapsed_ms = totalElapsedMs
  const rawContent = streamed.content
  const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/)
  const reasoning = (streamed.reasoning || thinkMatch?.[1] || '').trim()
  const cleanedContent = rawContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  const answer = (streamed.truncated || streamed.incomplete_stream || streamed.runaway_output ? '【回答未完整生成】\n' : '') + (
    cleanedContent ||
    (reasoning
      ? `（推理篇幅较长未单独输出正文，以下为小文分析要点）\n\n${reasoning.slice(-600)}`
      : '暂未生成回答，请重试。'))

  const knowledgeTitles = Array.from(
    new Set([
      ...(identityHit?.title ? [identityHit.title] : []),
      ...retrievedDocs.map((d) => d.title),
    ])
  )
  return {
    answer,
    reasoning,
    elapsed_ms,
    knowledge_titles: knowledgeTitles,
    ...(contextUsage ? { context_usage: contextUsage } : {}),
  }
}
