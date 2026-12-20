# 系统架构与部署参考（Architecture & Deployment）

本文档沉淀 **《文明 VI》小文（`civ6-agent-platform`）** 的三层系统拓扑、模块边界、MCP 桥接工具清单、完整环境变量与 systemd 常驻部署说明。关于产品定位、运行模式与快速上手请回到 [简体中文 README](../README.zh-CN.md)（[English](../README.md)）。

## 1. 三层系统架构

整个仓库收口为清晰解耦的三层：**游戏端（Windows）→ 游戏桥接层（Python MCP）→ 小文主应用（Node/TS + React + PostgreSQL）**。

```mermaid
flowchart TB
    subgraph WIN["1. 游戏端（Windows 游戏主机）"]
        CIV6["《文明 VI》单人对局"]
        MOD["采集模组 Civ6AdvisorProbe v5"]
        LOG["Lua.log（增量事件与分批快照）"]
        TUNER["FireTuner 调谐器（实时探针与动作执行）"]
        CIV6 --> MOD --> LOG
        TUNER -.->|"inspect / 动作下发 / 按需快照"| CIV6
    end

    subgraph BRIDGE["2. 游戏桥接层（Python · 默认 :8766）"]
        COL["collector + state（内嵌采集线程 + SQLite 轻量事件/状态缓存）"]
        ACT["actions（Lua 探针 inspect + 54 个动作校验与下发）"]
        MCP["MCP 服务 (/mcp & /health) — 9 个桥接工具"]
        COL --> MCP
        ACT --> MCP
    end

    subgraph XIAOWEN["3. 小文主应用（Node/TS + React + PG · 默认 :8768）"]
        WEB["xiaowen/web（React/Vite 控制台）"]
        API["xiaowen/server（REST API + SSE 思考流）"]
        GRAPH["LangGraph 决策与执行闭环"]
        PG[("PostgreSQL (默认 :5435) — 唯一业务库")]
        LLM["OpenAI 兼容推理 API（本地或云端）"]

        WEB <--> API
        API <--> PG
        API <--> GRAPH
        GRAPH <--> PG
        GRAPH <--> LLM
        GRAPH <-->|"MCP"| MCP
    end

    subgraph CLIENT["用户与外部客户端"]
        BROWSER["浏览器（本机或 SSH 端口转发）"]
        AGENT["外部 Agent · MCP 客户端"]
    end

    LOG -->|"SSH (CIV6_ADVISOR_WINDOWS_HOST)"| COL
    ACT -->|"SSH 转发 FireTuner"| TUNER
    WEB <--> BROWSER
    MCP <--> AGENT
```

## 2. 目录与模块职责

| 层级 | 目录 | 职责 |
| --- | --- | --- |
| 游戏模组 | [mod/Civ6AdvisorProbe](../mod/Civ6AdvisorProbe) | Windows 端 Lua 模组（v5），将回合与局势事件写入 `Lua.log`，并在存档中保存实验分组所用的对局标识。 |
| 桥接 · 采集 | [civ6_advisor/collector](../civ6_advisor/collector) | 经 SSH 增量读取 Windows `Lua.log`，支持断点续读、文件轮转检测与 FireTuner 按需快照恢复。 |
| 桥接 · 状态 | [civ6_advisor/state](../civ6_advisor/state) | 解析事件流、检测 `seq` 缺口/损坏行/日志重置，在 SQLite（默认 `.civ6-ai/advisor.sqlite3`）缓存事件与最新快照。 |
| 桥接 · 操作 | [civ6_advisor/actions](../civ6_advisor/actions) | Lua 实时探针（`inspect.lua` / `map.lua`，含回合阻塞、外交弹窗、城市健康遥测、忙碌城市可切换生产与排队追加、买地/换地/锁市民、商路产出与回合估算、敌情视野与建造者改良/砍树/收获观测）及 54 个游戏动作的校验、去重与下发。 |
| 桥接 · MCP | [civ6_advisor/mcp](../civ6_advisor/mcp) | 单进程 Streamable HTTP 服务（默认 `:8766`），内置采集线程，对外提供 `/mcp`（9 个桥接工具）与 `/health` 健康检查。 |
| 知识提取 | [civ6_advisor/knowledge](../civ6_advisor/knowledge) | 从官方《文明 VI》SQLite 缓存与翻译 XML 提取完整《风云变幻》百科与中英文枚举映射表。 |
| 主应用 · 前端 | [xiaowen/web](../xiaowen/web) | React + Vite + Tailwind 控制台，提供对局管理、交互式战略地图、实时思考链、单局 Agent 性能与截断/预算诊断、复盘与学习、策略库、文明 6 百科词典。 |
| 主应用 · 后端 | [xiaowen/server](../xiaowen/server) | Node/TypeScript 服务端（默认 `:8768`），分层为 `config.ts`、`domain/`（含 `spatialBase.ts` / `spatialTools.ts` 只读空间查询与 `explorationContext.ts` 探索前沿）、`bridge/`、`agent/`（含自适应思考与双向预算控制）、`execution/`、`learning/`、`agentGraph.ts` 与 `routes/`，支持同回合多段分步规划（`defer_end_turn` 与跨段工作记忆）、手动模式逐段确认及回合步骤累计留存。 |
| 部署配置 | [deploy](../deploy) | PostgreSQL Compose（[deploy/postgres/compose.yaml](../deploy/postgres/compose.yaml)）与 systemd 用户服务模板（[deploy/systemd](../deploy/systemd)）。 |

## 3. MCP 桥接工具清单（9 个）

`civ6_advisor` 可直接作为标准 Streamable HTTP MCP Server 接入外部 Agent（如 Codex、Claude 等）：

```sh
codex mcp add civ6-advisor --url http://127.0.0.1:8766/mcp
```

| 工具名 | 作用 |
| --- | --- |
| `get_game_state` | 读取当前采集连接状态、同步健康度、存档标识与局势快照。 |
| `list_game_events` | 按事件游标增量读取已落盘的游戏结算事件。 |
| `wait_for_game_event` | 阻塞等待新的游戏结算事件到达（用于动作核验与回合切换确认）。 |
| `get_game_control_status` | 检查 Windows FireTuner 连通性、当前存档会话、回合与控制令牌是否就绪。 |
| `inspect_game` | 经 FireTuner 实时探查回合阻塞、外交弹窗、城市健康遥测与买地/换地/锁市民候选、可用科技/市政/政体/政策/生产（含忙碌城市可切换项与已放置未完成奇观/区域点）、商路产出与回合估算、视野内敌军、总督/伟人/宗教及建造者可改良/砍树/收获任务。 |
| `inspect_map` | 采集当前视野内完整六边形地块、资源、改良、城市与单位分布，用于战略地图与战术选址。 |
| `request_game_snapshot` | 触发只读按需快照写入 `Lua.log`，用于缺口恢复或主动刷新基线。 |
| `list_game_actions` | 查询全部 54 个命名动作的参数 Schema 与合法约束。 |
| `execute_game_action` | 在指定 `session` / `turn` / `request_id` 约束下执行预检（`check_only`）、动作提交或回合切换弹窗清理（`settle_only`）。 |

## 4. 完整环境变量参考

复制根目录 [.env.example](../.env.example) 为 `.env` 即可按需覆盖（Python、Node 与 Vite 均自动加载，且进程级环境变量优先级更高）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CIV6_ADVISOR_WINDOWS_HOST` | `civ6-windows` | Windows 游戏主机的 SSH 别名（`~/.ssh/config`）或 `user@host` |
| `CIV6_ADVISOR_MCP_HOST` / `CIV6_ADVISOR_MCP_PORT` | `127.0.0.1` / `8766` | Python MCP 桥接服务监听地址与端口 |
| `CIV6_ADVISOR_FIRETUNER_HOST` / `CIV6_ADVISOR_FIRETUNER_PORT` | `127.0.0.1` / `4318` | Windows 端 FireTuner 监听地址与端口 |
| `CIV6_ADVISOR_DB` | `.civ6-ai/advisor.sqlite3` | SQLite 采集缓存路径（相对路径按仓库根目录解析） |
| `CIV6_ADVISOR_LUA_LOG_PATH` | 空（自动探测 `%LOCALAPPDATA%`） | 可选覆盖 Windows 端 `Lua.log` 绝对路径 |
| `CIV6_ADVISOR_LOG_CHUNK_SIZE` | `262144` | 单次增量读取 `Lua.log` 的最大字节数 |
| `CIV6_INSTALL_DIR` | `C:\Program Files (x86)\Steam\steamapps\common\Sid Meier's Civilization VI` | 仅拉取官方百科 SQLite/XML 缓存时使用 |
| `CIV6_CACHE_DIR` | 空（自动探测 `%LOCALAPPDATA%`） | 可选覆盖 Windows 端 Civ VI Cache 目录 |
| `XIAOWEN_MODEL_BASE_URL` | `http://127.0.0.1:8080/v1` | 主模型 OpenAI 兼容端点（支持本地 `http://` 或云端 `https://`） |
| `XIAOWEN_MODEL_API_KEY` | 空 | 可选 Bearer Token（云端 API 或受鉴权端点必填） |
| `XIAOWEN_MODEL_NAME` | `local-model` | 请求体中传入的模型 ID |
| `XIAOWEN_MODEL_PRESET` | 同 `XIAOWEN_MODEL_NAME` | 界面展示与回合元数据中记录的模型标签 |
| `XIAOWEN_MODEL_TIMEOUT_MS` | `300000` | 主模型流式推理超时时间（毫秒） |
| `XIAOWEN_MODEL_MAX_CONCURRENCY` | `1` | 最大并发请求数（本地单卡保持 `1`，云端 API 可调高） |
| `XIAOWEN_MODEL_EXTENDED_PARAMS` | `auto` | 是否发送本地引擎扩展字段（`top_k` / `reasoning_budget_tokens`）；`auto` 对回环地址开启、对远端关闭 |
| `XIAOWEN_COACH_BASE_URL` / `XIAOWEN_COACH_API_KEY` / `XIAOWEN_COACH_MODEL` | 空（复用主模型） | 可选外部教练模型，用于离线复盘、阶段宏观审计与盲评 |
| `XIAOWEN_COACH_TIMEOUT_MS` | `120000` | 外部教练模型请求超时时间（毫秒） |
| `POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `127.0.0.1` / `5435` / `xiaowen` / `xiaowen_dev` / `xiaowen` | PostgreSQL Compose 与服务端默认连接参数（也可直接用 `DATABASE_URL` 覆盖） |
| `XIAOWEN_HOST` / `XIAOWEN_PORT` | `127.0.0.1` / `8768` | 小文后端监听地址与端口 |
| `XIAOWEN_GAME_HOST` | 同 `CIV6_ADVISOR_WINDOWS_HOST` | 对局记录默认绑定的游戏主机名 |
| `XIAOWEN_MCP_URL` | `http://127.0.0.1:8766` | 完整 MCP 桥接地址（支持 `http://` 与 `https://`） |
| `XIAOWEN_TURN_LESSON_LIMIT` | `20` | 每回合最多注入的经验条数（范围 `1–50`）；全部启用的候选策略直接交给回合规划模型 |
| `XIAOWEN_AUTO_LEARN` | `true` | 是否开启空闲后台自动复盘与离线门禁巡检 |
| `XIAOWEN_WEB_PORT` / `XIAOWEN_API_PROXY_TARGET` | `5173` / `http://127.0.0.1:8768` | Vite 开发服务器端口与 `/api` 代理目标 |

## 5. 默认端口与健康检查

| 服务 / 入口 | 默认地址 | 说明 |
| --- | --- | --- |
| 小文控制台 | `http://127.0.0.1:8768` | 唯一主控制台（开发前端 `:5173`，健康检查 `/api/health`） |
| 游戏桥接 MCP | `http://127.0.0.1:8766/mcp` | Streamable HTTP MCP 接口 |
| 桥接健康检查 | `http://127.0.0.1:8766/health` | 查看采集连接状态、当前会话、回合与同步状态 |
| PostgreSQL | `127.0.0.1:5435` | 小文业务库与 LangGraph Checkpoint 存储 |
| 推理模型 API | `http://127.0.0.1:8080/v1` | OpenAI 兼容推理端点 |

> **远程访问控制台（可选）**：若服务端运行在独立 Linux 主机上，可在本地电脑执行 `ssh -N -L 8768:127.0.0.1:8768 <服务端SSH主机名>`，随后在浏览器打开 `http://127.0.0.1:8768`。

## 6. systemd 用户服务常驻部署（可选）

将 [deploy/systemd](../deploy/systemd) 下的服务模板替换为当前仓库绝对路径后安装为 systemd 用户服务：

```sh
mkdir -p ~/.config/systemd/user
sed "s|%h/civ6-agent-platform|$PWD|g" deploy/systemd/civ6-advisor-mcp.service > ~/.config/systemd/user/civ6-advisor-mcp.service
sed "s|%h/civ6-agent-platform|$PWD|g" deploy/systemd/civ6-xiaowen.service > ~/.config/systemd/user/civ6-xiaowen.service
systemctl --user daemon-reload
systemctl --user enable --now civ6-advisor-mcp.service civ6-xiaowen.service
```

## 7. 更多设计文档

- [小文总体架构与演进路线](xiaowen-vision.md) — 目标能力定义、六大子系统边界与迭代路线图
- [自进化复盘与学习说明](xiaowen-learning.md) — v0.0.2 六维决策分、十维国力分、城市增长/宜居跨档算子、GEPA 多候选演化、版本回滚、双盲离线门禁与冻结同档对照实验
- [执行可靠性专项评审](xiaowen-architecture.md) — 观测一致性、一步一确认执行器与基线诊断 SQL
- [外交交互阻塞实机排障记录](development-log-diplomacy-blocker.md) — 外交弹窗与回合结算边界的真实案例沉淀
