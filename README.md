![CIV6-AI · Mod / MCP / Agent · Cross-match learning](./assets/readme/cover.webp)

# civ6-agent-platform · AI Agent Platform for Civilization VI

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

**A source-available AI agent platform for Civilization VI (Civ 6).** The Civilization VI mod and MCP server connect local models or hosted APIs to live single-player games. Use the built-in agent Xiaowen to plan turns, redirect moves in the web console, verify what happened in-game, and test lessons before reusing them across matches.

**9 MCP tools · 55 native actions · 1,488 game code mappings · Cross-match learning**

The repository includes a [game code catalog](./xiaowen/server/src/domain/civ6Catalog.generated.json) and [example strategies](./fixtures/strategies). [Import the encyclopedia from your game files](#import-game-data-and-build-a-lesson-library). As you play, the platform records turns, reviews decisions and tests lessons for future matches.

[简体中文](./README.zh-CN.md) · [Architecture](#architecture) · [Strategies and lessons](#strategies-and-lessons) · [A live turn](#a-live-turn) · [Data coverage](#data-coverage) · [Roadmap](#roadmap) · [Hardware](#hardware-and-models) · [Quick start](#quick-start) · [Community](#community)

[Autonomous matches and local training (中文)](./docs/xiaowen-autonomy.md)

## Architecture

![Game state travels through MCP to the agent. Turn scores and trials determine which lessons return to future plans.](./assets/readme/platform.en.svg)

| Layer | Data flow |
| --- | --- |
| [Game · Mod](./mod/Civ6AdvisorProbe) | Civ6AdvisorProbe v5 records events, snapshots and save identity on Windows. FireTuner handles live inspection and game actions. |
| [Bridge · MCP](./civ6_advisor/mcp) | The [collector](./civ6_advisor/collector) tails `Lua.log` over SSH. The [state layer](./civ6_advisor/state) caches events in SQLite and detects sequence gaps. External clients connect over Streamable HTTP. |
| [Agent · Xiaowen](./xiaowen/server/src/agentGraph.ts) | LangGraph observes the game, plans turns with adaptive thinking budgets and on-demand read-only [spatial query tools](./xiaowen/server/src/domain/spatialTools.ts), and handles approval or automatic play. The [executor](./xiaowen/server/src/execution/executor.ts) binds writes to a session, turn and request ID, runs preflight checks and reads back results without silently rewriting decisions. |
| [Console](./xiaowen/web/src) and [evaluation](./xiaowen/server/src/learning) | React uses REST and SSE for the map, live progress and execution records. PostgreSQL stores strategies, lessons, scores and replay comparisons. |

[Bring your own agent](#standalone-mcp-server) · [Run the full platform](#full-console) · [Deployment and ports](./docs/architecture.md)

## Strategies and lessons

**Strategies describe when to try a play. Lessons record when it has proved useful.** Today, iteration changes retrieval, the lesson library and the planning context. Model weights stay fixed.

### How a strategy reaches the model

An early Campus rule can require Writing and a valid tile, with an immediate threat as a reason to pause. All enabled strategies for the match ruleset are passed directly to the turn planning model with their triggers and steps, and the platform records which strategy IDs the model cites. Toggle, import or export strategies in the console. [Examples](./fixtures/strategies) · [Selection code](./xiaowen/server/src/agent/strategySelection.ts)

[![Active strategy rules for early expansion and Campus placement](./assets/readme/gallery/strategies.en.webp)](./assets/readme/strategies.png)

### How a lesson reaches the next match

![Auto-reflections and stage audits pass dual-order blind reviews before trials; player feedback enters trials directly, and frozen A/B controls decide promotion or retirement](./assets/readme/learning.en.svg)

#### How lessons are evaluated

1. **Retrieve and cite.** All enabled strategies are provided directly to the turn planner, while defaults allow up to 20 matched lessons per turn (`XIAOWEN_TURN_LESSON_LIMIT`). The platform tracks offered and cited lessons separately. An application counts when the model cites an offered ID and the associated plan passes validation.
2. **Score and reflect.** Score six dimensions — execution, tactical safety, economy, city management, opportunity cost and strategic pacing — and revisit delayed outcomes at T+1, T+5 and T+15. Low scores and incidents trigger reflection, and a macro pacing audit runs every 15 turns at standard speed. Player corrections are generalized by removing coordinates and unit IDs.
3. **Test offline.** Auto-reflection, stage macro pacing audits and GEPA multi-variant candidates all enter as isolated candidates. Replay historical positions from independent openings with a candidate lesson and run a dual-order blind comparison (swapping A/B order to eliminate position bias). A pass requires improvement on a problem case, no new high risks, no parse failures and no regressions on reference cases; insufficient evidence leaves a candidate pending. Player feedback can enter trials directly.
4. **Validate in play.** Normal matches record factual multi-window evidence (`T+1/T+5/T+15`) for confirmed cited actions without auto-promoting. Promotion and retirement are decided by frozen same-save A/B controlled experiments on held-out saves: at least three independent saves improved with zero regressions promotes a lesson to active, while two or more independent saves regressed retire it and record counter-examples. Users can lock, disable, roll back along version lineage or trigger GEPA candidate evolution. [Blind review](./xiaowen/server/src/learning/autoGate.ts) · [Controlled experiments](./xiaowen/server/src/learning/experimentProtocol.ts) · [Learning guide](./docs/xiaowen-learning.md)

[![Global lesson library showing 25 active of 180 lessons, T+1/T+5/T+15 execution evidence, version history and GEPA evolution controls](./assets/readme/gallery/lessons.en.webp)](./assets/readme/lessons.png)

To follow a lesson, open “复盘与学习 → 全局经验库” in the console. Check its trigger, multi-window execution counts (`T+1/T+5/T+15`), controlled-experiment tallies, version history and GEPA candidate evolution. The counts in the screenshots come from a test installation.

## A live turn

### Turn 51: Live game, Xiaowen Web console, 2D map and two-phase verification

All four views below come from the **exact same turn (T51)** of a live Qin Shi Huang match played autonomously by Xiaowen. China has expanded to three cities — **Xi’an**, **Jiaodong** and **Longxi** — wrapping around **Mount Roraima** with three Campuses placed.

[![Live Civilization VI match on turn 51 showing Xi’an, Jiaodong, Longxi and Mount Roraima](./assets/readme/gallery/ingame.en.webp)](./assets/readme/ingame.png)

In the **Xiaowen Web console** for the same turn, the workspace combines the live status bar (`auto` mode), embedded strategic map, persistent **long-term strategic plan** (`v4`, tracking `3/3` cities and `3/2` Campus milestones) and **10-turn commitments** in one view.

[![Xiaowen Web console on turn 51 showing the sidebar, live status bar, strategic map, long-term strategic plan and 10-turn commitments](./assets/readme/gallery/console.en.webp)](./assets/readme/console.png)

Expanding the 2D strategic map mirrors the in-game view tile for tile (**223 explored tiles**, **103 currently visible**), highlighting all three cities, three Campus districts (`学`), Mount Roraima’s four wonder tiles and the builder at `(38,15)` with its planned move toward the cattle tile `(39,15)`.

[![Turn 51 strategic map showing Xi’an, Jiaodong, Longxi, three Campuses, Mount Roraima and the builder at (38,15)](./assets/readme/gallery/board.en.webp)](./assets/readme/board.png)

Across **two same-turn phases**, Xiaowen executed **five steps, all five confirmed**: advancing the builder toward `(39,15)` and sending a diplomatic delegation (`25` gold) to Germany in phase 1, then refreshing live state in phase 2 to redirect the western scout to `(32,12)`, keep the southern scout on its existing path (`skip_unit`) without oscillating, and advance `T51 → T52`.

[![Five verified actions across two same-turn phases on turn 51: builder move, German delegation, scout frontier move, route hold and turn advancement](./assets/readme/gallery/plan.en.webp)](./assets/readme/plan.png)

For the German delegation, `inspect_game` checks diplomacy options and treasury (`25` gold), `execute_game_action` runs `check_only` before submitting `open_diplomacy` (`DIPLOMATIC_DELEGATION`), and readback confirms the interaction succeeded before phase 2 finishes the remaining unit moves.

<details>
<summary><strong>Why did two actions remain unverified in a ten-step, two-phase turn?</strong></summary>

Later in the same match on **T43**, Xiaowen executed **10 steps across 2 phases**: eight were confirmed — starting Irrigation and Foreign Trade, queueing a Builder in Jiaodong, advancing the scout, declaring friendship with Greece, appointing Governor Liang and assigning her to Jiaodong in phase 2 — while two `manage_citizen` tile-lock requests (`(39,16)` and `(42,20)`) showed no observed lock-state change on readback. Both remain honestly marked **submitted and unverified** for review.

[![Ten steps across two phases on turn 43 with eight confirmed actions and two unverified citizen-lock requests](./assets/readme/gallery/eight.en.webp)](./assets/readme/eight.png)

</details>

| Mode | Who acts | When to use it |
| --- | --- | --- |
| Advice · `advise_only` | You play. Xiaowen’s executor blocks game writes. | Check the map, units and recommendations on first connection. |
| Manual · `manual` | Review the plan and click “下一步” to run the current batch; supports multi-phase same-turn planning with per-phase confirmation and cumulative per-turn execution logs. | Choose the strategy and delegate the individual moves. |
| Automatic · `auto` | Xiaowen plays until it hits an unresolved blocker or a configured pause point. | Replay an opening to see how a model handles changing conditions. |

> [!IMPORTANT]
> For offline single-player games on Windows only. Writes are tied to a session, turn and request ID. Resync after loading a save or changing orders manually. **Advice mode applies to Xiaowen’s executor.** Separate MCP clients can still call write tools. Keep services on loopback or behind a trusted SSH tunnel.

## Data coverage

The platform combines **rules, live state and evidence**. For a Campus, the encyclopedia provides placement rules, live inspection identifies valid tiles and the executor checks what the city actually started building.

| Source | Coverage |
| --- | --- |
| [Code catalog](./xiaowen/server/src/domain/civ6Catalog.generated.json) | **1,488** distinct codes in the repository. **144** unit names with categories and **1,344** other codes mapped to Chinese names. |
| [Knowledge extractor](./civ6_advisor/knowledge) | Imports rules and translations from your game’s SQLite databases and XML files. The console groups these and the project’s guides into **11 topics**. |
| [Game probe](./civ6_advisor/actions/inspect.lua) | Cities (housing, amenities, power, siege, loyalty, tile purchase/swap, citizen locking), production queues, research, civics, policies, governments, trade yields and duration, economy, diplomacy, city-states, governors, Great People, religion, eras, available unit actions, builder tasks and turn blockers. |
| [Map probe](./civ6_advisor/actions/map.lua) & [spatial tools](./xiaowen/server/src/domain/spatialTools.ts) | Hex coordinates, exploration frontiers, visibility, terrain, rivers, natural wonders, borders, resources, improvements, cities and visible units, plus on-demand pathfinding, region inspection, tile search and city-site preview tools. |
| [9 tools](./civ6_advisor/mcp/tools.py) and [55 actions](./civ6_advisor/actions/catalog.py) | Snapshots, event polling, live inspection and action calls. Action families cover **26** unit, **19** player, **4** diplomacy and **6** city actions. |
| Match records | Connect a live match to record resources, actions, timing, token usage, adaptive budget/truncation diagnostics and cited strategies in PostgreSQL. Review individual turns or compare repeated runs from a save. |

[![Eleven knowledge categories in the console, including civics, units, wonders and resources](./assets/readme/gallery/knowledge.en.webp)](./assets/readme/knowledge.png)

The screenshot shows a sample import. Installed content and available caches determine which entries you see. [Import your own data](#import-game-data-and-build-a-lesson-library).

## Comparing runs

**What changed across ten runs of the same save?** Comparing the latest run (#10) against baseline run #1 at shared turn **T50**, run #10 scored **+1.1 higher** on 10-dimension empire strength and **+2.5 higher** on mean decision score across 47 matched turns, with **+1 city**, **+2 population**, **+2.5 production**, **+4 era score** and **-4 golden age gap** (zero severe incidents). Switching across 15 metrics lets you trace how strategy and spatial-planning updates shift empire trajectory.

[![Ten runs from the same save compared through T50 showing +1.1 empire strength, +2.5 decision score, +1 city and +2.5 production](./assets/readme/gallery/compare.en.webp)](./assets/readme/compare.png)

Each match also records an **Agent Performance** timeline tracking total wall-clock turn duration, thinking time, API call count, token speed (`117.7 tok/s` mean, `179.2 tok/s` peak), adopted strategies and loaded lessons, context peaks (`33k`) and clickable per-turn truncation and reasoning-budget diagnostics (`0` truncations and only `4` budget hits across 50 turns).

[![Per-match Agent performance trends over 50 turns showing wall-clock duration, token speed, 10 direct strategies and 0 truncations](./assets/readme/gallery/trends.en.webp)](./assets/readme/trends.png)

- **Inspect a turn.** Review six decision dimensions (execution, tactical safety, economy, city management, opportunity cost and strategic pacing) alongside the plan, action history and per-turn budget/truncation diagnostics.
- **Check trends.** At standard speed, the agent reviews progress every 15 turns. Switch the chart to science, culture, city count or production.
- **Reuse lessons.** Candidate lessons can pass offline blind evaluation and inform future plans. Runs share a global library, so record active strategies and lessons when comparing models. See [learning and evaluation](./docs/xiaowen-learning.md).

## Roadmap

| Stage | Model roles | Evaluation |
| --- | --- | --- |
| **Today · Local or hosted models** | A primary model plans turns with retrieved rules, preflight checks and lessons. A separate coach is already optional for reflection, pacing reviews and offline judging. | Compare verified actions, incidents, pacing and inference cost from a shared opening. |
| **Next · Larger-model supervision** | Keep routine turns local. Have a larger model review risky decisions, drift from long-term goals and repeated planning failures. Record corrections and reasons. | Measure error rates, added latency and cost with and without supervision. |
| **Later · Datasets and fine-tuning** | Build supervised examples and preference pairs from snapshots, legal choices, original and corrected plans, and verified outcomes. Fine-tune local models. | Split data by save, replay held-out openings and compare repeated live runs. |

[Long-term design](./docs/xiaowen-vision.md) · [Current learning system](./docs/xiaowen-learning.md)

## Hardware and models

**Xiaowen works with local models and hosted APIs.** Use an endpoint that supports streaming OpenAI-compatible Chat Completions. Hosted APIs handle inference remotely. To reproduce our local tests, we recommend the setup we used below.

| Component | Local test setup |
| --- | --- |
| Inference host | Intel Core i9-14900K · 32 GB RAM · NVIDIA GeForce RTX 5070 Ti (16 GB VRAM) |
| Runtime | Ubuntu 22.04 · Strata Q4 Lite · CUDA · MTP · one request at a time |
| Model tested | Qwen4-35B-A3B-Compact (`qwen4-35b-a3b-compact`) |
| Context | The test server used **256K** (262,144 tokens). Start with **64K** for standard planning to allow room for input and output. |

**How fast is planning in live games?** Across **354 turns in 7 matches** recorded with `qwen4-35b-a3b-compact`, median throughput was **100.8 output tokens/s**. The middle 50% of turns fell between **91.2 and 106.8 tokens/s**. Median planning time was **38.3 seconds**, with 90% of plans taking **68.1 seconds** or less.

We used the last plan revision for each turn and divided its reported completion tokens (including reasoning) by its recorded model request time. This includes prompt processing, strategy selection and retries when applicable. Game execution and settlement are timed separately.

**How much context did the model use?** The final call in each plan used a median of **16,014 tokens** and a maximum of **32,501**, counting input and output together. Planning defaults to `adaptive` thinking intensity with bidirectional reasoning budgets and at least 16K output headroom; deep mode can request up to 65,536 output tokens plus space for the prompt.

## Quick start

### Connect the game and Python bridge

1. Install Civilization VI on Windows (Gathering Storm recommended). Enable OpenSSH Server and verify SSH key access from your Linux, WSL or macOS service host.
2. Copy the entire [Civ6AdvisorProbe](./mod/Civ6AdvisorProbe) folder into `Documents\My Games\Sid Meier's Civilization VI\Mods`. Enable **Civ VI Advisor Probe** under Additional Content → Mods, enable the tuner (`EnableTuner 1` in `AppOptions.txt`) and enter a single-player match.
3. Install Python 3.10+ on the service host. Run commands from the repository root. If you already have a `.env`, edit it directly.

```sh
cp -n .env.example .env
```

Set `CIV6_ADVISOR_WINDOWS_HOST` to your SSH alias or `user@host`. Start the bridge and leave it running.

```sh
python3 -u -m civ6_advisor.mcp
```

Check the connection in a second terminal.

```sh
curl -fsS http://127.0.0.1:8766/health
```

Verify that `connection` is `connected` and `turn` matches the game. Then choose either path below.

### Standalone MCP server

Add `http://127.0.0.1:8766/mcp` as a Streamable HTTP endpoint in your MCP client. The client should discover nine tools. The bridge runs independently of Xiaowen and PostgreSQL.

Try this read-only prompt first.

> Use only get_game_state, inspect_game and inspect_map. Report the current turn, what each city is producing and which improvements my builders can make. Suggest moves and leave execution to me.

[Tool reference](./docs/architecture.md#3-mcp-桥接工具清单9-个) · [Action schemas](./civ6_advisor/actions/catalog.py)

### Full console

Install Node.js 20+ and Docker Compose. Set the actual endpoint and model ID in the root `.env`. For a hosted model, use the provider’s HTTPS URL and API key. Match context will be sent to that endpoint.

```dotenv
XIAOWEN_MODEL_BASE_URL=http://127.0.0.1:8080/v1
XIAOWEN_MODEL_NAME=qwen4-35b-a3b-compact
XIAOWEN_MODEL_API_KEY=
XIAOWEN_MODEL_MAX_CONCURRENCY=1
XIAOWEN_MODEL_EXTENDED_PARAMS=false
```

This example assumes a local server on port 8080. For Ollama, use `http://127.0.0.1:11434/v1` and the installed model ID. Nonstandard sampling fields are disabled for compatibility. An optional coach uses `XIAOWEN_COACH_BASE_URL`, `XIAOWEN_COACH_MODEL` and `XIAOWEN_COACH_API_KEY`. An external coach receives review context.

```sh
docker compose --env-file .env -f deploy/postgres/compose.yaml up -d --wait
npm --prefix xiaowen/web ci
npm --prefix xiaowen/server ci
npm --prefix xiaowen run build
npm --prefix xiaowen start
```

Open the [console](http://127.0.0.1:8768), click “接入实机开始新对局” to connect and choose “仅提示不操作” for advice. Check the turn and cities before switching to manual or automatic play.

### Import game data and build a lesson library

1. **Import the encyclopedia.** After starting the console, check `CIV6_ADVISOR_WINDOWS_HOST` and `CIV6_INSTALL_DIR` in the root `.env`. Open another terminal at the repository root and run the command below.

   ```sh
   npm --prefix xiaowen/server run fetch-wiki -- --pull-remote
   ```

   The script fetches game databases and translations over SSH, writes entries to PostgreSQL and regenerates the [code catalog](./xiaowen/server/src/domain/civ6Catalog.generated.json). Check `live_note` for the source and `official_count` for the number extracted. If the remote files are unavailable, the script can fall back to cached data or bundled guides.
2. **Collect turn records.** Connect a match and play a few turns. Open “对局记录 → 回合查看” to inspect strategy choices, actions and game feedback.
3. **Follow lessons across games.** With `XIAOWEN_AUTO_LEARN=true`, review candidates and trial results in “复盘与学习 → 全局经验库”. A future turn can retrieve a lesson when its conditions match. See [how lessons are tested](#strategies-and-lessons).

<details>
<summary>Optional setup and troubleshooting</summary>

- **Stale turn.** Check SSH access, confirm the Mod is enabled and verify the location of `Lua.log`. Override detection with `CIV6_ADVISOR_LUA_LOG_PATH`.
- **Logs work but live inspection fails.** Run `get_game_control_status` and verify FireTuner, the loaded save and the Windows tuner port (4318 by default).
- **Model or separate evaluation coach.** See `XIAOWEN_MODEL_*` and `XIAOWEN_COACH_*` in [.env.example](./.env.example). Keep keys out of version control.

</details>

## Development and documentation

```sh
python3 -m unittest discover -s tests -v
npm --prefix xiaowen/server test
npm --prefix xiaowen run build
```

For development, run `npm --prefix xiaowen run dev:server` and `npm --prefix xiaowen run dev:web` in separate terminals. The default ports are 8768 and 5173.

[Architecture, ports and systemd](./docs/architecture.md) · [Execution reliability](./docs/xiaowen-architecture.md) · [Diplomacy blocker case study](./docs/development-log-diplomacy-blocker.md) · [Roadmap](./docs/xiaowen-vision.md)

## Community

Join the QQ group **文明6 AI平台交流** (Group ID: `1001204179`) to discuss setup, strategies, and live matches (mainly in Chinese).

<p align="left">
  <img src="./assets/readme/qq-group.jpg" alt="QQ Group: 文明6 AI平台交流 (ID: 1001204179)" width="260">
</p>

Code is available under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (source-available; excludes Anthropic, PBC and its systems). See [font licenses](./xiaowen/ASSETS.md). The ten screenshots show live Civilization VI gameplay and recorded console data. Each caption highlights the turn or a key metric. Click a screenshot to open the full-resolution PNG without the caption.
