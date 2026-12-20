# 小文的自进化与复盘 · v0.0.2

本版设计及问题来源见[系统审计](xiaowen-learning-audit.md)。系统通过**保护式实机观测 → 确定性算子与规划 → 执行核验 → 分窗口多维评价 → 复盘 / GEPA 多候选演化 → 独立开局离线门禁 → 冻结同档实机对照**形成完整闭环，把「生成候选经验」与「证明经验有效」严格分离。

## 整体闭环架构

```mermaid
flowchart LR
    A["实机观测 (Lua → Python → MCP)"] --> B["世界模型 & 确定性算子"]
    B --> C["规划决策 (turnAdvisor)"]
    C --> D["提交与核验 (action_executions)"]
    D --> E["分窗口评价 (T+1 / T+5 / T+15)"]
    E --> F["自动复盘 / 阶段宏观审计 / 玩家偏好"]
    F --> G["独立版本候选经验 (learned_lessons)"]
    G --> H["GEPA 多候选演化 (稳健/激进/动态)"]
    G --> I["独立开局双盲离线门禁"]
    H --> I
    I -->|pass| J["灰度试用 (trial)"]
    J --> K["冻结同档 A/B 受控实机对照"]
    K -->|3 独立开局改善 & 0 退步| L["正式全局生效 (active)"]
    K -->|退步 / 失败| M["记录反例 & 淘汰/回滚"]
    K -->|帕累托前沿| H
```

## 1. 评价体系（四套独立口径）

打开[复盘与学习](http://127.0.0.1:8768/#learning)可以查看全局经验、同档实验和单局复盘。

- **决策综合分**（`evaluator.ts`，`EVALUATOR_VERSION = '2.0'`）：包含执行（10%）、战术安全（20%）、经济效率（15%）、城市经营（15%）、机会成本（20%）和战略节奏（20%）。缺测维度不参与加权；严重事故封顶 69 分并受最弱维度 `+25` 限制。每份计划保留诊断，`turn_evaluation_rollups` 按完整回合聚合同一会话内多个规划阶段并去重扣分，同时同步合并各阶段 `opportunity` 最小值。
- **国力综合分**（`nationalPower.ts`）：按首轮胜利方向固定权重，覆盖城市人口、城市健康、科技、文化、产能、军事（优先 `military_strength`）、经济、外交（城邦影响力）、宗教、时代十项，采用最小尺度归一化防止小基数失真。同回合相对首轮持平为 50；显示有效权重覆盖率，低于 60% 时显示缺测。宏观审计 `findPeerBestAtTurn` 复用同一口径。
- **胜利进度**（`cityHealth.ts` → `victorySummary`）：展示引擎胜利条件进度及可获取的太空远征、游客、首都、宗教覆盖、外交胜利点和分数；已禁用的胜利条件返回缺测，有可信分子分母时使用百分比，否则显示游戏返回值。对手数据仅限已接触文明，未接触文明仍可能构成威胁。
- **经验有效性**（`lifecycle.ts`、`experimentProtocol.ts`）：记录 T+1、T+5、T+15 的引用动作确认和类别相关结果；无独立对照时只记录事实观察（`observed` / `unverified`），不再制造“低于基线仍判改善”的偏差。真实收益由冻结的同档实机对照验证。

**存储兼容**：`evaluation_history` 保留原始 `legacy` 分数与 `2.0` 各观察窗口记录；`turn_evaluation_rollups` 保存整回合评估；`lesson_outcomes` 保存分窗口事实证据；`turn_evaluations` 继续服务计划级复盘。启动时自动幂等迁移表结构，空闲巡检逐局重算旧记录。

## 2. 城市、战略观测与确定性算子

### 保护式实机采集（`inspect.lua` → `service.py` → `mcpClient.ts` → `world.ts`）

- **城市遥测**：住房、宜居供需、净粮、储粮、增长阈值、增长/饥荒回合、幸福度、忠诚度及每回合变化、城产文化/信仰、电力（`GetRequiredPower` 及 `GetFreePower` / `GetGeneratedPower` / `GetTransmittedPower` / `GetTemporaryPower` / `IsFullyPowered`）、占领（`city:IsOccupied()`）、围城（市中心区域 `district:IsUnderSiege()`）、叛变倒计时（`ci:GetTurnsToConversion()`，仅在忠诚下降且大于 0 时返回）。
- **生产与研发成本**：`queueItemStats` 按单位/建筑/区域/项目分别调用 `GetUnitCost`/`GetUnitProgress`、`GetBuildingCost`/`GetBuildingProgress`、`GetDistrictCost`/`GetDistrictProgress`、`GetProjectCost`/`GetProjectProgress`（并保留通用兜底），输出当前队列与 `production_options` 的真实成本与已投进度。科技/市政选项保留进度、成本及尤里卡/鼓舞触发状态。
- **战略上下文**：已完成科文数量、军力强度、各文明六项胜利进度、终局胜负结果（`terminal`），以及 `strategic_context`（`current_era`、`climate_level`、`war_weariness`）。所有新增探针均采用保护式读取，读不到的字段保留 `null` 不伪造、不追扣分。

### 确定性计算算子（`cityHealth.ts` → `turnAdvisor.ts`）

- **宜居度档位与全帝国跨档收益**（`amenityTier` / `estimateEmpireAmenityDelta`）：按风云变幻 2020 补丁档位（≥5 欣喜若狂 +20%、3~4 快乐 +10%、0~2 满足 0%、−1~−2 不满 −10%、−3~−4 不快乐 −20% 等），在 `decision_hints` 提供 `empire_amenity_delta_if_plus1` 与 `empire_amenity_delta_if_minus1`，列出跨越档位的城市及预估科/文/锤/金/信产出变化。
- **住房方案模拟器**（`compareHousingOptions`）：在必须遥测齐全时，逐回合模拟“维持现状” vs “建造/金币购买粮仓、下水道、水渠”到达下一专业区域人口门槛（1/4/7/10…）的回合数、节省回合及 5/15/30 回合累计粮食增量，写入 `city_health[].housing_plan_comparison`。
- **评分保守判定**：`core_district_delayed` 仅在住房、净粮、宜居均已观测且健康时才诊断；城市经营维度仅在有可行补救手段（如可建/可买住房设施，或有娱乐设施/多余奢侈品处理 ≤−2 严重宜居不足）且未处于危机时计入扣分。建造者消失会跨同回合多阶段核对已确认的加速奇观/改良/移除地貌消耗，区分正常耗尽、确认损失与待核验（`builder_missing_unknown`）。

## 3. 经验生命周期、GEPA 演化与版本管理

1. **来源与隔离**：自动复盘（低分/严重事故/阶段里程碑）与阶段宏观审计（`CP15/CP30/...`）产出的经验一律先进入 `candidate` 状态，不再直通 `trial`。玩家纠偏（`origin = 'user_feedback'`）可在前端通过「仅看玩家偏好」与系统经验分离查看。
2. **结构化字段与独立版本**：`learned_lessons` 记录 `parent_id`、`expected_outcome`、`failure_condition`、`counter_examples_json`。核心内容、标题、适用条件或反例变化时自动生成新版本，旧版及其历史证据完整保留。
3. **版本演化链与一键回滚**：通过 `GET /api/learning/lessons/lineage?id=...` 查看父版本、同代变体与子版本，通过 `POST /api/learning/lessons/rollback` 事务性停用当前版本并恢复同演化链目标版本（内置护栏不可回滚）。
4. **GEPA 多候选演化**：通过 `POST /api/learning/lessons/evolve`（或前端经验卡片「GEPA 演化候选」），基于父经验、已记录反例及当前受控实验的帕累托前沿同类策略，并行生成 **3 条取向不同的候选变体**（稳健 / 激进 / 动态条件权衡），全部以 `candidate` 入库等待验证。
5. **独立开局双盲离线门禁**（`autoGate.ts`）：要求存在独立开局的适用痛点与锚点样本；使用正反顺序双盲评（交换 A/B 顺序，不一致记 `inconclusive`）。失败自动记入 `counter_examples_json`。水位线按**独立可回放开局集合哈希**（`openings:<数量>:<md5>`）去重，避免同开局推进回合反复触发无效 `inconclusive` 重试。
6. **分窗口证据与晋升淘汰**：真实执行按 `plan_id + step_id + lesson_id` 核对 `action_executions.status = 'confirmed'`。只有冻结的同档实机对照能自动晋升/淘汰：≥3 个独立留出存档改善且 0 退步自动 `active`；≥2 个独立存档退步自动 `retired` 并记录反例；人工锁定始终优先。

## 4. 受控同档 A/B 实验

在游戏中载入带唯一 `save_identity` 的 T1/T2 开局，接入小文并选择自动模式。在**开始规划前**，到「复盘与学习 → 多轮实验对照 → 受控实机实验」注册：

- 待冻结对局与候选经验
- 组别：`control`（控制组）或 `candidate`（候选组）
- 固定暂停检查点（默认 T50，≥T16）
- 跨开局验证时可选填写已有冻结模板对局 ID

注册后双方冻结共享模型与自适应思考策略指纹、知识库指纹、策略库、基线经验、评分版本与胜利目标；实验期间跳过该局的自动复盘与宏观经验写入，仍正常记录评分与执行证据。配置漂移、玩家指令或覆盖会使该局暂停或标记无效。历史已完成对照仅基于 `< checkpoint` 回合与冻结协议哈希校验，切换 `.env` 模型不会误判旧实验失效。

两组均到达检查点后，系统按注册顺序配对展示主指标差异、事故差异、已确认引用回合及各维度增量，并在同开局同检查点下标注**帕累托前沿**（`paretoSummary`）。

## 5. 主动监测与十回合承诺（CivBench 指标）

规划器输出 `monitored_domains`（自报检查且当回合有数据的领域：`cities`、`victory`、`military`、`economy`、`technology`、`diplomacy`）与最多 4 条十回合内可核验的 `commitments`。`monitoring.ts` 在单局复盘页展示各领域自报检查率（PMR），并仅按后续已确认的游戏动作将承诺标记为已兑现、逾期或待验证（RAG@10）。

## 6. 主要接口与离线脚本

| 接口 / 脚本 | 用途 |
| --- | --- |
| `GET /api/learning/global` | 全局经验库、分窗口证据、门禁与复盘日志 |
| `GET /api/learning/experiments` | 同组多轮对比、受控实验配对、帕累托前沿与胜率预测就绪度 |
| `GET /api/learning/:matchId` | 单局计划与整回合评估、PMR/RAG@10 监测报告、经验应用汇总 |
| `POST /api/learning/:matchId/experiment-protocol` | 注册冻结受控实验 |
| `GET /api/learning/lessons/lineage?id=...` | 查询经验父/子/同代演化链 |
| `POST /api/learning/lessons/rollback` | 事务性回滚到同演化链目标版本 |
| `POST /api/learning/lessons/evolve` | 基于父经验与帕累托前沿触发 GEPA 多候选演化 |

离线胜率评估（需 ≥30 个独立开局且胜负各 ≥10 局的已核验终局，按独立开局留出验证，比较 Brier 分数）：

```sh
cd xiaowen/server
node --import tsx src/scripts/evaluateWinPrediction.ts 50
```

历史只读审计脚本：

```sh
cd xiaowen/server
node --import tsx src/scripts/auditLearning.ts
```

## 方法参考

- [Reflexion](https://arxiv.org/abs/2303.11366) — 语言反思与经验记忆
- [GEPA](https://arxiv.org/abs/2507.19457) — 候选策略多变体演化与帕累托选择
- [CivBench](https://arxiv.org/abs/2609.02459) — 主动监测率（PMR）与十回合计划兑现率（RAG@10）
- [MT-Bench 裁判研究](https://arxiv.org/abs/2306.05685) — 正反顺序双盲评消除顺序偏差
- [Civilization VI Lua Modding Knowledge Base](https://sukritact.github.io/Civilization-VI-Modding-Knowledge-Base/City.GetGrowth) — 城市增长接口参考
