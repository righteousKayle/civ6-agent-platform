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
import { reportedTurnStrategies, type StrategySelection } from './strategySelection.js'
import { unitActivityState, unitAwaitingOrder, unitHasOngoingOrder } from '../domain/unitActivity.js'
import type { describeUnitProgression } from '../domain/unitProgression.js'
import { leaderPlan, type Site } from './leaderPlan.js'
import { buildMacroDecisionHints } from '../learning/macroPacing.js'
import {
  departingUnits,
  exposed,
  hexDistance,
  isOwnCityTile,
  isSoleDefender,
  risks,
  type Frame,
  type Memory,
  type SafetyWorld,
} from '../learning/policy.js'
import { ACTION_LABEL_ZH, translateCode } from '../domain/i18n.js'
import { sanitizeActionParameters, type LiveInspectResult, type LiveMapSnapshot } from '../bridge/mcpClient.js'
import {
  buildUnitMovementHistories,
  normalizeX,
} from '../domain/explorationContext.js'
import {
  buildSpatialBase,
  getUnconditionalMoveBlockReason,
} from '../domain/spatialBase.js'
import {
  runCompletionWithSpatialTools,
  SPATIAL_TOOL_PROMPT_NOTE,
} from '../domain/spatialTools.js'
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
  type LlmChatMessage,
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
  evidence?: Record<string, unknown>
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

const TURN_SYSTEM_PROMPT = `你是《文明 VI》助手「小文」。实时观测、游戏知识、玩家意图与候选策略组成当前决策背景。由你自行形成游戏决策并输出当前批次的步骤清单。end_turn 结束回合；若需要先执行一批动作再依据新状态继续决策，defer_end_turn=true 表示执行后刷新实机观测，continuation_note 记录下一阶段的意图。
实机数据与动作说明：
1. civ6_knowledge 提供游戏百科数据（科技尤里卡、政策效果、政体槽位、单位战力、世界奇观造价与选址、区域相邻加成、城邦宗主国特效、总督晋升与伟人效果）。
2. MP 是单位当前剩余移动力；actionable_units、inactive_units 与 available_inplace_actions 提供单位的实机状态及可用操作。
3. dialogue 表示当前外交弹窗，choices 为实机允许的回复。respond_to_dialogue 的 parameters={"dialogue_id":dialogue.id,"statement_serial":dialogue.serial,"choice":"WELCOME|REFUSE|EXIT"}。
4. 政体/政策/科研/市政/生产/使者/宗教：
   - needs_government、needs_policies、needs_research、needs_civic 与 needs_production 描述当前实机待办。change_government 的 parameters={"item":"GOVERNMENT_..."}；set_policy_slot 的 parameters={"slot":槽位数字,"item":"POLICY_..."}；research 的 parameters={"item":"TECH_..."}；civic 的 parameters={"item":"CIVIC_..."}。
   - set_production 设置或追加城市生产项目：
     * 普通单位/建筑/项目：parameters={"city_id":数字,"item":"..."}（item 来自 available_production，忙碌城市也可切换到其 available_production 中的其他项；若希望追加到队列末尾而非替换当前项目，可附加 "append": true；注意 available_production 仅列可切换项，故意不包含城市当前正在建造的项目，看到当前项目不在列表中属正常现象，非数据不一致）；
     * 新拍世界奇观（BUILDING_* 奇观）与专业区域（DISTRICT_*）：placement_candidates 的 item 和 valid_tiles 为实机验证的项目与选址，parameters={"city_id":数字,"item":"BUILDING_...或DISTRICT_...","x":合法x,"y":合法y}。
     * 恢复已拍下但暂停施工的奇观或专业区域：从 resumable_sites（或 active_wonder_sites / active_district_sites）挑选对应城市的 item 及真实坐标，parameters={"city_id":数字,"item":"...","x":真实x,"y":真实y}；
   - 城市地块与市民管理（依据 tile_base 基础地块底座与 city_tiles 关联关系）：
     * tile_base 为全图相关地块的唯一真源（键为 "x,y"，含地形 t、地貌 f、六维产出 y=[粮,产,金,科,文,信]、资源 r、改良 im、区域 di、奇观 wo、淡水 fw、河流 rv、归属 ow、pass:false 不可通行）；city_tiles[city_id] 通过坐标关联给出 worked_tiles（当前工作格）、idle_workable_tiles（本城空闲可工作格）、owned_resources（已拥有资源格）、ring3_unowned_resources（3 环未占领资源格）、purchasable_plots 与 swappable_plots，查 tile_base["x,y"] 即可对比完整产出与资源；
     * 购买地块：从 city_tiles[city_id].purchasable_plots 中选择且确保金币余额足够时输出 purchase_plot，parameters={"city_id":城市ID,"x":x,"y":y}（如抢关键资源/奇观格/高相邻格）；
     * 交换地块归属（切地）：从 city_tiles[city_id].swappable_plots 中选择输出 swap_tile，parameters={"city_id":目标接收城市ID,"x":x,"y":y}（如把邻城的森林/石头/高产格切给目标城）；
     * 锁定/解锁市民：对照 city_tiles[city_id].worked_tiles 与 idle_workable_tiles 在 tile_base["x,y"] 中的六维产出（[粮,产,金,科,文,信]）与资源，输出 manage_citizen，parameters={"city_id":城市ID,"x":x,"y":y,"locked":true|false}（对空闲高产格输出 locked:true 可直接调配并锁定市民，对已锁定低产格输出 locked:false 释放）。
   - purchase_options 提供各城实机购买候选、价格和币种。purchase_item 的 parameters={"city_id":数字,"item":"...","currency":"gold|faith"}。economy 中包含金币、信仰及当前产出；正在生产的城市也可购买。
   - needs_envoys 表示存在可派遣的使者，send_envoy 的 parameters={"target_player":城邦player_id}。
   - dedications.remaining 为尚未选择的时代着力点数量，dedications.choices 为实机选项，choose_dedication 的 parameters={"item":"..."}。
   - religion.can_choose_pantheon 与 religion.can_found_religion 描述实机状态，choose_pantheon（{"item":"BELIEF_..."}）的选项见 religion.available_pantheons，found_religion 的 item 见 religion.available_religions，add_belief 的 item 见 religion.available_beliefs，spread_religion 的目标见 religion.spread_targets（{"unit_id":单位ID,"x":目标x,"y":目标y}）。
   - 有空闲间谍（spy_tasks 非空）时可输出 spy_mission（{"unit_id":单位ID,"item":"UNITOPERATION_SPY_...","x":当前x,"y":当前y}）或 spy_travel（{"unit_id":单位ID,"x":目标x,"y":目标y}）；世界议会投票开启（world_congress.voting_open=true）时依据 world_congress.resolutions 与 favor 输出 congress_vote 与 congress_submit。
   - decision_hints 包含 pantheon_window 万神殿窗口及 empire_amenity_delta_if_plus1/minus1 帝国宜居度变动的估算影响。
5. 主要文明外交与交易：
   - open_diplomacy 的 parameters={"target_player":id,"interaction":"DIPLOMATIC_DELEGATION|DECLARE_FRIEND|RESIDENT_EMBASSY|DENOUNCE|DECLARE_SURPRISE_WAR|DECLARE_FORMAL_WAR|MAKE_PEACE"}，该文明的 available_actions 为实机提供的交互选项。
   - incoming_deal 是对方当前报价，ME=我方支付，THEM=对方支付，*后为数量，@后为持续回合（0为一次性）。respond_to_deal 的参数为 {"target_player":id,"accept":true|false}。
   - propose_exchange 的参数为 {"target_player":id,"offer":"GOLD|FAVOR|RESOURCE_...","offer_amount":数量,"offer_duration":回合数,"request":"GOLD|FAVOR|RESOURCE_...","request_amount":数量,"request_duration":回合数}。offer 是我方提供的物品，request 是对方提供的物品。GOLD 的 duration=0 表示一次性金币，duration>0 时 amount 表示每回合金币。资源交易的 duration 为持续回合，省略时使用游戏提供的默认值。该动作支持买卖奢侈品、战略资源与币种互换。
   - diplomacy_details 中 tradeable_resources 与 our_tradeable_resources 分别为游戏观察到的对方和我方可交易资源、最大数量和期限；luxury_resources 为已观测的奢侈品持有/使用情况，extra_luxuries 为库存数量至少为 2 的奢侈品，economy 为我方经济实况。recent_exchanges 是近期实际报价、成交或拒绝等回读结果。价格、数量、买卖对象和是否交易由你根据这些数据自行决定。
6. 总督与伟人（依据 governors 与 great_people）：
   - 若 governors.points_available > 0，可输出 appoint_governor（{"item":"GOVERNOR_..."}）或 promote_governor（{"item":"GOVERNOR_...","promotion":"GOVERNOR_PROMOTION_..."}）；若已任命总督尚未派驻（city_id < 0），可输出 assign_governor（{"city_id":城市ID,"item":"GOVERNOR_..."}）；
   - 若 great_people 中有 can_recruit=true，可输出 recruit_great_person（{"individual_id":数字}）或 reject_great_person；符合赞助条件时可输出 patronize_great_person（{"individual_id":数字,"currency":"gold|faith"}）。
7. 单位操作（针对 actionable_units、inactive_units 中 can_reorder=true 的持续指令单位，以及 attack_options / unit_upgrades / unit_promotions）：
   - unit_promotions 描述经验晋升选项，unit_upgrades 描述兵种换代选项，unit_progression 描述前置科技及尚待解锁的兵种。时代分、使者和总督头衔不参与这两种操作。
   - 参数为 {"unit_id":单位ID} 的动作：found_city / fortify_unit / heal_unit / skip_unit / sleep_unit / alert_unit / repair_improvement / remove_feature / harvest_resource / rush_wonder / rush_district / upgrade_unit / activate_great_person。fortify_unit / alert_unit / heal_unit 是战斗单位的行动；rush_wonder / rush_district / remove_feature / harvest_resource 是建造者消耗劳力的原地行动。available_inplace_actions 记录实机可用性。
   - 持续指令的动作语义：skip_unit 表示让该单位本回合原地待命，会中断正在执行的移动路线；sleep_unit 也会中断路线。如果决定维持现有移动指令，本批 steps 中省略该单位的动作，正常 end_turn 即可让游戏继续寻路。can_reorder=true 表示仍可主动改派或中断指令，needs_order=false 表示游戏当前无需为该单位补发指令。
   - 本助手的开图、侦察、寻村和巡逻使用 move_unit（parameters={"unit_id":单位ID,"x":目标x,"y":目标y}）。可指定相邻格，也可指定远处目标交由游戏跨回合寻路。map_overview.fog_boundary 是紧邻黑雾的已揭露陆地边界，water_fog_boundary 是水域边界，map_overview.pois 包含已揭露的部落村庄和蛮族哨站，tile_base["x,y"].fog 为相邻黑雾格数。
     * recent_positions 来自真实规划快照及已确认移动的起止坐标，visited_tiles 是近期已观测到单位到达过的格子。这些记录可能省略途中经过的格子。oscillation_detected 仅描述近期记录的位置重复或方向折返，不能判断折返是否有战术或地形原因。
     * check_unit_path / inspect_tile_area / check_tile_distance 提供基于已揭露地图的路线估算、周边信息及距离。available_move_tiles 是游戏对相邻格的实时移动操作预检结果；check_unit_path.starts_this_turn 表示估算路径的首步是否预计在本回合发生；arrival_mp 是预计到达后的剩余移动力。blocked_actions_this_turn 记录实机拒绝的操作。
   - available_inplace_actions 是原地指令的实机可用列表。move_unit / build_improvement / repair_improvement / melee_attack / ranged_attack / trade_route 等行动的可用性由各自的实机观测与预检提供。
   - 目标坐标类操作：move_unit / melee_attack / ranged_attack / air_attack / trade_route，parameters={"unit_id":单位ID,"x":目标x,"y":目标y}；城市城防射击用 city_ranged_attack，parameters={"city_id":城市ID,"x":目标x,"y":目标y}。坐标系为 +x=东、+y=北；adjacent_blocked、nearby_impassable 与 tile_base["x,y"].pass 描述通行障碍。
   - 需 item：build_improvement（{"unit_id":ID,"item":"IMPROVEMENT_..."}）、promote_unit（{"unit_id":ID,"item":"PROMOTION_..."}）。
   - 商人（UNIT_TRADER）的 trade_route 从当前起始城发起路线，parameters={"unit_id":对应商人ID,"x":目标x,"y":目标y}。trade.capacity、trade.used 为商路容量和已用数量；trade.targets 中 legal 表示实机合法性，kind 为 domestic 内商或 foreign 外商，unit_id 是对应商人，yields、dest_yields、path_length、trips、turns 描述路线双方收益、长度和预计耗时。商人可原地待命或发起商路，由你决定。
8. 建造者（UNIT_BUILDER）操作依据 builder_tasks、actionable_units 中的客观安全状态（exposed_to_hostiles）与 tile_base 地块信息：
   - 可结合 leader_plan 中已开工奇观的真实坐标与工期数据，并用 check_unit_path 核实目标格及沿途的敌军威胁距离（target_min_hostile_dist / path_min_hostile_dist），自行决定撤退避险（move_unit）、修复（repair_improvement）、改良（build_improvement）、砍树清地貌（remove_feature）、收获加成资源（harvest_resource）、加速奇观/区域（rush_wonder / rush_district）或原地待命（skip_unit）。
   - builder_tasks 中 can_remove_feature、can_harvest_resource 表示当前格实机允许清除地貌或收获资源，nearby_chops 是已解锁的附近候选地块（FEATURE=地貌，RESOURCE=加成资源，owner_city_id=收益归属城市），含路径估算及到达时剩余移动力。remove_feature、harvest_resource 的参数均为 {"unit_id":单位ID}，作用于单位所在格并消耗劳力。feature、resource 是当前地块代码，tile_base 提供对应地块的地貌、资源、产出与改良状态，城市生产和总督状态在 cities、governors 中提供。
   - 需要配合 swap_tile / set_production 分步操作时，可设 defer_end_turn=true 并在 continuation_note 说明下阶段衔接动作。
9. 开拓者（UNIT_SETTLER）可自行权衡原地建城（found_city）、移动至目标（move_unit）或原地待命（skip_unit）。settler_sites 提供部分按客观类别轮询采样的候选信息（分别覆盖奇观一、二、三环，最终按六角格距离排列）：fresh_water、coastal、plains_hill、ring1_yields（[粮,产,金,科,文,信]）、ring2_extra_yields（2 环科/文/信加成）、luxuries、strategics、bonuses、natural_wonders/natural_wonder_tiles（前两环总数）、natural_wonder_ring1_tiles/natural_wonder_ring2_tiles/natural_wonder_ring3_tiles（各环奇观格数）、adjacency_tiles、chop_tiles、distance 以及 reachable、path_steps、path_turns、first_step。map_overview.high_yield_tiles、natural_wonders、map_overview.unclaimed_resources（均关联至 tile_base["x,y"]）与通用空间工具（check_unit_path、find_map_tiles、preview_city_site）提供进一步地图信息。受城市最小间距限制，刚出城的开拓者到合法城址的距离通常至少为 4；move_unit 支持跨回合寻路。
10. 回合结束与同回合分步：
   - 如果本批步骤执行完即可结束本回合，在 steps 最后追加一条 action_code="end_turn"、parameters={}，并设 "defer_end_turn": false；
   - 如果本回合需要分步（例如：先切生产队列再让建造者加速并切回原项目、先交易/卖资源筹钱再购买或升级、先开图探视野再决定其他单位走位、先换政体/政策再执行后续操作），只输出当前实机已合法的前置步骤（可合并互不依赖的其他动作），不要输出 end_turn，设 "defer_end_turn": true，并在 "continuation_note" 写清下阶段要衔接的具体动作与目标（如原生产项）；
   - same_turn_context 表示本回合第 phase_index 段（上限 max_phases 段），executed_steps 记录已确认步骤，previous_continuation_note 记录此前续步意图，turn_user_instruction 记录玩家指令。
11. user_instruction 或 same_turn_context.turn_user_instruction 是玩家的补充指令，由其决定本回合的具体目标和约束。
12. 输出为下方定义的单个 JSON 对象，观测信息与百科数据提供决策所需的游戏事实。

13. learning.memory 记录阶段目标、近期事件和待解决问题；my_identity 提供当前文明和领袖的独特能力。inactive_units 包含当前无待办的持续指令单位和无法下令的单位；activity_state=following_route 或 operation_in_progress 表示正在执行持续指令，movement_exhausted 表示移动力耗尽。route_target 是从最近已确认的移动指令推断的目标。
14. active_strategies 是候选策略，learning.lessons 是历史经验，risk_feedback 是当前方案的风险评估。strategy_ids 记录本批决策实际采用的策略 ID，无采用为 []；reason 描述该步决策依据；lesson_ids 记录实际影响该步的历史经验标识。是否采用候选策略、历史经验或调整行动由你判断。
15. monitored_domains 只列实际检查过且数据存在的领域。commitments 最多四项，记录本回合之后至多十回合内可由已确认动作验证的具体承诺，参数使用真实 ID/代码，时间为绝对回合，无可靠承诺填空数组。
16. 长期战略与跨回合连续性：
    - strategic_plan 是当前生效的本局长期战略，含阶段主线、可检验里程碑、科技/市政目标、各城职能定位与资源预留；active_commitments 是前几回合尚未兑现的承诺。
    - strategic_plan.resumable_after_crisis 标记危机结束后待重新评估的目标。
    - plan_updates 可记录里程碑、承诺和资源预留的变化（每项含 target_kind: "commitment"|"milestone"|"reservation", target_id, op: "pause"|"resume"|"complete"|"abandon"|"add_reservation"|"release_reservation", reason, 可选 resume_condition）；无需调整为 []。request_strategy_refresh=true 表示请求重算长期战略。
严格输出单个 JSON 对象：
{
  "thought_process": "简要中文决策依据与预期结果",
  "turn_summary": "一句话总结本批待执行步骤（不超过 45 字）",
  "strategy_ids": [],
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
      "action_code": "respond_to_dialogue | open_diplomacy | respond_to_deal | propose_exchange | change_government | set_policy_slot | research | civic | set_production | purchase_item | purchase_plot | swap_tile | manage_citizen | send_envoy | appoint_governor | assign_governor | promote_governor | recruit_great_person | choose_pantheon | choose_dedication | found_city | build_improvement | repair_improvement | remove_feature | harvest_resource | rush_wonder | rush_district | move_unit | melee_attack | ranged_attack | city_ranged_attack | upgrade_unit | promote_unit | trade_route | skip_unit | end_turn ...",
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
  rawMap?: LiveMapSnapshot | null
  history?: Frame[]
  unitProgression?: ReturnType<typeof describeUnitProgression>
  world?: SafetyWorld
  attemptedDiplomacy?: Array<{ target_player: number; interaction: string }>
  recentExchanges?: Array<{ turn: number; parameters: Record<string, unknown>; outcome: string | null; summary: string }>
  unsuccessfulExploreUnits?: number[]
  blockedActions?: Array<{
    action_code: string
    unit_id?: number
    city_id?: number
    x?: number
    y?: number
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
    max_mp?: number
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
    ...(inspect.builder_tasks || []).filter((b) =>
      (b.can_build_here?.length ?? 0) > 0 || b.can_remove_feature || b.can_harvest_resource ||
      inspect.unit_actions?.[String(b.unit_id)]?.some(a =>
        ['build_improvement', 'repair_improvement', 'remove_feature', 'harvest_resource', 'rush_wonder', 'rush_district'].includes(a)),
    ).map((b) => b.unit_id),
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
    if (raw && !unitAwaitingOrder(raw.activity, raw.auto_explore)) {
      return false
    }
    return true
  })
}

function canReorderUnit(u: TurnPlanningInput['units'][number], inspect: LiveInspectResult): boolean {
  const raw = inspect.units?.[String(u.id)]
  return u.mp > 0 && unitHasOngoingOrder(raw?.activity, raw?.auto_explore)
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
  const actionableIdSet = new Set(actionableUnits.map(u => u.id))
  const spatialUnits = params.units.filter(u => actionableIdSet.has(u.id) || canReorderUnit(u, inspect))
  const fullWorld = params.world as
    | (SafetyWorld & { host?: string; player?: number; ruleset?: string })
    | undefined
  const movementHistories =
    params.history?.length || params.sameTurnContext?.executedSteps?.length
      ? buildUnitMovementHistories({
          world: {
            session: inspect.session,
            host: fullWorld?.host ?? params.history?.at(-1)?.world.host ?? '',
            player: fullWorld?.player ?? params.history?.at(-1)?.world.player ?? 0,
            ruleset: inspect.ruleset ?? fullWorld?.ruleset ?? params.history?.at(-1)?.world.ruleset ?? 'RULESET_EXPANSION_2',
            turn: inspect.turn,
            mapInfo: inspect.map_info,
          },
          units: spatialUnits,
          history: params.history || [],
          sameTurnExecutedSteps: params.sameTurnContext?.executedSteps,
        })
      : new Map()
  const spatialBase = buildSpatialBase({
    rawMap: params.rawMap,
    inspect,
    actionableUnits: spatialUnits,
  })
  const exposedBuilderIds = new Set<number>([
    ...(params.learning?.memory.atRisk || []),
    ...params.units.filter((u) => isBuilderUnit(u) && exposed(safetyWorld, u)).map((u) => u.id),
  ])
  const macroHints = buildMacroDecisionHints(
    inspect,
    params.config.victory_goal,
    Boolean(params.learning?.memory.pantheonChosen),
  )

  const hasProductionOptions = Boolean(
    inspect.production_options && Object.keys(inspect.production_options).length > 0,
  )
  const inactiveUnits = params.units.filter((u) => !actionableIdSet.has(u.id))
  const confirmedUnitActions = [
    ...(params.history || []).filter(f => f.world.session === inspect.session && f.world.turn <= inspect.turn)
      .flatMap(f => f.submitted.filter(s => s.status === 'confirmed')),
    ...(params.sameTurnContext?.executedSteps || []),
  ].reverse()
  const describeActivity = (u: TurnPlanningInput['units'][number]) => {
    const raw = inspect.units?.[String(u.id)]
    const activityState = unitActivityState(raw?.activity, raw?.auto_explore)
    const last = confirmedUnitActions.find(s => Number(s.parameters.unit_id) === u.id)
    const x = last?.parameters.x
    const y = last?.parameters.y
    const hasRoute = activityState === 'operation_in_progress' && last?.action_code === 'move_unit' &&
      typeof x === 'number' && typeof y === 'number' && (u.x !== x || u.y !== y)
    return {
      activity_state: hasRoute ? 'following_route' : activityState,
      movement_exhausted: u.mp <= 0,
      needs_order: u.id === inspect.ready_unit || (u.mp > 0 && unitAwaitingOrder(raw?.activity, raw?.auto_explore)),
      can_reorder: canReorderUnit(u, inspect),
      ...(hasRoute ? { route_target: { x, y }, status: '正在自动寻路' } : {}),
    }
  }
  const describeMovement = (u: TurnPlanningInput['units'][number]) => {
    const hist = movementHistories.get(u.id)
    const spatialRel = spatialBase?.unit_relations.get(u.id)
    return {
      ...(inspect.unit_move_options?.[String(u.id)] !== undefined
        ? { available_move_tiles: inspect.unit_move_options[String(u.id)] } : {}),
      ...(hist?.recent_positions?.length ? { recent_positions: hist.recent_positions } : {}),
      ...(hist?.visited_tiles?.length ? { visited_tiles: hist.visited_tiles } : {}),
      ...(hist?.last_direction ? { last_direction: hist.last_direction } : {}),
      ...(hist && hist.turns_stationary > 0 ? { turns_stationary: hist.turns_stationary } : {}),
      ...(hist?.oscillation_detected
        ? { oscillation_detected: true, oscillation_note: hist.oscillation_note } : {}),
      ...(spatialRel?.adjacent_blocked?.length ? { adjacent_blocked: spatialRel.adjacent_blocked } : {}),
      ...(spatialRel?.nearby_impassable?.length ? { nearby_impassable: spatialRel.nearby_impassable } : {}),
    }
  }
  const derivedDecisionHints: Record<string, unknown> = {
    ...(macroHints.pantheon_window ? { pantheon_window: macroHints.pantheon_window } : {}),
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
  }

  const userPayload = {
    turn: inspect.turn,
    active: inspect.active,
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
    ...(!hasProductionOptions ? { available_production: inspect.available_production || {} } : {}),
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
    ready_unit_actions: (inspect.ready_unit_actions || []).filter((a) => a !== 'explore'),
    actionable_units: actionableUnits.map((u) => {
      const rawAvail =
        inspect.unit_actions?.[String(u.id)] ??
        (u.id === inspect.ready_unit ? inspect.ready_unit_actions : undefined)
      const avail = rawAvail?.filter((a) => a !== 'explore')
      const isExposed = exposed(safetyWorld, u)
      return {
        ...u,
        ...describeActivity(u),
        ...(isExposed ? { exposed_to_hostiles: true } : {}),
        ...(avail ? { available_inplace_actions: avail } : {}),
        ...describeMovement(u),
      }
    }),
    ...(params.blockedActions?.length ? { blocked_actions_this_turn: params.blockedActions } : {}),
    ...(inactiveUnits.length > 0 ? { inactive_units: inactiveUnits.map(u => ({
      ...u,
      ...describeActivity(u),
      ...(canReorderUnit(u, inspect) ? describeMovement(u) : {}),
      ...(exposed(safetyWorld, u) ? { exposed_to_hostiles: true } : {}),
      ...(canReorderUnit(u, inspect) && inspect.unit_actions?.[String(u.id)]
        ? { available_inplace_actions: inspect.unit_actions[String(u.id)].filter(a => a !== 'explore') }
        : {}),
    })) } : {}),
    learning: params.learning
      ? {
          memory: params.learning.memory,
          lessons: params.learning.lessons,
        }
      : undefined,
    ...(Object.keys(derivedDecisionHints).length > 0 ? { decision_hints: derivedDecisionHints } : {}),
    risk_feedback: params.riskFeedback,
    advisory_review: params.advisoryReview,
    current_research: inspect.research,
    current_civic: inspect.civic,
    builder_tasks: spatialBase ? spatialBase.builder_tasks : inspect.builder_tasks || [],
    settler_sites: spatialBase ? spatialBase.settler_sites : inspect.settler_sites || [],
    unit_upgrades: inspect.unit_upgrades || [],
    unit_promotions: inspect.unit_promotions || [],
    unit_progression: params.unitProgression,
    attack_options: inspect.attack_options || [],
    inactive_units_count: inactiveUnits.length,
    movement_exhausted_units_count: params.units.filter(u => u.mp <= 0).length,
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
    luxury_resources: inspect.luxury_resources,
    ...(params.recentExchanges?.length ? { recent_exchanges: params.recentExchanges } : {}),
    city_states: metCityStates,
    met_civs: inspect.met_civs || [],
    diplomacy_details: inspect.diplomacy_details || [],
    governors: inspect.governors || null,
    great_people: (inspect.great_people || []).filter((g) => g.can_recruit || g.can_patronize_gold || g.can_patronize_faith),
    dedications: inspect.dedications || null,
    religion: inspect.religion || null,
    ...(inspect.spy_tasks?.length ? { spy_tasks: inspect.spy_tasks } : {}),
    ...(inspect.world_congress ? { world_congress: inspect.world_congress } : {}),
    ...(spatialBase
      ? {
          spatial_legend: spatialBase.legend,
          tile_base: spatialBase.tile_base,
          map_overview: spatialBase.map_overview,
        }
      : {}),
    ...(spatialBase && Object.keys(spatialBase.city_tiles).length > 0
      ? { city_tiles: spatialBase.city_tiles }
      : inspect.city_tiles && Object.keys(inspect.city_tiles).length > 0
        ? { city_tiles: inspect.city_tiles }
        : {}),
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
  const hasTradeChoice = inspect.diplomacy_details?.some(d => !d.pending_deal && !d.incoming_deal &&
    d.available_actions.includes('MAKE_DEAL'))
  const incomingTrade = inspect.diplomacy_details?.find(d => d.incoming_deal)
  const mandatoryOpportunity = Boolean(
      idleProductionCityIds.length ||
      needsGovernment || needsPolicies || needsResearch || needsCivic || needsProduction || needsEnvoys ||
      inspect.religion?.can_choose_pantheon || inspect.dedications?.remaining || userPayload.great_people.length ||
      inspect.governors?.points_available || inspect.governors?.appointed?.some((g) => g.city_id < 0) ||
      inspect.unit_promotions?.length
    )
  const nonUnitOpportunity = mandatoryOpportunity || Boolean(hasAffordablePurchase || hasDiplomacyChoice || hasTradeChoice || incomingTrade || inspect.unit_upgrades?.length)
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
        used_prepared_plan: true, prepared_plan: useFollowUp ? undefined : prepared, strategy_selection: undefined }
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
  // Keep stable/rarely-changing context before per-turn state to maximize KV-cache prefix hits,
  // and serialize compactly to avoid wasting prefill/context tokens on indentation whitespace.
  const systemPrompt = simpleContact
    ? '你是文明VI外交助手。仅根据真实弹窗、玩家外交约束、适用候选策略和长期战略，选择一个合法回复。strategy_ids 只列出实际采用的 active_strategies 中的策略 ID，无适用策略填 []。只输出单个 JSON 对象，格式示例：{"thought_process":"...","turn_summary":"...","strategy_ids":[],"steps":[{"action_code":"respond_to_dialogue","parameters":{"dialogue_id":dialogue.id,"statement_serial":dialogue.serial,"choice":"WELCOME"}}]}。steps 仅含 1 项且 action_code 必须为 "respond_to_dialogue"，parameters 必须填写 dialogue_id、statement_serial、choice（choice 必须来自 dialogue.choices）。不要规划与弹窗无关的游戏动作。'
    : tier
    ? TURN_SYSTEM_PROMPT + '\n自适应思考 context：planning_focus 描述本次分析阶段，unconfirmed_steps 是前一批尚未确认的动作，最新实机状态用于核对执行结果。'
    : TURN_SYSTEM_PROMPT
  const lookaheadPrompt = params.enablePreparedPlanning && tier && !simpleContact ? '\n可选 rolling_plan：{"turns":3,"quiet_when_unchanged":true} 表示在指定的 1–4 回合内、局势无实质变化时可以复用当前安排。follow_up={action_code:"found_city"或"build_improvement",unit_id:数字,x:数字,y:数字,item:改良代码（仅改良时）} 描述模型选择的到达指定坐标后的后续动作。系统在真实状态符合时复用。' : ''
  const focus: Record<AdaptiveTier, string> = {
    quiet: '当前观测的回合待办较少，既定生产、科研、承诺及交易等机会见实机数据。',
    routine: '本回合待办、可执行机会及相关环境信息。',
    continuation: '前一批动作已核验。本批包含最新观测、已执行步骤和先前续步意图。',
    review: 'advisory_review 为先前计划，risk_feedback 包含评估结果。',
    important: '本回合存在更多待办或重要选择。',
    deep: '当前局势、战略计划、风险和全部可观察行动。',
  }
  const buildUserContent = (effectiveTier?: AdaptiveTier) => simpleContact ? JSON.stringify({
    player_config: params.config, dialogue: inspect.dialogue, met_civs: inspect.met_civs,
    active_strategies: params.strategies,
    diplomacy: params.strategicPlan?.diplomacy_stance, economy: inspect.economy,
    relevant_lessons: params.learning?.lessons.filter(l => l.category === 'diplomacy'),
  }) : JSON.stringify({
    ...stablePrefix,
    active_strategies: params.strategies,
    ...(params.strategicPlan ? { strategic_plan: params.strategicPlan } : {}),
    ...(!spatialBase ? { natural_wonders: inspect.natural_wonders || [] } : {}),
    ...(!spatialBase && inspect.revealed_map_resources?.length
      ? { revealed_map_resources: inspect.revealed_map_resources }
      : {}),
    civ6_knowledge: knowledgePack && knowledgePack.total_matched > 0 ? knowledgePack : undefined,
    ...userPayload,
    ...(effectiveTier ? { planning_focus: focus[effectiveTier] } : {}),
  })
  const userContent = buildUserContent(tier)
  const hasSpatialDecision =
    spatialUnits.length > 0 ||
    idleProductionCityIds.length > 0 ||
    Object.keys(inspect.city_tiles || {}).length > 0 ||
    (inspect.placement_candidates?.length ?? 0) > 0
  const enableSpatialTools = Boolean(
    params.rawMap && params.rawMap.tiles?.length > 0 && !simpleContact && hasSpatialDecision,
  )
  const spatialToolPrompt = enableSpatialTools ? `\n${SPATIAL_TOOL_PROMPT_NOTE}` : ''
  const messages: LlmChatMessage[] = [
    { role: 'system', content: systemPrompt + lookaheadPrompt + spatialToolPrompt },
    { role: 'user', content: userContent },
  ]
  const toolRun = await runCompletionWithSpatialTools({
    runCompletion,
    messages,
    completionArgs: {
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
    },
    spatialContext: enableSpatialTools && params.rawMap
      ? { rawMap: params.rawMap, inspect, units: params.units }
      : null,
    finalNudge: '空间工具查询已达本轮上限。请勿再调用工具，直接结合以上工具返回结果输出最终单个合法 JSON 对象（含 thought_process、turn_summary、steps）。',
  })
  const streamed = toolRun.response
  const spatialToolRecords = toolRun.records
  const totalElapsedMs = toolRun.totalElapsedMs
  let contextUsage = toolRun.contextUsage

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
  advice.elapsed_ms = totalElapsedMs
  if (spatialToolRecords.length > 0) {
    const trace = spatialToolRecords.map((r) => `- ${r.summary}`).join('\n')
    advice.thought_process = `【空间工具查询（${spatialToolRecords.length} 次）】\n${trace}\n\n${advice.thought_process}`
  }
  let effectiveTier = tier

  // If the model finished its answer but emitted malformed JSON, repair the
  // existing decision before considering a costly second strategic inference.
  const originalActions = structuredActionSignatures(streamed.content)
  if (advice.parse_failed && tier && !params.advisoryReview && !streamed.truncated && !streamed.incomplete_stream &&
      !streamed.runaway_output && streamed.finish_reason === 'stop' && originalActions && streamed.content.length <= 12000) {
    const repair = await runCompletion({
      messages: [
        { role: 'system', content: '修复已有文明VI决策 JSON 的语法。仅修正括号、引号、逗号和转义，保持全部原始 action_code、parameters、strategy_ids、顺序、理由和承诺，不增加、删除或改写决策。输出一个完整 JSON 对象。若内容缺失无法修复，输出 {}。' },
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
    const toolTraceBlock =
      spatialToolRecords.length > 0
        ? `\n\n已完成的空间工具查询结果：\n${spatialToolRecords.map((r) => `- ${r.summary}`).join('\n')}`
        : ''
    const retryStreamed = await runCompletion({
      messages: [
        { role: 'system', content: systemPrompt + lookaheadPrompt },
        {
          role: 'user',
          content: runawayOrBloated
            ? `${userContent}${toolTraceBlock}\n\n注意：上一次生成出现正文复读或异常膨胀已被中止。请严禁重复输出，保持思考简洁，直接输出单个合法精简 JSON 对象（含 thought_process、turn_summary、steps）。`
            : `${escalate ? buildUserContent('deep') : userContent}${toolTraceBlock}\n\n注意：上一次生成未输出完整 JSON。请精简思考过程，不要反复纠结未提供的背景细节，直接输出合法的单个 JSON 对象（含 thought_process、turn_summary、steps）。`,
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
    // Preserve the failure and any spatial tool trace in the visible trace even when recovery succeeds.
    const toolHeader =
      spatialToolRecords.length > 0
        ? `【空间工具查询（${spatialToolRecords.length} 次）】\n${spatialToolRecords.map((r) => `- ${r.summary}`).join('\n')}\n\n`
        : ''
    retryAdvice.thought_process = `${toolHeader}【首次生成未完成，已重试】${advice.parse_error || 'JSON 无效'}\n\n${retryAdvice.thought_process}`
    advice = retryAdvice
  }

  if (advice.parse_failed) advice.strategy_selection = reportedTurnStrategies(params.strategies, undefined)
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
  // An existing operation is not a pending task, but the model may deliberately change it.
  const commandableMap = new Map([...actionableUnits, ...params.units.filter(u => canReorderUnit(u, inspect))]
    .map(u => [u.id, u]))
  const nativeAdjacentMoveAvailable = (unit: TurnPlanningInput['units'][number], x: number, y: number) => {
    const options = inspect.unit_move_options?.[String(unit.id)]
    const wrapWidth = inspect.map_info?.wrap_x ? inspect.map_info.width : params.rawMap?.wrap_x ? params.rawMap.width : undefined
    const adjacent = hexDistance(unit, { x, y }, wrapWidth) === 1
    return adjacent && options !== undefined ? options.some((p) => p.x === x && p.y === y) : undefined
  }
  const moveBlockedThisTurn = (unit: TurnPlanningInput['units'][number], x: number, y: number) => {
    const available = nativeAdjacentMoveAvailable(unit, x, y)
    if (available !== undefined) return !available
    return Boolean(params.blockedActions?.some((b) => b.action_code === 'move_unit' &&
      (b.unit_id === undefined || b.unit_id === unit.id) && (b.x === undefined || b.x === x) && (b.y === undefined || b.y === y)))
  }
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
    const u = commandableMap.get(uid)
    if (!u) continue
    if (code === 'move_unit') {
      const tx = Number(rp.x)
      const ty = Number(rp.y)
      if (!Number.isInteger(tx) || !Number.isInteger(ty) || (tx === u.x && ty === u.y)) continue
      const mi = inspect.map_info
      const nx = mi && mi.width > 0 ? normalizeX(tx, mi.width, Boolean(mi.wrap_x)) : tx
      if (getUnconditionalMoveBlockReason(params.rawMap, u, nx, ty) ||
          moveBlockedThisTurn(u, nx, ty)) continue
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
      if (!availGovs.includes(chosen) || seenKeys.has('government')) continue
      const validGov = chosen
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
      if (!cands.includes(chosen)) continue
      const validPolicy = chosen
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
      const cs = metCityStates.find((c) => c.player_id === targetId)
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
      if (!(inspect.available_research || []).includes(chosen) || seenKeys.has('research')) continue
      const validItem = chosen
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
      if (!(inspect.available_civics || []).includes(chosen) || seenKeys.has('civic')) continue
      const validItem = chosen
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
      if (!dlg.choices.includes(chosenChoice)) continue
      const validChoice = chosenChoice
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
      if (!metCiv || !inspect.diplomacy_details?.some(d => d.player_id === targetId && d.incoming_deal) ||
          typeof rawParams.accept !== 'boolean' || seenKeys.has(`deal_resp:${targetId}`)) {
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
      const partner = inspect.diplomacy_details?.find((d) => d.player_id === targetId)
      const offerDuration = rawParams.offer_duration === undefined ? undefined : Number(rawParams.offer_duration)
      const requestDuration = rawParams.request_duration === undefined ? undefined : Number(rawParams.request_duration)
      const requestedResource = partner?.tradeable_resources?.find(r => r.item === request)
      const offeredResource = partner?.our_tradeable_resources?.find(r => r.item === offer)
      if (
        !metCiv ||
        partner?.pending_deal || partner?.incoming_deal ||
        !offer ||
        !request ||
        !Number.isInteger(offerAmount) ||
        offerAmount < 1 ||
        !Number.isInteger(requestAmount) ||
        requestAmount < 1 ||
        (offerDuration !== undefined && (!Number.isInteger(offerDuration) || offerDuration < 0)) ||
        (requestDuration !== undefined && (!Number.isInteger(requestDuration) || requestDuration < 0)) ||
        (request.startsWith('RESOURCE_') && partner?.tradeable_resources !== undefined &&
          (!requestedResource || requestAmount > requestedResource.max_amount)) ||
        (offer.startsWith('RESOURCE_') && partner?.our_tradeable_resources !== undefined &&
          (!offeredResource || offerAmount > offeredResource.max_amount))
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
      if (offerDuration !== undefined) exParams.offer_duration = offerDuration
      if (requestDuration !== undefined) exParams.request_duration = requestDuration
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
        reason: String(obj.reason || '提交当前交易报价'),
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
      if (!rel.available_pantheons.includes(belief)) continue
      const validBelief = belief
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
      if (!existing && !locked) continue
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
        const tile = matchedPlacement.valid_tiles.find((t) => t.x === reqX && t.y === reqY)
        if (!tile) continue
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

      if (!avail.includes(chosen)) continue
      const validItem = chosen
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
    const unit = commandableMap.get(uid)
    if (!unit) continue
    if (seenKeys.has(`unit:${uid}`)) continue
    // Auto-explore is disabled for the agent; units must explore via explicit move_unit decisions.
    if (actionCode === 'explore') continue
    if (isCivilianUnit(unit)) {
      if (CIVILIAN_FORBIDDEN_COMBAT_ACTIONS.has(actionCode)) continue
      if (CIVILIAN_STAY_PUT_ALIASES.has(actionCode)) {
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
    const reqX = rawParams.x !== undefined ? Number(rawParams.x) : undefined
    const reqY = rawParams.y !== undefined ? Number(rawParams.y) : undefined
    if (actionCode === 'move_unit') {
      if (!Number.isInteger(reqX) || !Number.isInteger(reqY)) continue
      const mi = inspect.map_info
      const normX = mi && mi.width > 0 ? normalizeX(reqX!, mi.width, Boolean(mi.wrap_x)) : reqX!
      if (mi && mi.height > 0 && (reqY! < 0 || reqY! >= mi.height)) continue
      if (mi && mi.width > 0 && !mi.wrap_x && (normX < 0 || normX >= mi.width)) continue
      if (normX === unit.x && reqY === unit.y) continue
      if (getUnconditionalMoveBlockReason(params.rawMap, unit, normX, reqY!)) continue
      if (moveBlockedThisTurn(unit, normX, reqY!)) continue
      rawParams.x = normX
      rawParams.y = reqY
    }
    const effX = rawParams.x !== undefined ? Number(rawParams.x) : undefined
    const effY = rawParams.y !== undefined ? Number(rawParams.y) : undefined
    const isBlockedThisTurn = (code: string) =>
      code === 'move_unit' && effX !== undefined && effY !== undefined ? moveBlockedThisTurn(unit, effX, effY) : Boolean(
        params.blockedActions?.some(
          (b) =>
            b.action_code === code &&
            (b.unit_id === undefined || b.unit_id === uid) &&
            (b.item === undefined || b.item === String(rawParams.item || '')) &&
            (b.x === undefined || b.x === effX) &&
            (b.y === undefined || b.y === effY),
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
    const observedChop = actionCode === 'remove_feature' && builderTaskMap.get(uid)?.can_remove_feature === true ||
      actionCode === 'harvest_resource' && builderTaskMap.get(uid)?.can_harvest_resource === true
    if (
      (actionCode === 'rush_wonder' && !unitAvail?.includes(actionCode)) ||
      (unitAvail && GUARDED_UNIT_OPS.includes(actionCode) && !unitAvail.includes(actionCode) && !observedChop) ||
      isBlockedThisTurn(actionCode)
    ) {
      continue
    }
    if (isSettlerUnit(unit)) {
      if (actionCode === 'move_unit') {
        const tx = Number(rawParams.x)
        const ty = Number(rawParams.y)
        if (!Number.isInteger(tx) || !Number.isInteger(ty) || (tx === unit.x && ty === unit.y)) continue
      }
      if (actionCode === 'found_city' && uid === inspect.ready_unit &&
          !(inspect.ready_unit_actions || []).includes('found_city')) continue
    }

    if (isBuilderUnit(unit)) {
      const bt = builderTaskMap.get(uid)
      if (actionCode === 'build_improvement') {
        const buildable = (bt?.can_build_here || []).filter((x) => x !== 'REPAIR')
        if (buildable.length === 0) continue
        const chosenImp = String(rawParams.item || '')
        if (!buildable.includes(chosenImp)) continue
        const validImp = chosenImp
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
        const chopTarget = bt?.nearby_chops?.some((t) => t.x === tx && t.y === ty)
        seenKeys.add(`unit:${uid}`)
        addModelStep({
          unit_id: uid,
          unit_name: unit.name,
          unit_type: unit.type,
          coords: `(${unit.x}, ${unit.y})`,
          action_code: 'move_unit',
          action_label: String(
            obj.action_label || (isActiveWonderSite ? `前往 (${tx}, ${ty}) 加速奇观` : chopTarget
              ? `前往 (${tx}, ${ty})` : `前往 (${tx}, ${ty}) 改良地块`)
          ),
          parameters: { unit_id: uid, x: tx, y: ty },
          target: String(obj.target || `坐标 (${tx}, ${ty})`),
          urgency: 'high',
          reason: String(
            obj.reason || (isActiveWonderSite ? '前往已开工奇观施工格消耗劳力加速建造' : chopTarget
              ? '移动到模型选择的目标地块' : '前往己方未改良高收益地块准备修建改良设施')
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
    const preferredGov = availGovs[0]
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
        reason: '模型未提供合法政体选择，暂取首个可用合法政体',
      })
      seenKeys.add('government')
    }
  }

  if (needsPolicies) {
    for (const [slotKey, cands] of emptyPolicySlots) {
      const slotNum = Number(slotKey)
      if (!seenKeys.has(`policy:${slotNum}`) && cands.length > 0) {
        const preferredPolicy = cands[0]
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
          reason: '政策槽空置且模型未指定，暂取首个可用合法政策卡',
        })
        seenKeys.add(`policy:${slotNum}`)
      }
    }
  }

  if (needsEnvoys && !seenKeys.has('envoy')) {
    const bestCs = metCityStates[0]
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
        reason: '模型未指定使者去向，暂取首个可用合法城邦',
      })
      seenKeys.add('envoy')
    }
  }

  if (needsResearch && !seenKeys.has('research')) {
    const preferred = (inspect.available_research || [])[0]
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
        reason: '当前回合阻塞项为选择科技且模型未指定，暂取首个可用科技',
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
        reason: '当前回合需要选定市政研发目标，暂取首个可用市政',
      })
      seenKeys.add('civic')
    }
  }

  if (needsProduction) {
    for (const [cidStr, avail] of Object.entries(inspect.available_production || {})) {
      const cid = Number(cidStr)
      if (!isIdleProductionCity(cid)) continue
      if (!seenKeys.has(`prod:${cid}`) && avail.length > 0) {
        const chosen = avail[0]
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
          reason: '当前城市生产空闲且模型未指定，暂取首个可用生产项',
        })
        seenKeys.add(`prod:${cid}`)
      }
    }
  }

  for (const u of actionableUnits) {
    if (u.id !== inspect.ready_unit && canReorderUnit(u, inspect)) continue
    if (!seenKeys.has(`unit:${u.id}`) && (u.mp > 0 || u.id === inspect.ready_unit)) {
      fallbackUnitIds.add(u.id)
      const isSettler = isSettlerUnit(u)
      const isBuilder = isBuilderUnit(u)
      const unitBlocked = (code: string) =>
        Boolean(params.blockedActions?.some((b) => b.action_code === code && (b.unit_id === undefined || b.unit_id === u.id)))
      const rawAvail = (
        inspect.unit_actions?.[String(u.id)] ??
        (u.id === inspect.ready_unit ? inspect.ready_unit_actions || [] : [])
      ).filter((a) => a !== 'explore')
      const readyActions = rawAvail.filter((a) => !unitBlocked(a))
      const mustHoldDefense =
        !isSettler && !isBuilder &&
        Boolean(params.learning?.memory.recentlyThreatened) &&
        (isSoleDefender(safetyWorld, u.id) || readyActions.includes('fortify_unit'))
      const civilianHoldFallback = ['skip_unit', 'sleep_unit'].find(
        (c) => (rawAvail.length === 0 || readyActions.includes(c)) && !unitBlocked(c),
      ) || 'skip_unit'
      const defensiveHoldFallback = ['fortify_unit', 'alert_unit', 'heal_unit', 'skip_unit', 'sleep_unit'].find(
        (c) => (rawAvail.length === 0 || readyActions.includes(c)) && !unitBlocked(c),
      )
      const skipOrHoldFallback =
        (rawAvail.length === 0 || readyActions.includes('skip_unit')) && !unitBlocked('skip_unit')
          ? 'skip_unit'
          : defensiveHoldFallback || 'skip_unit'
      const defaultAction =
        isSettler || isBuilder
          ? civilianHoldFallback
          : mustHoldDefense && defensiveHoldFallback
            ? defensiveHoldFallback
            : skipOrHoldFallback
      normalized.push({
        unit_id: u.id,
        unit_name: u.name,
        unit_type: u.type,
        coords: `(${u.x}, ${u.y})`,
        action_code: defaultAction,
        action_label: ACTION_LABEL_ZH[defaultAction] || defaultAction,
        parameters: { unit_id: u.id },
        target: `坐标 (${u.x}, ${u.y})`,
        urgency: 'low',
        reason: mustHoldDefense
          ? '近期存在近城威胁，守军暂留原位维持防线'
          : '模型未为该单位指定动作，保持原地待命，不代为移动或消耗劳力',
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
      const u = commandableMap.get(flag.unit)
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
  } else {
    const incoming = inspect.diplomacy_details?.find(d => d.incoming_deal && d.player_id === dialogue?.other) ??
      inspect.diplomacy_details?.find(d => d.incoming_deal)
    if (incoming && (!inspect.active || dialogue?.type === 'MAKE_DEAL')) {
      const response = normalized.find(s => s.action_code === 'respond_to_deal' && s.parameters.target_player === incoming.player_id)
      if (!response) {
        return { thought_process: rawReasoning || '当前外交报价需要明确回复', turn_summary: '等待交易报价回复',
          unit_final_actions: [], elapsed_ms, parse_failed: true, parse_error: '请选择接受或拒绝当前真实交易报价' }
      }
      normalized.splice(0, normalized.length, response)
    }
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
      s.action_code === 'respond_to_deal' ||
      s.action_code === 'open_diplomacy' ||
      s.action_code === 'propose_exchange' ||
      s.action_code === 'choose_pantheon' ||
      s.action_code === 'appoint_governor'
    ) {
      return true
    }
    if (s.action_code === 'move_unit' && isSettlerUnit({ type: s.unit_type, raw_type: commandableMap.get(s.unit_id)?.raw_type })) return true
    if (s.action_code === 'move_unit' && isBuilderUnit({ type: s.unit_type, raw_type: commandableMap.get(s.unit_id)?.raw_type })) {
      const bt = builderTaskMap.get(s.unit_id)
      const tx = Number(s.parameters.x)
      const ty = Number(s.parameters.y)
      const matched = bt?.nearby_targets.find((t) => t.x === tx && t.y === ty)
      const unitObj = commandableMap.get(s.unit_id)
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
  const handlingDeal = nonEndSteps.some(s => s.action_code === 'respond_to_deal')
  const dedications = handlingDeal ? undefined : inspect.dedications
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
    handlingDeal || modelRequestedDefer || (deferredSameTurnActions.length > 0 && phaseIndex < maxPhases)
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
    strategy_selection: reportedTurnStrategies(params.strategies, parsed.strategy_ids),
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
  rawMap?: LiveMapSnapshot | null
  inspect?: LiveInspectResult | null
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
  const qaUnits = Array.isArray(params.units)
    ? (params.units as Array<Record<string, unknown>>)
        .filter((u) => Number.isInteger(Number(u.id)) && Number.isInteger(Number(u.x)) && Number.isInteger(Number(u.y)))
        .map((u) => ({
          id: Number(u.id),
          x: Number(u.x),
          y: Number(u.y),
          mp: Number(u.mp ?? 2),
          type: String(u.type || ''),
          raw_type: typeof u.raw_type === 'string' ? u.raw_type : undefined,
          category: typeof u.category === 'string' ? u.category : undefined,
        }))
    : []
  const qaEnableTools = Boolean(params.rawMap?.tiles?.length)
  const qaSystemPrompt = qaEnableTools ? `${systemPrompt}\n${SPATIAL_TOOL_PROMPT_NOTE}` : systemPrompt
  const qaMessages: LlmChatMessage[] = [
    { role: 'system', content: qaSystemPrompt },
    { role: 'user', content: `当前回合局势上下文：\n${contextBlock}` },
    ...historyMsgs,
    { role: 'user', content: params.question },
  ]
  const qaToolRun = await runCompletionWithSpatialTools({
    runCompletion,
    messages: qaMessages,
    completionArgs: {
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
    },
    spatialContext: qaEnableTools && params.rawMap
      ? { rawMap: params.rawMap, inspect: params.inspect, units: qaUnits }
      : null,
  })
  let streamed = qaToolRun.response
  let totalElapsedMs = qaToolRun.totalElapsedMs
  let contextUsage = qaToolRun.contextUsage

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
  const rawReasoning = (streamed.reasoning || thinkMatch?.[1] || '').trim()
  const reasoning = qaToolRun.records.length > 0
    ? `【空间工具查询（${qaToolRun.records.length} 次）】\n${qaToolRun.records.map((r) => `- ${r.summary}`).join('\n')}${rawReasoning ? `\n\n${rawReasoning}` : ''}`
    : rawReasoning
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
