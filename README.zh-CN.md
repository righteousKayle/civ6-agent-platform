![CIV6-AI · Mod / MCP / Agent · 跨局自迭代：对局、复盘、调整](./assets/readme/cover.webp)

# civ6-agent-platform · 《文明 VI》AI 智能体平台

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

**在《文明 VI》（文明 6 / Civ 6）单人实机对局中使用 AI 智能体。** 游戏模组和 MCP 服务连接本地模型或云端 API。你可以让内置 Agent「小文」规划回合，在 Web 控制台介入并调整行动，查看游戏实机回读，再把经过验证的经验用于后续对局。

**9 个 MCP 工具 · 55 种原生动作 · 1,488 个代码映射 · 跨局学习**

仓库自带[游戏代码词典](./xiaowen/server/src/domain/civ6Catalog.generated.json)和[策略示例](./fixtures/strategies)。你可以[从自己的游戏文件导入百科](#导入百科与积累经验)。接入对局后，平台会记录每回合的决策与结果，通过复盘和验证逐步建立你的跨局经验库。

[English](./README.md) · [平台架构](#平台架构) · [策略与经验](#策略与经验) · [实机回合](#实机回合) · [数据覆盖](#数据覆盖) · [路线图](#路线图) · [硬件与模型](#硬件与模型) · [快速开始](#快速开始) · [交流群](#交流群)

[小文自主对局与本地训练](./docs/xiaowen-autonomy.md)

## 平台架构

![游戏端与 Agent 通过 MCP 交换局势和动作，回合结果经评分、复盘、验证进入跨局经验库，再供 Agent 检索](./assets/readme/platform.svg)

| 层 | 数据如何流动 |
| --- | --- |
| [游戏端 · Mod](./mod/Civ6AdvisorProbe) | Civ6AdvisorProbe v5 在 Windows 端写出回合事件和快照，保存对局标识。FireTuner 提供即时查询和游戏操作。 |
| [游戏桥 · MCP](./civ6_advisor/mcp) | [采集器](./civ6_advisor/collector) 经 SSH 增量读取 `Lua.log`，[状态层](./civ6_advisor/state) 在 SQLite 缓存事件，检查序号缺口。外部客户端可通过 Streamable HTTP 独立访问。 |
| [决策与执行 · 小文](./xiaowen/server/src/agentGraph.ts) | LangGraph 从观测进入规划，结合自适应思考预算与按需只读[空间查询工具](./xiaowen/server/src/domain/spatialTools.ts)生成方案，按模式等待确认或自动执行。[执行器](./xiaowen/server/src/execution/executor.ts)用会话、回合和请求 ID 约束写入，预检后提交并读回结果，不静默改写决策。 |
| [控制台](./xiaowen/web/src)与[评测](./xiaowen/server/src/learning) | React 通过 REST 和 SSE 展示地图、实时进度与执行记录。PostgreSQL 保存策略、经验、回合评分和多轮对照数据。 |

[自己写 Agent，只接 MCP](#单独接入-mcp) · [运行完整平台](#完整控制台) · [查看部署拓扑与端口](./docs/architecture.md)

## 策略与经验

**策略定义在什么条件下采用一种打法，经验记录它在什么情况下值得复用。** 当前迭代发生在策略检索、经验库和决策上下文中，模型权重保持不变。

### 每回合如何选策略

例如「尽早规划学院」可以把已解锁写作、有合法候选格设为触发条件，把城市面临紧急威胁设为暂停条件。对局中全部已启用的策略都会连同触发条件和步骤直接交给回合规划模型，平台记录模型实际引用的策略 ID。策略支持按类别启停、导入和导出。[查看策略示例](./fixtures/strategies) · [记录逻辑](./xiaowen/server/src/agent/strategySelection.ts)

[![策略库，展示铺城、学院和其他策略的触发条件与优先级](./assets/readme/gallery/strategies.webp)](./assets/readme/strategies.png)

### 一条经验如何进入下一局

![自动复盘与阶段审计候选需经双盲离线门禁，玩家纠偏可直接试用，冻结同档 A/B 对照决定晋升或淘汰](./assets/readme/learning.svg)

#### 经验如何验证和生效

1. **匹配与引用。** 对局内所有启用的策略都会直接提供给回合规划模型，经验默认每回合最多提供 20 条（`XIAOWEN_TURN_LESSON_LIMIT`）。系统分别记录提供和引用的经验；只有模型引用了本轮提供的 ID，且相关动作通过规划校验，才计入经验应用。
2. **评分与归纳。** 按执行健康、战术安全、经济效率、城市经营、机会成本和战略节奏六个维度评分，并在 T+1、T+5、T+15 回看后效。低分或事故触发自动复盘，标准速度下每 15 回合执行阶段宏观审计。玩家纠偏会去掉具体坐标和单位 ID，提炼成可复用条件。
3. **离线门禁。** 自动复盘、阶段宏观审计与 GEPA 多变体演化产出的候选经验均隔离进入 `candidate`，需在独立开局的历史局面上重做计划，并经正反顺序双盲评（交换 A/B 顺序消除位置偏差）。至少改善一个问题样本，且无解析失败、新增高风险或基准样本退步，才进入试用；证据不足保留待检。玩家纠偏产生的经验可直接进入试用。
4. **实机验证与同档对照。** 普通实机对局只记录已确认引用动作的分窗口事实证据（`T+1/T+5/T+15`），不凭无对照回合自动晋升。正式晋升与淘汰由冻结同档 A/B 受控实机对照决定：≥3 个独立留出开局改善且 0 退步自动转为正式生效；≥2 个独立开局退步自动淘汰并记录反例。人工可锁定、停用、沿版本链回滚或触发 GEPA 演化。[盲评代码](./xiaowen/server/src/learning/autoGate.ts) · [受控对照](./xiaowen/server/src/learning/experimentProtocol.ts) · [详细机制](./docs/xiaowen-learning.md)

[![全局经验库界面，展示 25/180 正式生效统计、T+1/T+5/T+15 分窗口执行证据、版本历史与 GEPA 演化入口](./assets/readme/gallery/lessons.webp)](./assets/readme/lessons.png)

在「复盘与学习 → 全局经验库」里，可以查看每条经验的触发条件、`T+1 / T+5 / T+15` 分窗口已执行次数、独立对照胜退统计，并随时查看版本历史或触发 GEPA 多候选演化。截图中的数量来自测试对局。

## 实机回合

### 第 51 回合实况：游戏画面、小文 Web 控制台、战略地图与双段核验

以下四张图全部取自同一局由小文自动游玩的秦始皇对局的**同一回合（T51）**。此时中国已围绕自然奇观**罗赖马山**铺出**西安、胶东、陇西**三城，并放下三座学院区。

[![第 51 回合《文明 VI》实机画面，展示西安、胶东、陇西三城与罗赖马山周边局势](./assets/readme/gallery/ingame.webp)](./assets/readme/ingame.png)

对应的**小文 Web 控制台**同一回合界面集成了实时运行状态栏（自动模式）、2D 战略地图、持久化**长期战略档案**（`v4`，已自动核验 `T45 前建成 3 城 3/3` 与 `T75 前建成 2 学院 3/2` 里程碑）以及 **10 回合短期承诺**追踪。

[![第 51 回合小文 Web 控制台完整界面，同屏展示侧边栏、运行状态、战略地图、长期战略与短期承诺](./assets/readme/gallery/console.webp)](./assets/readme/console.png)

全屏展开 2D 战略地图后与游戏实机一一对应：已探明 **223 格**（视野内 **103 格**），完整标出三座城市、三座学院（`学`）、罗赖马山四格奇观以及位于 `(38,15)` 的建造者与前往 `(39,15)` 牛资源格的移动指令。

[![第 51 回合战略地图，展示西安、胶东、陇西三城、三座学院、罗赖马山与 (38,15) 建造者指令](./assets/readme/gallery/board.webp)](./assets/readme/board.png)

这一回合小文分 **2 段共执行 5 个步骤，5 步全部已确认生效**：第 1 段调度建造者前往牛资源格 `(39,15)` 并花费 25 金币向德国派遣代表团；第 2 段刷新实机状态后改派西线侦察兵前往 `(32,12)` 雨林丘陵边界、保持南线侦察兵既有寻路避免折返（`skip_unit`），最后完成 `T51 → T52` 回合推进。

[![第 51 回合双段五步执行记录，含建造者移动、向德国派遣代表团、侦察兵开图、路线保持与回合推进](./assets/readme/gallery/plan.webp)](./assets/readme/plan.png)

以向德国派遣代表团为例：`inspect_game` 读取当前外交选项与国库余额，`execute_game_action` 先以 `check_only` 预检再提交 `open_diplomacy`（`DIPLOMATIC_DELEGATION`），回读确认交互生效后，第 2 段继续衔接其余单位动作并结算回合。

<details>
<summary><strong>再看同一局的双段 10 步回合，为什么有 2 步保留未核验？</strong></summary>

同一局 **T43** 共执行 **2 段 10 步**：其中 8 步获实机确认（研发灌溉与对外贸易、胶东生产建造者、侦察兵开图、与希腊声明友好、第 1 段任命总督梁并在第 2 段派驻胶东、结算回合），而西安 `(39,16)` 与胶东 `(42,20)` 两次市民锁定（`manage_citizen`）提交后回读未观测到锁定状态变化，平台如实保留「已提交未核验」标记供复盘排查。

[![第 43 回合双段十步执行记录，8 步确认生效，两次市民锁定保留已提交未核验标记](./assets/readme/gallery/eight.webp)](./assets/readme/eight.png)

</details>

| 控制台模式 | 谁来操作 | 适合什么时候用 |
| --- | --- | --- |
| 仅提示 · `advise_only` | 你操作，小文执行器拦截写入 | 首次连接，先核对地图、单位和推荐动作 |
| 手动 · `manual` | 你审核，点「下一步」后小文按序执行当前批次；支持同回合多段分步规划、逐段确认并累计保留本回合全部执行记录 | 希望保留战略决策，交给小文处理微操 |
| 自动 · `auto` | 小文连续规划和执行，遇到无法处理的阻塞或设定的暂停点交还控制权 | 重跑同一个开局，观察模型如何应对局势变化 |

> [!IMPORTANT]
> 仅用于 Windows 单人离线对局。写入绑定会话、回合和请求 ID。读档或手动改选后，请先同步实机回合。**仅提示模式只约束小文执行器**，独立 MCP 客户端仍能调用写工具。请将服务保留在本机或可信的 SSH 隧道内。

## 数据覆盖

平台同时处理**规则知识、实时局势和执行证据**。比如规划学院时，百科提供区域规则，实机探针查询当前城市的合法地块，执行器再核对城市实际开始生产的项目。

| 数据来源 | 覆盖范围 |
| --- | --- |
| [游戏代码词典](./xiaowen/server/src/domain/civ6Catalog.generated.json) | 仓库内含 **1,488** 个不同代码，其中 **144** 个单位带名称与分类，另有 **1,344** 个科技、市政、建筑等代码对应中文名称。 |
| [百科提取器](./civ6_advisor/knowledge) | 从《文明 VI》的 SQLite 数据库与 XML 文件提取规则和翻译，结合项目整理的玩法指南，在控制台按 **11 个主题**浏览。 |
| [局势探针](./civ6_advisor/actions/inspect.lua) | 城市遥测（住房、宜居、电力、围城、忠诚、买地/换地与锁市民）与生产队列、研究与市政、政策与政体、经济与商路产出/回合估算、外交和城邦、总督、伟人、宗教、时代、单位可用动作、建造任务与回合阻塞。 |
| [地图探针](./civ6_advisor/actions/map.lua)与[空间工具](./xiaowen/server/src/domain/spatialTools.ts) | 六边形坐标、探索前沿与当前视野、地形、河流、自然奇观、边界、资源、改良、城市和可见单位，并提供按需路径检查、区域查格、条件搜格与城址预览等只读空间工具。 |
| [9 个工具](./civ6_advisor/mcp/tools.py)与[55 种动作](./civ6_advisor/actions/catalog.py) | 工具支持快照、增量事件读取与等待、实时探查与动作调用。按代码分类，单位 **26**、玩家 **19**、外交 **4**、城市 **6**。 |
| 对局与评测记录 | 接入实机后，平台将资源、动作状态、耗时、模型用量、自适应预算/截断诊断和策略命中情况写入 PostgreSQL。可按回合查看，或重开同一存档做多轮对照。 |

[![实机知识库分类统计，覆盖科技市政、单位、资源、奇观、政体等 11 类](./assets/readme/gallery/knowledge.webp)](./assets/readme/knowledge.png)

图中展示的是一次导入示例。条目数量取决于已安装的游戏内容和可用缓存，详见[导入百科与积累经验](#导入百科与积累经验)。

## 多轮复盘

**同一开局连跑十轮，会有哪些变化？** 在同存档 10 轮实测的共同回合 **T50**，最新第 10 轮相比第 1 轮在 47 个同进度回合中**决策均分高出 2.5 分**、十维国力综合分 **+1.1**，同时实现城市数 **+1**、总人口 **+2**、总产能 **+2.5**、时代分 **+4**、距黄金线 **-4**，且全程 **0 严重事故**。在 15 项指标间切换叠加，可以直观观察策略与空间规划迭代带来的长期收益。

[![同存档 10 轮对照，展示共同回合 T50 国力综合分 +1.1、决策均分 +2.5、城市数 +1 与总产能 +2.5 等指标差异](./assets/readme/gallery/compare.webp)](./assets/readme/compare.png)

单局详情内还提供 **Agent 性能趋势**面板，按回合追踪总耗时、思考耗时、模型调用次数、Token 生成速度（均值 `117.7 tok/s`，峰值 `179.2 tok/s`）、实际采用的策略数与加载的经验数、上下文峰值（`33k`），并高亮列出存在截断或推理预算触达的回合（最新对局 50 回合中 **0 次截断、仅 4 次预算触达**），点击即可直达对应回合排查。

[![最新对局 50 回合的 Agent 性能趋势，展示耗时、调用次数、10 条直通策略与 0 截断 / 4 次预算触达诊断](./assets/readme/gallery/trends.webp)](./assets/readme/trends.png)

- **查单回合** · 从执行健康、战术安全、经济效率、城市经营、机会成本和战略节奏六个维度看评分，并结合计划、执行记录与逐回合预算/截断诊断排查原因。
- **看长期趋势** · 标准速度下每 15 回合做阶段审计，也可以切换到科研、文化、城市数或产能曲线。
- **复用经验** · 候选经验可通过离线盲评验证后参与后续规划。各轮共享全局经验库，做模型对照时应记录启用的经验和策略。详见[复盘与学习机制](./docs/xiaowen-learning.md)。

## 路线图

| 阶段 | 模型分工 | 如何评估 |
| --- | --- | --- |
| **当前 · 本地模型或 API 决策** | 主模型负责逐回合规划，结合规则检索、实机预检和经验库。已支持独立教练模型做复盘、阶段审计和离线盲评。 | 在相同开局比较动作核验、事故、发展节奏和推理成本。 |
| **下一阶段 · 大模型监督** | 计划由小模型处理常规回合，大模型重点复核高风险决策、长期目标偏差和多次重算失败的局面，记录纠正方案及依据。 | 对比监督前后的错误率、额外耗时和调用成本。 |
| **后续 · 数据集与微调** | 计划整理局势快照、合法候选、纠正前后方案和执行证据，筛选监督微调样本与偏好对，训练本地模型。 | 按存档划分训练与留出集，在未参与训练的开局回放，再用实机多轮对照验证。 |

[长期架构和评测设计](./docs/xiaowen-vision.md) · [现有学习机制](./docs/xiaowen-learning.md)

## 硬件与模型

**本地模型和托管 API 都能驱动小文。** 端点需支持 OpenAI 兼容的流式 Chat Completions。使用远程 API 时，推理由服务商完成。想在本地复现我们的测试，推荐参考下面这一套实机配置。

| 测试项 | 本地实测环境 |
| --- | --- |
| 推理主机 | Intel Core i9-14900K · 32 GB 内存 · NVIDIA GeForce RTX 5070 Ti（16 GB 显存） |
| 系统与推理引擎 | Ubuntu 22.04 · Strata Q4 Lite · CUDA · MTP · 单并发 |
| 测试模型 | Qwen4-35B-A3B-Compact（`qwen4-35b-a3b-compact`） |
| 上下文 | 实测服务配置 **256K**（262,144 tokens）。常规规划建议从 **64K** 起步，为输入和输出都留足空间。 |

**实机规划速度如何？** 只统计模型标识为 `qwen4-35b-a3b-compact` 的 **7 局、354 个回合**，输出吞吐中位数为 **100.8 tokens/s**，中间 50% 的回合落在 **91.2–106.8 tokens/s**。规划耗时中位数为 **38.3 秒**，90% 的计划在 **68.1 秒**内生成。

每回合取最后一版计划，用模型报告的输出 token 数（含推理）除以该版计划的模型请求总耗时。耗时包含输入处理，以及实际发生的策略选择和重试。游戏执行与回合结算另计。

**实际用了多少上下文？** 每版计划最后一次模型调用的输入与输出合计中位数为 **16,014 tokens**，最大 **32,501 tokens**。默认采用 `adaptive` 自适应思考强度，动态调节推理预算并至少保留 16K 输出余量；深度模式可请求最多 65,536 个输出 tokens，还需要额外的输入空间。

## 快速开始

### 连接游戏与 Python 桥

1. Windows 主机安装《文明 VI》（推荐《风云变幻》），开启 OpenSSH Server。确保运行服务的 Linux、WSL 或 macOS 环境能用 SSH 密钥登录该主机。
2. 将整个 [Civ6AdvisorProbe](./mod/Civ6AdvisorProbe) 文件夹复制到 Windows 的 `Documents\My Games\Sid Meier's Civilization VI\Mods`。在「额外内容 → 模组」启用 **Civ VI Advisor Probe**，开启调谐器（`AppOptions.txt` 中的 `EnableTuner 1`），进入单人对局。
3. 服务端准备 Python 3.10+。以下命令均从仓库根目录运行。首次配置时复制模板，已有 `.env` 则直接编辑。

```sh
cp -n .env.example .env
```

将 `CIV6_ADVISOR_WINDOWS_HOST` 改为 SSH 别名或 `user@host`。在第一个终端启动桥接服务并保持运行。

```sh
python3 -u -m civ6_advisor.mcp
```

在另一个终端验证连接。

```sh
curl -fsS http://127.0.0.1:8766/health
```

确认 `connection` 为 `connected`，并核对 `turn` 与游戏一致。之后任选一种接入方式。

### 单独接入 MCP

在支持 Streamable HTTP 的 MCP 客户端中添加服务，地址填 `http://127.0.0.1:8766/mcp`。连接后应能发现 9 个工具。游戏桥可独立运行，无需启动小文或 PostgreSQL。

第一次可以用这条只读指令测试。

> 只调用 get_game_state、inspect_game 和 inspect_map。告诉我当前回合、各城市的生产和建造者能做的改良，列出建议，等我自己操作。

[查看全部工具](./docs/architecture.md#3-mcp-桥接工具清单9-个) · [查看动作定义](./civ6_advisor/actions/catalog.py)

### 完整控制台

另需 Node.js 20+、Docker Compose 和一个 OpenAI 兼容模型。编辑根目录 `.env`，把示例地址和模型名换成实际值。云端模型请使用供应商的 HTTPS 地址和 API Key，对局上下文会发往该端点。

```dotenv
XIAOWEN_MODEL_BASE_URL=http://127.0.0.1:8080/v1
XIAOWEN_MODEL_NAME=qwen4-35b-a3b-compact
XIAOWEN_MODEL_API_KEY=
XIAOWEN_MODEL_MAX_CONCURRENCY=1
XIAOWEN_MODEL_EXTENDED_PARAMS=false
```

本地示例假设推理服务监听 8080 端口。用 Ollama 时可设为 `http://127.0.0.1:11434/v1`，模型名填本机已加载的 ID。以上示例关闭非标准采样参数以兼容不同后端。独立教练可另配 `XIAOWEN_COACH_BASE_URL`、`XIAOWEN_COACH_MODEL` 和 `XIAOWEN_COACH_API_KEY`，外部教练会收到复盘上下文。

```sh
docker compose --env-file .env -f deploy/postgres/compose.yaml up -d --wait
npm --prefix xiaowen/web ci
npm --prefix xiaowen/server ci
npm --prefix xiaowen run build
npm --prefix xiaowen start
```

打开 [小文控制台](http://127.0.0.1:8768)，点击「接入实机开始新对局」，建议先选「仅提示不操作」。检查回合和城市后，再按需切换到手动或自动。

### 导入百科与积累经验

1. **导入百科。** 启动控制台后，确认根目录 `.env` 中的 `CIV6_ADVISOR_WINDOWS_HOST` 和 `CIV6_INSTALL_DIR` 分别指向游戏主机和 Windows 游戏安装目录。另开终端，在仓库根目录运行以下命令。

   ```sh
   npm --prefix xiaowen/server run fetch-wiki -- --pull-remote
   ```

   脚本通过 SSH 拉取游戏数据库和翻译文件，将词条写入 PostgreSQL，同时更新[游戏代码词典](./xiaowen/server/src/domain/civ6Catalog.generated.json)。检查输出中的 `live_note` 和 `official_count`，确认数据来源和提取数量。远端读取失败时，脚本可能改用已有缓存或内置指南。
2. **积累回合记录。** 接入实机并推进几个回合，在「对局记录 → 回合查看」中检查每回合选中的策略、实际动作和游戏回读结果。
3. **跟踪跨局经验。** 保持 `XIAOWEN_AUTO_LEARN=true`，在「复盘与学习 → 全局经验库」查看候选经验和试用结果。后续对局满足触发条件时，Agent 可以再次检索这些经验。详见[策略与经验](#策略与经验)。

<details>
<summary>可选配置与常见问题</summary>

- **桥在线但回合不更新** · 检查 SSH 登录、Mod 是否启用和 `Lua.log` 路径。可用 `CIV6_ADVISOR_LUA_LOG_PATH` 覆盖自动探测。
- **能读日志但无法实机探查** · 用 `get_game_control_status` 检查 FireTuner 和当前存档，再核对 Windows 端口（默认 4318）。
- **更换模型或独立复盘教练** · 参阅 [.env.example](./.env.example) 中的 `XIAOWEN_MODEL_*` 和 `XIAOWEN_COACH_*`。请勿提交含密钥的 `.env`。

</details>

## 开发与文档

```sh
python3 -m unittest discover -s tests -v
npm --prefix xiaowen/server test
npm --prefix xiaowen run build
```

开发时在两个终端分别运行 `npm --prefix xiaowen run dev:server` 和 `npm --prefix xiaowen run dev:web`，默认端口为 8768 和 5173。

[架构、端口与 systemd 部署](./docs/architecture.md) · [执行可靠性](./docs/xiaowen-architecture.md) · [外交弹窗排障案例](./docs/development-log-diplomacy-blocker.md) · [演进路线](./docs/xiaowen-vision.md)

## 交流群

欢迎加入 QQ 交流群 **文明6 AI平台交流**（群号：`1001204179`），一起交流部署配置、策略经验与实机对局心得。

<p align="left">
  <img src="./assets/readme/qq-group.jpg" alt="QQ 交流群：文明6 AI平台交流（群号 1001204179）" width="260">
</p>

代码采用 [MIT + NO CLAUDE 许可（MITNC-1.0）](./LICENSE)（源代码可用许可，排除 Anthropic, PBC 及其相关系统）。另见[字体授权说明](./xiaowen/ASSETS.md)。十张截图取自《文明 VI》实机画面与小文控制台，标题栏标注了对应的回合或统计数据。点击截图可查看无标题栏的高清 PNG。
