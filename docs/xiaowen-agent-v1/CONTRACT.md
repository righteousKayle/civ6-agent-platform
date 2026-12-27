# V1 并行接口约定

固定版本 `xw.agent.v1.0`。这是第一轮离线联调的最小契约，补充 [V1 方案](README.md)，不改变训练路线。接口变更由集成线同步发版。首轮先使用 [单步样本](examples/turn.json) 和 [形状样本](examples/batch.py)。二者皆为人造数据，不能参与真实训练、效果报告、胜率或晋级。

## 1. 边界

代码使用 Python 3.10 以上，协议对象均为可 JSON 序列化的字典，跨进程以 UTF-8 JSONL 每行一个完整对象交换。包采用 Python 命名空间包，各线只在自己的子目录创建 `__init__.py`。公共入口由各自子包 `api.py` 导出。公共样本不需要安装任何包。第一轮只读文件，不共享数据库、网络地址或后台服务。

| 文件或对象 | 生产者 → 消费者 | 必须明确的语义 |
|---|---|---|
| `input.state` | P0 交接、I 适配 → A | 一次可信观测，`obs_id` 只用于关联。实体 `id` 在局内稳定，`as_of` 不能晚于当前回合。字段 `null` 代表未知，0 是观测值。不可见敌情只能以带时间的历史记忆保留 |
| `input.actions` | P0 交接、I 适配 → A | 与 state 同观测的候选，每项含唯一稳定键、发起者、命令、具体参数、合法性与原因。键标识完整语义，禁止用分数、数组位置或仅用命令名。`complete=false` 表示未枚举完整，不能默认为全部合法动作 |
| `input.memory` | A → A、B | 只含当前决策之前的已知历史、计划和承诺。`through_step < meta.step`。开新局清空，读档恢复同一步，不能接上另一分支的未来 |
| `decision` | B 或教学阶段的 C → I | 对应同一 obs_id，输出唯一合法键及结构化计划。来源 student、teacher、human、branch、rule 必须区分。学生随机样本记录真实联合对数概率和价值，示范缺概率写 null，不从模型回填 |
| `result` | P0 执行、I 适配 → A、C、E | 对应同一 obs_id、动作键和唯一请求。状态为 confirmed、queued、rejected、unknown 或 interrupted。终局独立存 `terminal={outcome, victory_type, evidence_id}`，outcome 为 won 或 lost。游戏结束不自动证明最后一步生效 |
| `meta` | I → C、D、E | 分区标识、地图族、局号、顺序、版本和合成标志。split 为 train、dev、compare 或 exam。mode 为 demo、rollout、branch、shadow、compare 或 exam。不得输入玩家网络 |

**严禁泄漏。** 预测时 A、B 只拿到 `input` 或其编码，C 在示范时只将当时所见和候选交给教师。不得把地图种子、存档名、未来结果、教师答案、旧评分、局号喂给网络。历史记录先按地图祖先整体分区，再切步。若一个地图族误跨分区，整批拒收。正式评测全量轨迹只有裁判可读。

**过渡过程。** 读取 `input` → 模型给 `decision` → 预检版本和合法性 → 至多一次写入 → 对照游戏回执形成 `result`。预检失效时刷新重决策。已提交但未确认时保留请求号并只读追踪。队列中、结果不明与已拒绝含义不同。若没有可选项，返回 `{"status":"refresh","reason":"no_legal_action"}` 由 I 处理，不能自动选结束回合。若动作枚举不完整，返回 `incomplete_actions`，要求补齐或标记受限并停止该步训练。零候选不进入 softmax。

## 2. 固定的 Python 接口

各线的入口与测试只属于自己。以下为**待实现**的 API。首轮使用本目录样本或各自独立的替身，不得在别人的目录创建临时实现。

### A · `agent_v1.world.api`

- `encode(input: dict) -> dict`。返回 Encoded 或上述 refresh。Encoded 必有 `obs_id, entity_ids, action_keys, states, actions, legal, actor_index, verb_index`，结构见 [examples/batch.py](examples/batch.py) 中的 `encoded()`。states 的形状为 S×96，首行是全局摘要，其他行为带类别、可见时间、未知位的实体或记忆。actions 为 K×64。legal 为 K 个布尔值，actor_index 指向 states 的行，0 可表示全局发起者。verb_index 是冻结词表的非负编号。0 号命令留给未知，1 为 set_production，2 为 end_turn，其余编号由 A 维护。所有 K 轴严格对齐，不能根据动作优劣截断。若输入 complete=false，返回 `{"status":"refresh","reason":"incomplete_actions"}`。
- `advance(memory: dict, event: dict) -> dict`。event 是已发生的完整单步记录。纯函数，按请求去重，确认后才记入生效历史。记忆单独保留未完成请求。提供 `features.md` 说明各列、缩放、未知位、动作词表和版本。

### B · `agent_v1.player.api`

- `build_model(seed: int)`、`collate(rows: list[dict]) -> dict`。合批输入为 Encoded 列表。返回张量 states[B,S,96]、state_mask[B,S]、actions[B,K,64]、legal[B,K]、actor_index[B,K]、verb_index[B,K]。布尔 true 表示有效，填充行必为 false。action_keys、obs_id 留在 CPU 外层，不能参与数值计算。目标实体由行号反查。A 同步返回 `entity_ids`，长度为 S，全局行用 null。此映射和参数原文仅供外层解析，模型只看数值特征。
- `model(batch) -> dict` 返回可求导的 `logits[B,K]` 和 `value_logits[B]`。对象、命令、参数按层次选择，每层在合法子项内归一化。对同一对象的同一命令只计一次。将各层条件对数概率相加，按 action_keys 展平到完整叶子，得到 logits。经合法掩码和 log_softmax 后得到每个联合动作概率，不能对条件概率重复乘算。计划表示首轮确定性输出，若后续随机采样计划，必须额外保存计划条件和联合概率并升协议版本。
- `decide(model, encoded: dict, *, sample: bool, seed: int) -> dict`。返回 decision 或 refresh，确定性评测同分按稳定键取值。训练采样 logp 为真实行为概率的自然对数。贪心输出 logp 为 null，不作 PPO 数据。value 为 sigmoid 后概率。保存和加载权重时写配置与协议版本。

### C · `agent_v1.data.api`

- `validate_event(event: dict) -> list[str]`，空列表表示格式有效。`partition(events: list[dict]) -> dict` 按 train/dev/compare/exam 输出并拒绝地图族交叉。主分区由清单预先给定，不按输赢改分区。
- `examples(events: list[dict], *, objective: str, model: str) -> list[dict]`。objective 为 bc、value、pair 或 ppo。每条样本保留 `input, chosen_key, source, map_family, episode_id, step, model, weight, synthetic`。可选标签 `outcome, other_key, logp, value, next_value, delta_turns, done`。缺测写 null，0 不等于缺测。禁止静默吞掉异常，另出逐原因统计。仅 train 区合格记录可更新参数。branch 事件在 meta 增加 `pair_id, save_id, arm, continuation_model`，arm 取 A 或 B。两臂同一 save_id，分别有独立 episode_id。合成样本仅在隔离测试中使用。`examples` 的生产入口拒绝合成样本。同签名的 `agent_v1.data.testing.examples` 仅供离线测试，强制输入和输出都带 synthetic=true。不得改掉合成标记让样本通过生产入口。

### D · `agent_v1.trainer.api`

- `losses(outputs: dict, targets: dict, *, objective: str) -> dict`。输出至少含可微标量 `loss` 和可序列化 `metrics`。outputs 同 B，targets 至少含 legal、chosen_index。I 以 A 的 action_keys 查找 C 的 chosen_key，找不到或重复立即报错。D 对 mask 再校验一次。索引从 0 开始，targets 的 `chosen_index, other_index` 均为批量整型，pair 的 chosen 为胜方。`outcome, weight, logp, advantage` 均为批量浮点，logp 是采样旧值。可选 `plan, aux` 由 B 和 D 各自在模块内适配，I 集成时按实测列补齐，未标项屏蔽。BC 仅对已选动作算交叉熵，value 使用 outcome 0/1，pair 使用同一局面两项相对得分，PPO 使用实际 logp 和优势。不得以缺失标签冒充负例。
- `advantages(rows: list[dict]) -> list[float]`。输入为 C 的 ppo 样本，value 为当前值，next_value 为下一步值，delta_turns 为到下一步的回合差，done 仅真实终局可为 true。单一局按 step 升序，跨局、乱序、未完轨迹拒绝。同回合 λ=1，跨回合为 `0.97 ** delta_turns`，γ=1，终局后价值 0，胜奖励 1 负奖励 0。训练器只写候选与清单。

### E · `agent_v1.judge.api`

- `compare(pairs: list[dict], manifest: dict) -> dict`，每对含 `map_family, parent, candidate`。`exam(games: list[dict], manifest: dict) -> dict`。manifest 含 `schema, mode, maps, environment, parent, candidate, attempt, difficulty, synthetic`，maps 为有序唯一地图族列表，exam 的 parent 为 null。预登记 `start_ids` 为地图族到 T1 存档摘要的映射，`max_recoveries` 为每局恢复上限，attempt 从 1 开始。正式运行补充游戏设置摘要、时间预算和评估截止时间。禁止从结果反推登记清单。
- 每局摘要含 `map_family, start_id, model, environment, difficulty, outcome, terminal_id, intervention, teacher_calls, rule_actions, recoveries, synthetic`。start_id 必须匹配登记值，intervention 是布尔值，teacher_calls、rule_actions、recoveries 为非负整数。outcome 可为 won、lost 或 incomplete。完成局要求唯一终局证据。验收返回 `valid, passed, reasons, metrics`。必须区分试验无效与有效但未过线。模拟仅出测试结果，不允许更新生产稳定版本。正式晋级需要独立发布步骤。

### I · `agent_v1.coordinator`

按分区串联。C 的每条训练示例只把 input 交 A，B 对 A 输出合批，I 对齐键并构造 targets，D 训练并把候选交 E。影子路径只调用 A 与 B，结果写临时文件，禁止游戏写入。I 独占公共协议、跨线测试和集成配置。P0 由现有实机会话独占，未交接时只读脱敏样本。

## 3. 变更规则

V1.0 起点的状态宽 96、动作宽 64，序列长度与候选数量可变。必须新增字段才可满足需求时，在线内做向后兼容的适配并把最小失败用例交 I。跨线语义变化由 I 发布新版本及迁移样例，父版继续可重放。变更协议不等于更改模型训练路线。
