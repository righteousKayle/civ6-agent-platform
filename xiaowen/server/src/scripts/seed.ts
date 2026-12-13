import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { ensureSchema, pool } from '../db.js'
import { CONFIG } from '../config.js'
import { CORE_MACRO_STRATEGIES } from '../learning/macroStrategies.js'
import { syncWikiKnowledge } from './fetchWiki.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../../..')

interface StrategySeed {
  id: string
  title: string
  category: string
  scope: string
  ruleset: string
  enabled: boolean
  priority: number
  trigger_condition: string
  steps: string[]
  abandon_condition: string
  description: string
  tags: string[]
  confidence: number
  source_kind: string
}

function loadFixtureStrategies(): StrategySeed[] {
  const result: StrategySeed[] = [
    {
      id: 'strat-iron-upgrade-first',
      title: '边城防线：有铁先升剑客再谈卖铁',
      category: 'defense',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 95,
      trigger_condition: 'T15–T70 回合，持有勇士且已解锁炼铁术，铁 >= 20 且金币 >= 110',
      steps: ['锁定 110 金币与 20 铁预留', '立即将边城勇士升级为剑客（+16 战力）', '升级结算后再评估出售多余铁矿'],
      abandon_condition: '铁库存 < 20、金币 < 110 或无勇士可升级时放弃',
      description: '在面临邻居压境或打开卖铁报价窗口时，优先锁住 20 铁与 110 金币完成勇士升级剑客，再评估是否出售剩余战略资源。',
      tags: ['防守', '升级', '铁资源', '交易纪律'],
      confidence: 0.94,
      source_kind: 'file',
    },
  ]

  const jsonPath = path.join(REPO_ROOT, 'fixtures/strategies/ironless_defense_pack.json')
  if (fs.existsSync(jsonPath)) {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as Array<{
      title: string
      summary: string
      role?: string
      triggers?: Array<{ text?: string }>
      steps?: Array<{ title?: string }>
      abandon_conditions?: Array<{ text?: string }>
      tags?: string[]
    }>
    raw.forEach((item, idx) => {
      result.push({
        id: `strat-fixture-${idx + 1}`,
        title: item.title,
        category: item.role || 'defense',
        scope: 'global',
        ruleset: 'RULESET_EXPANSION_2',
        enabled: true,
        priority: 85 - idx * 5,
        trigger_condition: (item.triggers || []).map((t) => t.text).filter(Boolean).join('；'),
        steps: (item.steps || []).map((s) => s.title || '').filter(Boolean),
        abandon_condition: (item.abandon_conditions || []).map((a) => a.text).filter(Boolean).join('；'),
        description: item.summary,
        tags: item.tags || [],
        confidence: 0.86 - idx * 0.04,
        source_kind: 'file',
      })
    })
  }

  const extras: StrategySeed[] = [
    {
      id: 'strat-early-delegation',
      title: '首遇 AI 当回合派遣代表团',
      category: 'diplomacy',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 82,
      trigger_condition: '初次遇见主要文明且国库金币 >= 25、外交姿态非谴责',
      steps: ['打开外交面板核对当前关系值', '花费 25 金币派遣代表团', '记录是否换取开放边界或友谊宣言机会'],
      abandon_condition: '处于交战状态或国库预留被边城紧急升级占满时跳过',
      description: '神级难度前期 AI 好感度极易滑向突袭战争，首回合派代表团可明显提升关系安全边际。',
      tags: ['外交', '代表团', '防早战'],
      confidence: 0.89,
      source_kind: 'manual',
    },
    {
      id: 'strat-eureka-60-switch',
      title: '尤里卡 60% 阈值防溢出切换',
      category: 'science',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 78,
      trigger_condition: '当前科技进度 >= 50%（中国）或 >= 60%，且 3 回合内可触发对应尤里卡',
      steps: ['检查建造者/击杀/区域建造进度', '临时切换研究目标至无尤里卡前置科技', '尤里卡触发后切回瞬间完成'],
      abandon_condition: '急需当前科技解锁救命兵种（如箭术、炼铁术）时不得延后',
      description: '避免科技点溢出浪费，充分利用中国 50% 尤里卡/鼓舞特性拉高前期科技速度。',
      tags: ['科技胜利', '尤里卡', '精细操作'],
      confidence: 0.91,
      source_kind: 'manual',
    },
    {
      id: 'strat-barbarian-camp-clear',
      title: '红点蛮族侦察兵截杀与清寨',
      category: 'defense',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 88,
      trigger_condition: '视野内出现蛮族侦察兵叹号或距城 6 格内刷出蛮族营地',
      steps: ['优先用近战/远程单位截断侦察兵回寨路线', '双单位夹击清理营地获取时代分与金币', '保持 1 名远程单位回防主城方向'],
      abandon_condition: '营地周边出现大量骑手且我方战力不足时先撤回高地守线',
      description: '防止蛮族侦察兵回营触发刷兵潮，是前期保开发节奏与拿时代分的关键习惯。',
      tags: ['蛮族', '时代分', '侦察'],
      confidence: 0.9,
      source_kind: 'oral',
    },
    {
      id: 'strat-sell-dup-luxury',
      title: '冗余奢侈品及时换回合金币',
      category: 'economy',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 74,
      trigger_condition: '同种奢侈品资源 >= 2 份且存在友善或中立文明有现金流',
      steps: ['确认保留至少 1 份保证宜居度', '对比多家 AI 回合金/现钞报价', '优先换取固定回合金或立即可用现钞'],
      abandon_condition: '所有邻居处于交战或敌对低价压榨时暂缓出售',
      description: '第 2 份同类奢侈品不增加宜居度，尽早变现能显著加快开拓者/建造者买买买节奏。',
      tags: ['经济', '奢侈品', '交易'],
      confidence: 0.88,
      source_kind: 'manual',
    },
    {
      id: 'strat-settler-escort',
      title: '开拓者出门必须带近战或侦察护航',
      category: 'expansion',
      scope: 'global',
      ruleset: 'RULESET_EXPANSION_2',
      enabled: true,
      priority: 92,
      trigger_condition: '地图存在未清理蛮族或邻近文明有游荡部队时派出开拓者',
      steps: ['将护航单位与开拓者编队或同格掩护', '优先走丘陵/森林视野高地', '避免裸奔跨河进入战争迷雾'],
      abandon_condition: '首都内环安全且周围视野全开时可单走 1 回合',
      description: '神级对局丢一个开拓者几乎直接崩盘，硬性护航可杜绝低级失误。',
      tags: ['拓城', '护航', '风险控制'],
      confidence: 0.96,
      source_kind: 'manual',
    },
  ]

  return [...result, ...extras, ...CORE_MACRO_STRATEGIES]
}

function readRealSqliteSummary(): {
  realMatchTitle: string
  invocations: Array<{
    invocation_id: string
    turn: number
    latency_ms: number
    response_preview: string
    parsed_json: string
  }>
} {
  const dbPath = CONFIG.advisorDbPath
  if (!fs.existsSync(dbPath)) {
    return { realMatchTitle: '西安 · 风云变幻实机同步局', invocations: [] }
  }
  try {
    const out = execFileSync(
      'python3',
      [
        '-c',
        `
import sqlite3, json
conn = sqlite3.connect(${JSON.stringify(dbPath)})
m = conn.execute("SELECT title FROM game_match LIMIT 1").fetchone()
invs = [
  {"invocation_id": r[0], "turn": r[1] or 41, "latency_ms": int(r[2] or 0), "response_preview": r[3] or "", "parsed_json": r[4] or "{}"}
  for r in conn.execute("SELECT invocation_id, turn, latency_ms, response_preview, parsed_json FROM model_invocation ORDER BY created_at DESC LIMIT 6")
]
print(json.dumps({"realMatchTitle": m[0] if m else "西安 · 风云变幻实机同步局", "invocations": invs}, ensure_ascii=False))
        `,
      ],
      { encoding: 'utf-8', timeout: 5000 }
    )
    return JSON.parse(out.trim())
  } catch {
    return { realMatchTitle: '西安 · 风云变幻实机同步局', invocations: [] }
  }
}

async function seedMatchesAndTurns(realMeta: ReturnType<typeof readRealSqliteSummary>): Promise<void> {
  const matches = [
    {
      id: 'match-xian-live',
      title: `西安守卫战 · ${realMeta.realMatchTitle}`,
      leader: '秦始皇',
      civilization: '中国',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '神级',
      game_speed: '标准',
      map_type: '盘古大陆',
      status: 'ongoing',
      result: '',
      current_turn: 42,
      host_name: CONFIG.defaultGameHost,
      external_match_id: 'match-1',
      started_at: '2026-12-05T18:37:00Z',
      updated_at: '2026-12-06T01:35:00Z',
      ended_at: null,
      config: {
        load_all_strategies: true,
        disabled_strategy_ids: [],
        victory_goal: '科技胜利',
        intent_style: '防守反击 · 稳步攀科',
        style_tags: ['边城优先防御', '50%尤里卡卡进度', '不主动挑起早战'],
        hard_constraints: ['铁库存未完成剑客升级前不卖至 20 以下', '开拓者不得无护航进入迷雾'],
        thinking_intensity: 'deep',
        thinking_scope: ['tactical', 'economy', 'diplomacy', 'grand_strategy'],
        action_mode: 'manual',
      },
    },
    {
      id: 'match-korea-campus',
      title: '庆州书院高速攀科局',
      leader: '善德女王',
      civilization: '韩国',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '神级',
      game_speed: '标准',
      map_type: '七大洋',
      status: 'ongoing',
      result: '',
      current_turn: 68,
      host_name: CONFIG.defaultGameHost,
      external_match_id: 'match-korea-02',
      started_at: '2026-12-04T11:20:00Z',
      updated_at: '2026-12-05T14:10:00Z',
      ended_at: null,
      config: {
        load_all_strategies: true,
        disabled_strategy_ids: ['strat-sell-dup-luxury'],
        victory_goal: '科技胜利',
        intent_style: '极致种田 · 学院爆发',
        style_tags: ['丘陵书院布局', '老马砍树加速', '城邦使者全抢科技'],
        hard_constraints: ['保留 180 金随时买建造者', '不主动宣战'],
        thinking_intensity: 'standard',
        thinking_scope: ['tactical', 'economy', 'grand_strategy'],
        action_mode: 'advise_only',
      },
    },
    {
      id: 'match-germany-science-win',
      title: '亚琛双工锤爆科技胜利',
      leader: '腓特烈一世',
      civilization: '德国',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '神级',
      game_speed: '标准',
      map_type: '盘古大陆',
      status: 'completed',
      result: 'T224 科技胜利',
      current_turn: 224,
      host_name: CONFIG.defaultGameHost,
      external_match_id: 'match-ger-199',
      started_at: '2026-11-28T09:00:00Z',
      updated_at: '2026-11-30T22:45:00Z',
      ended_at: '2026-11-30T22:45:00Z',
      config: {
        load_all_strategies: true,
        disabled_strategy_ids: [],
        victory_goal: '科技胜利',
        intent_style: '工业核心 · 几何辐射',
        style_tags: ['水渠堤坝三角工业区', '鲁尔山谷必抢', '大工程师全收'],
        hard_constraints: ['确保主城能源与电力充足'],
        thinking_intensity: 'deep',
        thinking_scope: ['tactical', 'economy', 'diplomacy', 'grand_strategy'],
        action_mode: 'manual',
      },
    },
    {
      id: 'match-rome-early-rush',
      title: '罗马军团古典征服归档',
      leader: '图拉真',
      civilization: '罗马',
      ruleset: 'RULESET_EXPANSION_2',
      difficulty: '不朽',
      game_speed: '标准',
      map_type: '内海',
      status: 'completed',
      result: 'T148 征服胜利',
      current_turn: 148,
      host_name: CONFIG.defaultGameHost,
      external_match_id: 'match-rom-088',
      started_at: '2026-11-20T14:00:00Z',
      updated_at: '2026-11-22T20:10:00Z',
      ended_at: '2026-11-22T20:10:00Z',
      config: {
        load_all_strategies: true,
        disabled_strategy_ids: ['strat-eureka-60-switch'],
        victory_goal: '征服胜利',
        intent_style: '铁剑军团一波流',
        style_tags: ['寡头政体+4力', '黑叔叔大将军', '随军总督稳忠诚'],
        hard_constraints: ['保持至少 2 门攻城支援随行'],
        thinking_intensity: 'standard',
        thinking_scope: ['tactical', 'economy', 'diplomacy'],
        action_mode: 'auto',
      },
    },
  ]

  for (const m of matches) {
    await pool.query(
      `INSERT INTO matches (
         id, title, leader, civilization, ruleset, difficulty, game_speed, map_type,
         status, result, current_turn, host_name, external_match_id, started_at, updated_at, ended_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         status = EXCLUDED.status,
         result = EXCLUDED.result,
         current_turn = EXCLUDED.current_turn,
         updated_at = EXCLUDED.updated_at`,
      [
        m.id,
        m.title,
        m.leader,
        m.civilization,
        m.ruleset,
        m.difficulty,
        m.game_speed,
        m.map_type,
        m.status,
        m.result,
        m.current_turn,
        m.host_name,
        m.external_match_id,
        m.started_at,
        m.updated_at,
        m.ended_at,
      ]
    )

    await pool.query(
      `INSERT INTO match_configs (
         match_id, load_all_strategies, disabled_strategy_ids, victory_goal, intent_style,
         style_tags, hard_constraints, thinking_intensity, thinking_scope, action_mode
       ) VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10)
       ON CONFLICT (match_id) DO NOTHING`,
      [
        m.id,
        m.config.load_all_strategies,
        JSON.stringify(m.config.disabled_strategy_ids),
        m.config.victory_goal,
        m.config.intent_style,
        JSON.stringify(m.config.style_tags),
        JSON.stringify(m.config.hard_constraints),
        m.config.thinking_intensity,
        JSON.stringify(m.config.thinking_scope),
        m.config.action_mode,
      ]
    )
  }

  // Detailed multi-turn dataset for match-xian-live (T39..T42)
  const xianTurns = [
    {
      turn_number: 39,
      status: 'settled',
      summary: '首都西安转产粮仓；侦察兵探明东南蛮族寨，边城勇士回撤高地待命',
      action_mode_used: 'manual',
      thinking_duration_ms: 21400,
      hostile_alert_level: 'watch',
      resources: {
        gold: 138,
        gold_per_turn: 9.4,
        science_per_turn: 11.2,
        culture_per_turn: 6.8,
        faith_per_turn: 2.0,
        strategic: { iron: 16, iron_per_turn: 2, horses: 8, horses_per_turn: 0 },
        current_tech: '炼铁术（剩余 1 回合）',
        current_civic: '政治哲学（剩余 5 回合）',
        government: '酋邦制',
        era_score: '26 / 24（已达黄金线）',
      },
      units: [
        { id: 327682, name: '第 1 勇士', type: '勇士', category: 'melee', x: 20, y: 30, hp: 92, max_hp: 100, mp: 2, max_mp: 2, status: '就绪', territory: '友方领土' },
        { id: 262144, name: '第 1 侦察兵', type: '侦察兵', category: 'recon', x: 21, y: 28, hp: 78, max_hp: 100, mp: 3, max_mp: 3, status: '可移动', territory: '中立荒野' },
        { id: 131073, name: '第 1 弓箭手', type: '弓箭手', category: 'ranged', x: 25, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '驻守', territory: '西安市中心' },
      ],
      cities: [
        { id: 65536, name: '西安', is_capital: true, population: 4, production_item: '粮仓', turns_left: 5, food: 8.5, production: 10.2, science: 6.4, gold: 5.0, loyalty: 100, defense: 26 },
        { id: 65537, name: '洛阳', is_capital: false, population: 2, production_item: '纪念碑', turns_left: 7, food: 4.2, production: 5.1, science: 2.8, gold: 2.4, loyalty: 100, defense: 18 },
      ],
      factions: {
        hostile: [
          { name: '东南蛮族部落', kind: '蛮族', relation: '敌对', threat: '中', distance: '4 格（(23,27)）', units_spotted: ['蛮族枪兵 ×1', '蛮族侦察兵 ×1'], note: '侦察兵已发现洛阳外围，需截杀防刷兵' },
        ],
        neutral: [
          { name: '马其顿 · 亚历山大', kind: '主要文明', relation: '中立（+2）', attitude: '试探开价中', distance: '9 格', note: '本回合尚未出现正式交易窗口' },
          { name: '日内瓦', kind: '科技城邦', relation: '已结识（2 使者）', suzerain: '暂无', bonus: '首都 +1 科技，一级建筑 +2 科技' },
        ],
      },
      plans: [
        { id: 'plan-1', title: '边城钢铁防线升级', status: 'in_progress', progress: '1/3', reservation: '预留 110 金币 + 20 铁', next_step: '等下回合炼铁术解锁且铁达 20 后升级第 1 勇士' },
        { id: 'plan-2', title: '洛阳文化边界扩张', status: 'in_progress', progress: '2/3', reservation: '无', next_step: '完成纪念碑后拍下学院地基' },
      ],
      thinking_chain: [
        { id: 's1', role: 'system', title: '回合 T39 局势同步完成', timestamp: '01:12:04', content: '检测到加载会话 5:23197，第 39 回合快照校验通过（3 单位 · 2 城市 · 16 铁 · 138 金币）。' },
        { id: 't1', role: 'thought', title: 'Thought for 6.4s · 评估下回合炼铁术与铁库存', duration_ms: 6400, content: '炼铁术还差 1 回合完成，当前铁库存 16（+2/回合），需等到 T41 铁达 20 才能执行勇士升级剑客（消耗 20 铁 + 110 金）。本回合重点是截杀东南蛮族侦察兵并保留至少 110 金币。' },
        { id: 'tc1', role: 'tool_call', tool_name: 'inspect_shared_ledger', status: 'ok', summary: '查询 5 维共享账本：可用金币 138（已预留 110），可用铁 16（预留 20 目标）', payload: { gold: 138, gold_reserved: 110, iron: 16, iron_target: 20 } },
        { id: 'sm1', role: 'strategy_match', strategy_id: 'strat-barbarian-camp-clear', strategy_title: '红点蛮族侦察兵截杀与清寨', verdict: '命中', reason: '在 (22,28) 发现带叹号蛮族侦察兵，侦察兵可前压卡位。' },
        { id: 'd1', role: 'decision', title: '生成 3 个单位最终操作建议', content: '侦察兵前压卡住丘陵视野，勇士回撤友方高地等升级，弓箭手继续城防驻守。' },
      ],
      unit_final_actions: [
        { unit_id: 262144, unit_name: '第 1 侦察兵', unit_type: '侦察兵', coords: '(21, 28)', action_code: 'move_unit', action_label: '移动卡位至 (21, 30)', target: '坐标 (21, 30) 丘陵森林', execution_status: 'executed', urgency: 'high', reason: '封锁蛮族侦察兵回寨视角并安全贴近友方防线' },
        { unit_id: 327682, unit_name: '第 1 勇士', unit_type: '勇士', coords: '(20, 30)', action_code: 'fortify_unit', action_label: '高地驻防回血', target: '当前地块 (20, 30)', execution_status: 'executed', urgency: 'medium', reason: '回复血量至满编，等待 T41 铁库存满 20 升级剑客' },
        { unit_id: 131073, unit_name: '第 1 弓箭手', unit_type: '弓箭手', coords: '(25, 21)', action_code: 'skip_unit', action_label: '城市驻守待命', target: '西安城心', execution_status: 'executed', urgency: 'low', reason: '西安周边暂无敌军进入 2 格射程，保持驻守警戒' },
      ],
    },
    {
      turn_number: 40,
      status: 'settled',
      summary: '炼铁术研发完成；亚历山大开出买铁报价（未成交），小文拦截防卖空并保持升级预留',
      action_mode_used: 'manual',
      thinking_duration_ms: 32800,
      hostile_alert_level: 'elevated',
      resources: {
        gold: 148,
        gold_per_turn: 10.1,
        science_per_turn: 11.8,
        culture_per_turn: 7.0,
        faith_per_turn: 2.0,
        strategic: { iron: 18, iron_per_turn: 2, horses: 8, horses_per_turn: 0 },
        current_tech: '砌砖（剩余 4 回合）',
        current_civic: '政治哲学（剩余 4 回合）',
        government: '酋邦制',
        era_score: '27 / 24（稳固黄金）',
      },
      units: [
        { id: 327682, name: '第 1 勇士', type: '勇士', category: 'melee', x: 20, y: 31, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '满血待升级', territory: '友方领土' },
        { id: 262144, name: '第 1 侦察兵', type: '侦察兵', category: 'recon', x: 21, y: 30, hp: 85, max_hp: 100, mp: 3, max_mp: 3, status: '可移动', territory: '友方领土' },
        { id: 131073, name: '第 1 弓箭手', type: '弓箭手', category: 'ranged', x: 25, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '驻守', territory: '西安市中心' },
      ],
      cities: [
        { id: 65536, name: '西安', is_capital: true, population: 4, production_item: '粮仓', turns_left: 4, food: 8.5, production: 10.2, science: 6.4, gold: 5.0, loyalty: 100, defense: 26 },
        { id: 65537, name: '洛阳', is_capital: false, population: 2, production_item: '纪念碑', turns_left: 6, food: 4.2, production: 5.1, science: 2.8, gold: 2.4, loyalty: 100, defense: 18 },
      ],
      factions: {
        hostile: [
          { name: '东南蛮族部落', kind: '蛮族', relation: '敌对', threat: '高', distance: '3 格（(23,29)）', units_spotted: ['蛮族枪兵 ×1', '蛮族投石兵 ×1', '蛮族勇士 ×1'], note: '发现 3 支敌对单位向西安东南丘陵压近' },
        ],
        neutral: [
          { name: '马其顿 · 亚历山大', kind: '主要文明', relation: '警戒（-4）', attitude: '提出未成交报价：用 95 金收购我方 18 铁', distance: '8 格', note: '报价窗口打开中——若成交将导致铁归零，无法升剑客' },
          { name: '日内瓦', kind: '科技城邦', relation: '已结识（2 使者）', suzerain: '暂无', bonus: '首都 +1 科技' },
        ],
      },
      plans: [
        { id: 'plan-1', title: '边城钢铁防线升级', status: 'in_progress', progress: '2/3', reservation: '严禁卖铁！预留 110 金 + 下回合 20 铁', next_step: '拒绝亚历山大买铁报价，T41 立刻升级剑客' },
      ],
      thinking_chain: [
        { id: 's1', role: 'system', title: '回合 T40 局势与外交报价事件触发', timestamp: '01:18:19', content: '检测到亚历山大提出外交报价：求购 18 铁换取 95 现钞（未成交状态，库存未扣除）。' },
        { id: 't1', role: 'thought', title: 'Thought for 14.2s · 对比“先卖铁”与“保留升级剑客”两条路径', duration_ms: 14200, content: '炼铁术刚刚解锁，当前铁=18（下回合自动+2达到20），金币=148（已足 110）。如果现在接受亚历山大的 95 金买铁报价，铁库存将清零，至少延误 10 回合才能凑齐下一批 20 铁；且东南蛮族已有 3 支战斗单位接近，必须保住剑客升级窗口。' },
        { id: 'tc1', role: 'tool_call', tool_name: 'simulate_trade_impact', status: 'warning', summary: '模拟成交后果：铁 18→0，剑客升级前置条件【失败】；替代方案仅能 240 金买弓箭手（当前金币仅 148+95=243 勉强够但浪费 16 点近战战力）', payload: { if_sell_iron: { iron_after: 0, can_upgrade_swordsman: false }, if_keep_iron: { next_turn_iron: 20, can_upgrade_swordsman: true } } },
        { id: 'sm1', role: 'strategy_match', strategy_id: 'strat-iron-upgrade-first', strategy_title: '边城防线：有铁先升剑客再谈卖铁', verdict: '强制命中（优先级 95）', reason: '直接匹配当前“未成交卖铁报价 + 即将满 20 铁 + 硬约束不卖铁至 20 以下”。' },
        { id: 'd1', role: 'decision', title: '拒绝买铁报价，调动部队迎敌构筑防线', content: '保持第 1 勇士在友方境内 (20,31) 准备下回合秒升剑客；弓箭手移往东南林地准备集火。' },
      ],
      unit_final_actions: [
        { unit_id: 327682, unit_name: '第 1 勇士', unit_type: '勇士', coords: '(20, 31)', action_code: 'fortify_until_heal', action_label: '原格警戒待升级', target: '友方领土 (20, 31)', execution_status: 'executed', urgency: 'high', reason: '留在友方领土内，确保下回合铁满 20 时 0 移动损耗直接升级剑客' },
        { unit_id: 131073, unit_name: '第 1 弓箭手', unit_type: '弓箭手', coords: '(25, 21)', action_code: 'move_unit', action_label: '前出支援 (23, 24)', target: '坐标 (23, 24) 森林', execution_status: 'executed', urgency: 'high', reason: '缩短与东南蛮族交战距离，建立两格远程交叉火力' },
        { unit_id: 262144, unit_name: '第 1 侦察兵', unit_type: '侦察兵', coords: '(21, 30)', action_code: 'alert_unit', action_label: '高地开图监视', target: '坐标 (21, 30)', execution_status: 'executed', urgency: 'medium', reason: '持续提供马其顿与蛮族动向视野，不冒险出击' },
      ],
    },
    {
      turn_number: 41,
      status: 'settled',
      summary: '实机同步回合：铁达 20 锁定剑客升级线，处理阻塞单位跳过（inv-51）与回合结束评估（inv-52）',
      action_mode_used: 'auto',
      thinking_duration_ms: 45323,
      hostile_alert_level: 'high',
      resources: {
        gold: 158,
        gold_per_turn: 10.1,
        science_per_turn: 12.0,
        culture_per_turn: 7.0,
        faith_per_turn: 2.0,
        strategic: { iron: 20, iron_per_turn: 2, horses: 8, horses_per_turn: 0 },
        current_tech: '砌砖（剩余 3 回合）',
        current_civic: '政治哲学（剩余 3 回合）',
        government: '酋邦制',
        era_score: '27 / 24（稳固黄金）',
      },
      units: [
        { id: 327682, name: '第 1 勇士', type: '勇士', category: 'melee', x: 20, y: 31, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '可升级剑客', territory: '友方领土' },
        { id: 262144, name: '第 1 侦察兵', type: '侦察兵', category: 'recon', x: 21, y: 30, hp: 85, max_hp: 100, mp: 3, max_mp: 3, status: '已完成警戒', territory: '友方领土' },
        { id: 131073, name: '第 1 弓箭手', type: '弓箭手', category: 'ranged', x: 25, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '待命', territory: '西安市中心' },
      ],
      cities: [
        { id: 65536, name: '西安', is_capital: true, population: 4, production_item: '粮仓', turns_left: 3, food: 8.5, production: 10.2, science: 6.4, gold: 5.0, loyalty: 100, defense: 26 },
        { id: 65537, name: '洛阳', is_capital: false, population: 2, production_item: '纪念碑', turns_left: 5, food: 4.2, production: 5.1, science: 2.8, gold: 2.4, loyalty: 100, defense: 18 },
      ],
      factions: {
        hostile: [
          { name: '东南蛮族部落', kind: '蛮族', relation: '敌对', threat: '高', distance: '2 格（(22,29)）', units_spotted: ['蛮族枪兵 ×1', '蛮族投石兵 ×1', '蛮族勇士 ×1'], note: '当前场上观测到 3 个敌对单位（实机日志 hostiles: 3）' },
        ],
        neutral: [
          { name: '马其顿 · 亚历山大', kind: '主要文明', relation: '警戒（-4）', attitude: '边境集结 1 支伙友骑兵', distance: '7 格', note: '暂未宣战，保持边界监视' },
          { name: '日内瓦', kind: '科技城邦', relation: '已结识（2 使者）', suzerain: '暂无', bonus: '首都 +1 科技' },
        ],
      },
      plans: [
        { id: 'plan-1', title: '边城钢铁防线升级', status: 'in_progress', progress: '2/3', reservation: '110 金币 + 20 铁已就绪', next_step: '执行升级剑客或先处理阻塞跳过后在 T42 接战' },
      ],
      thinking_chain: [
        { id: 's1', role: 'system', title: '实机自动推理触发（Session 5:23197 · T41）', timestamp: '05:48:09', content: 'blocker: ENDTURN_BLOCKING_UNITS · hostiles: 3 · defensive_shots: 0 · 模型：iq3_xxs-256k（inv-51 / inv-52）' },
        { id: 't1', role: 'thought', title: 'Thought for 45.3s · 核对阻塞单位与可执行攻击选项', duration_ms: 45323, content: '检测到当前存在 3 个敌对目标但均在森林掩护或未进入立即必杀窗口；单位 327682（第 1 勇士）处于回合结束阻塞队列，需先执行 skip_unit 解除阻塞并核对是否有其他城市生产或外交交互阻塞。' },
        { id: 'tc1', role: 'tool_call', tool_name: 'precheck_game_action', status: 'ok', summary: '预检 skip_unit(unit_id=327682) 通过；随后检查 NO_ENDTURN_BLOCKING 确认城市生产与外交无阻塞（inv-52）', payload: { invocation_id: 'inv-51', action: 'skip_unit', unit_id: 327682, elapsed_ms: 45358 } },
        { id: 'sm1', role: 'strategy_match', strategy_id: 'strat-iron-upgrade-first', strategy_title: '边城防线：有铁先升剑客再谈卖铁', verdict: '条件满足', reason: '铁已满 20 且金币 158 >= 110，保留升级权限等待玩家或下回合确认执行。' },
        { id: 'd1', role: 'decision', title: '执行跳过阻塞单位并尝试结束回合（实机 settled）', content: 'inv-51 已结算目标单位状态；inv-52 在推理期间捕获游戏状态进入 T42，自动切换至暂停态等待指令。' },
      ],
      unit_final_actions: [
        { unit_id: 327682, unit_name: '第 1 勇士', unit_type: '勇士', coords: '(20, 31)', action_code: 'skip_unit', action_label: '跳过阻塞（待升级剑客）', target: '单位 ID 327682 · (20, 31)', execution_status: 'executed', urgency: 'high', reason: '实机 inv-51 已执行结算：当前回合阻塞单位先跳过以推进校验队列' },
        { unit_id: 262144, unit_name: '第 1 侦察兵', unit_type: '侦察兵', coords: '(21, 30)', action_code: 'hold_position', action_label: '原地维持视野', target: '坐标 (21, 30)', execution_status: 'executed', urgency: 'low', reason: '保持森林视野警戒，无阻塞' },
        { unit_id: 131073, unit_name: '第 1 弓箭手', unit_type: '弓箭手', coords: '(25, 21)', action_code: 'hold_position', action_label: '城防待命', target: '西安 (25, 21)', execution_status: 'executed', urgency: 'low', reason: '暂无可安全射击目标，守城待命' },
      ],
    },
    {
      turn_number: 42,
      status: 'pending_review',
      summary: '当前最新回合：铁=22、金币=168，建议立刻将勇士升级为 36 战力剑客并集火清理近点蛮族',
      action_mode_used: 'manual',
      thinking_duration_ms: 18900,
      hostile_alert_level: 'high',
      resources: {
        gold: 168,
        gold_per_turn: 10.6,
        science_per_turn: 12.4,
        culture_per_turn: 7.2,
        faith_per_turn: 2.0,
        strategic: { iron: 22, iron_per_turn: 2, horses: 8, horses_per_turn: 0 },
        current_tech: '砌砖（剩余 2 回合）',
        current_civic: '政治哲学（剩余 2 回合）',
        government: '酋邦制',
        era_score: '27 / 24（稳固黄金）',
      },
      units: [
        { id: 327682, name: '第 1 勇士', type: '勇士', category: 'melee', x: 20, y: 31, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '强烈建议升级剑客', territory: '友方领土' },
        { id: 262144, name: '第 1 侦察兵', type: '侦察兵', category: 'recon', x: 21, y: 30, hp: 85, max_hp: 100, mp: 3, max_mp: 3, status: '可移动', territory: '友方领土' },
        { id: 131073, name: '第 1 弓箭手', type: '弓箭手', category: 'ranged', x: 25, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '可射击', territory: '西安市中心' },
      ],
      cities: [
        { id: 65536, name: '西安', is_capital: true, population: 4, production_item: '粮仓', turns_left: 2, food: 8.5, production: 10.2, science: 6.4, gold: 5.0, loyalty: 100, defense: 26 },
        { id: 65537, name: '洛阳', is_capital: false, population: 2, production_item: '纪念碑', turns_left: 4, food: 4.2, production: 5.1, science: 2.8, gold: 2.4, loyalty: 100, defense: 18 },
      ],
      factions: {
        hostile: [
          { name: '东南蛮族部落', kind: '蛮族', relation: '敌对', threat: '高', distance: '1–2 格（(22,30)）', units_spotted: ['蛮族勇士 ×1（血量 75）', '蛮族投石兵 ×1（血量 100）', '蛮族枪兵 ×1（后排）'], note: '蛮族勇士贴近边城防线，升级剑客后可形成绝对战力压制' },
        ],
        neutral: [
          { name: '马其顿 · 亚历山大', kind: '主要文明', relation: '警戒（-5）', attitude: '仍未宣战，边境伙友骑兵观望中', distance: '6 格', note: '升级剑客提升总军力评估可有效震慑马其顿' },
          { name: '日内瓦', kind: '科技城邦', relation: '已结识（2 使者）', suzerain: '暂无', bonus: '任务：建造 1 个学院（再送 +1 使者）' },
        ],
      },
      plans: [
        { id: 'plan-1', title: '边城钢铁防线升级', status: 'ready_to_complete', progress: '3/3', reservation: '消耗 110 金币 + 20 铁，剩余 58 金 + 2 铁', next_step: '完成勇士升级剑客，下回合清缴蛮族营地' },
        { id: 'plan-3', title: '政治哲学切换古典共和', status: 'pending', progress: '0/2', reservation: '2 回合后政体解锁', next_step: '切入殖民 + 城市规划卡暴铺 3 城' },
      ],
      thinking_chain: [
        { id: 's1', role: 'system', title: '回合 T42 实时规划启动（手动确认模式）', timestamp: '01:35:04', content: '当前对局策略加载：全部启用（7/7）；思考强度：深度；思考范围：战术微操 / 经济发育 / 外交博弈 / 宏观规划。' },
        { id: 't1', role: 'thought', title: 'Thought for 9.1s · 评估升级收益与敌我战力对比', duration_ms: 9100, content: '1) 第 1 勇士 (20,31) 位于友方领土且满血满行动点，当前铁=22 >= 20、金币=168 >= 110，满足升级剑客全部硬性条件。\n2) 升级后战力从 20 跃升至 36，同时拉高我方总体军力评分，对距边界仅 6 格的马其顿形成直接威慑。\n3) 升级不消耗全部回合金，剩余 58 金（+10.6/回合）可在 2 回合内继续稳健运营。' },
        { id: 'tc1', role: 'tool_call', tool_name: 'check_upgrade_eligibility', status: 'ok', summary: '单位 327682 可升级为剑客（消耗 110 金 + 20 铁，战力 20→36），前置检查通过', payload: { unit_id: 327682, to_unit: 'UNIT_SWORDSMAN', gold_cost: 110, iron_cost: 20, combat_delta: '+16' } },
        { id: 'tc2', role: 'tool_call', tool_name: 'scan_hostile_threats', status: 'warning', summary: '发现 (22,30) 蛮族勇士与 (23,29) 蛮族投石兵形成双线夹击威胁', payload: { hostiles_within_3_tiles: 2, recommended_target: '(22,30) 蛮族勇士' } },
        { id: 'sm1', role: 'strategy_match', strategy_id: 'strat-iron-upgrade-first', strategy_title: '边城防线：有铁先升剑客再谈卖铁', verdict: '执行阶段', reason: '所有前置满足，立即产出“升级剑客”高优行动卡。' },
        { id: 'd1', role: 'decision', title: '输出 T42 全部 3 个单位的最终推荐动作', content: '请玩家在游戏内先升剑客（或通过手动授权按钮执行），再用弓箭手与侦察兵协同封锁丘陵。' },
      ],
      unit_final_actions: [
        { unit_id: 327682, unit_name: '第 1 勇士', unit_type: '勇士', coords: '(20, 31)', action_code: 'upgrade_unit', action_label: '立即升级为剑客（战力 20 → 36）', target: '消耗 110 金币 + 20 铁 · 原地升级', execution_status: 'awaiting_confirm', urgency: 'critical', reason: '提升 16 点近战战力稳固边城防线，同时威慑马其顿边境骑兵' },
        { unit_id: 131073, unit_name: '第 1 弓箭手', unit_type: '弓箭手', coords: '(25, 21)', action_code: 'move_and_shoot', action_label: '前移至 (24, 23) 压制蛮族投石兵', target: '目标 (23, 29) 方向防线', execution_status: 'awaiting_confirm', urgency: 'high', reason: '提前抢占河流对岸丘陵高地，下回合与剑客形成夹击射程' },
        { unit_id: 262144, unit_name: '第 1 侦察兵', unit_type: '侦察兵', coords: '(21, 30)', action_code: 'flank_support', action_label: '向 (22, 29) 侧翼提供夹击加成', target: '紧贴 (22, 30) 蛮族勇士侧翼', execution_status: 'awaiting_confirm', urgency: 'medium', reason: '利用侦察兵高机动提供侧翼支持并卡住敌军退路，避免孤军冒进' },
      ],
    },
  ]

  for (const t of xianTurns) {
    await pool.query(
      `INSERT INTO match_turns (
         match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
         unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
         factions_json, plans_json, thinking_chain_json, unit_final_actions_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb)
       ON CONFLICT (match_id, turn_number) DO UPDATE SET
         status = EXCLUDED.status,
         summary = EXCLUDED.summary,
         resources_json = EXCLUDED.resources_json,
         units_json = EXCLUDED.units_json,
         cities_json = EXCLUDED.cities_json,
         factions_json = EXCLUDED.factions_json,
         plans_json = EXCLUDED.plans_json,
         thinking_chain_json = EXCLUDED.thinking_chain_json,
         unit_final_actions_json = EXCLUDED.unit_final_actions_json`,
      [
        'match-xian-live',
        t.turn_number,
        t.status,
        t.summary,
        t.action_mode_used,
        t.thinking_duration_ms,
        t.unit_final_actions.length,
        t.hostile_alert_level,
        JSON.stringify(t.resources),
        JSON.stringify(t.units),
        JSON.stringify(t.cities),
        JSON.stringify(t.factions),
        JSON.stringify(t.plans),
        JSON.stringify(t.thinking_chain),
        JSON.stringify(t.unit_final_actions),
      ]
    )
  }

  // Sample turns for Korea & Germany matches so every match in the list is interactive
  const extraTurns = [
    {
      match_id: 'match-korea-campus',
      turn_number: 67,
      summary: '庆州完成 +4 书院图书馆；建造者砍伐 2 处雨林加速光州开拓者',
      action_mode_used: 'advise_only',
      thinking_duration_ms: 14200,
      hostile_alert_level: 'none',
      resources: { gold: 245, gold_per_turn: 18.5, science_per_turn: 34.2, culture_per_turn: 14.8, faith_per_turn: 6.0, strategic: { iron: 12, iron_per_turn: 1, horses: 14, horses_per_turn: 2 }, current_tech: '学徒（剩余 2 回合）', current_civic: '封建主义（剩余 4 回合）', government: '古典共和', era_score: '52 / 48' },
      units: [
        { id: 9001, name: '第 2 建造者', type: '建造者', category: 'civilian', x: 14, y: 19, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '剩余 2 次劳力', territory: '庆州' },
        { id: 9002, name: '第 1 弩手', type: '弩手', category: 'ranged', x: 17, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '警戒', territory: '边境丘陵' },
      ],
      cities: [
        { id: 8001, name: '庆州', is_capital: true, population: 7, production_item: '大学', turns_left: 6, food: 12.0, production: 16.5, science: 18.4, gold: 8.2, loyalty: 100, defense: 35 },
        { id: 8002, name: '光州', is_capital: false, population: 4, production_item: '开拓者', turns_left: 2, food: 7.4, production: 11.2, science: 9.8, gold: 4.5, loyalty: 100, defense: 28 },
      ],
      factions: {
        hostile: [],
        neutral: [
          { name: '日本 · 北条时宗', kind: '主要文明', relation: '宣布友谊', attitude: '已签开放边界', distance: '10 格', note: '安全邻邦，可安心全速攀科' },
          { name: '博洛尼亚', kind: '科技城邦', relation: '宗主国（4 使者）', suzerain: '韩国（我方）', bonus: '所有拥有建筑的区域 +1 对应伟人点' },
        ],
      },
      plans: [{ id: 'p-k1', title: '封建主义农奴制爆建造者', status: 'in_progress', progress: '2/4', reservation: '预留 220 金币待买市场', next_step: '4 回合后插卡同步出 3 名建造者' }],
      thinking_chain: [
        { id: 'ks1', role: 'system', title: 'T67 仅提示模式分析完成', timestamp: '14:02:11', content: '当前配置为「仅提示不操作」，小文生成建议卡片供参考。' },
        { id: 'kt1', role: 'thought', title: 'Thought for 7.2s · 评估老马砍树与大学节奏', duration_ms: 7200, content: '庆州老马已就位，本回合砍树可直接推动开拓者提前 2 回合落地，同时不会影响学徒尤里卡触发。' },
        { id: 'kd1', role: 'decision', title: '推荐建造者移往雨林地块执行收获', content: '全境无敌对威胁，安心推进种田节奏。' },
      ],
      unit_final_actions: [
        { unit_id: 9001, unit_name: '第 2 建造者', unit_type: '建造者', coords: '(14, 19)', action_code: 'harvest_feature', action_label: '收获雨林加速开拓者', target: '光州 (15, 19) 雨林', execution_status: 'advised_only', urgency: 'high', reason: '配合总督马格努斯 +50% 收获加成，立即完成开拓者' },
        { unit_id: 9002, unit_name: '第 1 弩手', unit_type: '弩手', coords: '(17, 21)', action_code: 'alert_unit', action_label: '原地警戒', target: '边境丘陵 (17, 21)', execution_status: 'advised_only', urgency: 'low', reason: '持续覆盖东方开图视野' },
      ],
    },
    {
      match_id: 'match-korea-campus',
      turn_number: 68,
      summary: '光州开拓者顺利落地出发；科研产出突破 38/回合，进入工业区前置筹备',
      action_mode_used: 'advise_only',
      thinking_duration_ms: 15600,
      hostile_alert_level: 'none',
      resources: { gold: 263, gold_per_turn: 19.2, science_per_turn: 38.6, culture_per_turn: 15.5, faith_per_turn: 6.0, strategic: { iron: 13, iron_per_turn: 1, horses: 16, horses_per_turn: 2 }, current_tech: '学徒（剩余 1 回合）', current_civic: '封建主义（剩余 3 回合）', government: '古典共和', era_score: '54 / 48' },
      units: [
        { id: 9003, name: '第 3 开拓者', type: '开拓者', category: 'civilian', x: 15, y: 18, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '待护航出发', territory: '光州' },
        { id: 9002, name: '第 1 弩手', type: '弩手', category: 'ranged', x: 17, y: 21, hp: 100, max_hp: 100, mp: 2, max_mp: 2, status: '可调动护航', territory: '边境丘陵' },
      ],
      cities: [
        { id: 8001, name: '庆州', is_capital: true, population: 7, production_item: '大学', turns_left: 5, food: 12.0, production: 16.5, science: 20.1, gold: 8.2, loyalty: 100, defense: 35 },
        { id: 8002, name: '光州', is_capital: false, population: 3, production_item: '水渠（规划中）', turns_left: 8, food: 6.4, production: 10.5, science: 10.2, gold: 4.5, loyalty: 100, defense: 28 },
      ],
      factions: {
        hostile: [],
        neutral: [
          { name: '日本 · 北条时宗', kind: '主要文明', relation: '宣布友谊', attitude: '贸易顺畅', distance: '10 格', note: '下回合可续签研究同盟' },
          { name: '博洛尼亚', kind: '科技城邦', relation: '宗主国（4 使者）', suzerain: '韩国（我方）', bonus: '所有拥有建筑的区域 +1 伟人点' },
        ],
      },
      plans: [{ id: 'p-k1', title: '第 5 城海湾书院落地', status: 'in_progress', progress: '1/2', reservation: '预留 180 金买港口鱼点', next_step: '护送开拓者至 (19,17) 沿海丘陵坐城' }],
      thinking_chain: [
        { id: 'ks2', role: 'system', title: 'T68 仅提示模式分析完成', timestamp: '14:10:02', content: '检测到新产出的第 3 开拓者，触发硬约束校验「开拓者不得无护航进入迷雾」。' },
        { id: 'sm2', role: 'strategy_match', strategy_id: 'strat-settler-escort', strategy_title: '开拓者出门必须带近战或侦察护航', verdict: '强制提醒', reason: '东方 (19,17) 仍有 2 格战争迷雾，调动弩手先行探路护航。' },
        { id: 'kd2', role: 'decision', title: '建议弩手与开拓者编队东进', content: '确保零风险落城。' },
      ],
      unit_final_actions: [
        { unit_id: 9002, unit_name: '第 1 弩手', unit_type: '弩手', coords: '(17, 21)', action_code: 'escort_move', action_label: '西移汇合开拓者护航 (16, 19)', target: '坐标 (16, 19)', execution_status: 'advised_only', urgency: 'high', reason: '满足护航硬约束，提前清理东方迷雾潜在蛮族' },
        { unit_id: 9003, unit_name: '第 3 开拓者', unit_type: '开拓者', coords: '(15, 18)', action_code: 'move_unit', action_label: '随护航向 (16, 18) 推进', target: '友方安全区 (16, 18)', execution_status: 'advised_only', urgency: 'medium', reason: '稳步向东海湾预选城址推进' },
      ],
    },
    {
      match_id: 'match-germany-science-win',
      turn_number: 224,
      summary: '系外行星探索抵达 50 光年！鲁尔山谷工业核心圆满完成科技胜利收官',
      action_mode_used: 'manual',
      thinking_duration_ms: 8400,
      hostile_alert_level: 'none',
      resources: { gold: 1840, gold_per_turn: 142.0, science_per_turn: 486.0, culture_per_turn: 198.0, faith_per_turn: 32.0, strategic: { iron: 45, iron_per_turn: 4, horses: 20, horses_per_turn: 2 }, current_tech: '未来科技（循环）', current_civic: '未来市政（循环）', government: '合成技术民主政体', era_score: '188 / 160（黄金时代）' },
      units: [
        { id: 7001, name: '第 1 火箭炮军团', type: '火箭炮', category: 'siege', x: 30, y: 15, hp: 100, max_hp: 100, mp: 3, max_mp: 3, status: '本土威慑', territory: '亚琛' },
      ],
      cities: [
        { id: 7101, name: '亚琛', is_capital: true, population: 19, production_item: '地面激光加速站', turns_left: 1, food: 38.0, production: 164.0, science: 112.0, gold: 45.0, loyalty: 100, defense: 96 },
      ],
      factions: {
        hostile: [],
        neutral: [
          { name: '苏美尔 · 吉尔伽美什', kind: '主要文明', relation: '3 级研究同盟', attitude: '盟友', distance: '12 格', note: '全周期零冲突，科研合作典范' },
        ],
      },
      plans: [{ id: 'p-g1', title: '系外行星探索 50 光年收官', status: 'completed', progress: '5/5', reservation: '已完成', next_step: '胜利结算' }],
      thinking_chain: [
        { id: 'gs1', role: 'system', title: 'T224 胜利结算确认', timestamp: '22:45:00', content: '系外行星推进速度已达 8 光年/回合，正式达成科技胜利。' },
      ],
      unit_final_actions: [
        { unit_id: 7001, unit_name: '第 1 火箭炮军团', unit_type: '火箭炮', coords: '(30, 15)', action_code: 'fortify_unit', action_label: '本土驻防庆典', target: '亚琛', execution_status: 'executed', urgency: 'low', reason: '对局已锁定科技胜利，维持防线至回合结束' },
      ],
    },
    {
      match_id: 'match-rome-early-rush',
      turn_number: 148,
      summary: '军团与攻城塔合围最后一座 AI 原始首都，完成 T148 征服胜利',
      action_mode_used: 'auto',
      thinking_duration_ms: 11200,
      hostile_alert_level: 'high',
      resources: { gold: 412, gold_per_turn: 64.0, science_per_turn: 92.0, culture_per_turn: 78.0, faith_per_turn: 18.0, strategic: { iron: 32, iron_per_turn: 6, horses: 24, horses_per_turn: 4 }, current_tech: '火药', current_civic: '雇佣兵', government: '寡头政体', era_score: '112 / 96' },
      units: [
        { id: 6001, name: '第 1 罗马军团军', type: '罗马军团', category: 'melee', x: 41, y: 12, hp: 88, max_hp: 100, mp: 2, max_mp: 2, status: '攻城破门', territory: '敌方首都外环' },
      ],
      cities: [
        { id: 6101, name: '罗马', is_capital: true, population: 11, production_item: '披甲战士', turns_left: 2, food: 18.0, production: 42.0, science: 26.0, gold: 22.0, loyalty: 100, defense: 58 },
      ],
      factions: {
        hostile: [
          { name: '刚果 · 姆本巴', kind: '主要文明', relation: '交战中', threat: '低（残余首都）', distance: '1 格', note: '城防剩余 15%，本回合可破城' },
        ],
        neutral: [],
      },
      plans: [{ id: 'p-r1', title: '占领最终原始首都', status: 'completed', progress: '1/1', reservation: '已完成', next_step: '胜利结算' }],
      thinking_chain: [
        { id: 'rs1', role: 'system', title: 'T148 自动作战最终指令', timestamp: '20:10:00', content: '检测到最后一座原始首都城防低于斩杀线，攻城塔加成已生效。' },
      ],
      unit_final_actions: [
        { unit_id: 6001, unit_name: '第 1 罗马军团军', unit_type: '罗马军团', coords: '(41, 12)', action_code: 'attack_city', action_label: '总攻占领敌方首都', target: '姆班扎刚果 (42, 12)', execution_status: 'executed', urgency: 'critical', reason: '城防已破且无敌军援兵，一击破城锁定征服胜利' },
      ],
    },
  ]

  for (const t of extraTurns) {
    await pool.query(
      `INSERT INTO match_turns (
         match_id, turn_number, status, summary, action_mode_used, thinking_duration_ms,
         unit_action_count, hostile_alert_level, resources_json, units_json, cities_json,
         factions_json, plans_json, thinking_chain_json, unit_final_actions_json
       ) VALUES ($1,$2,'settled',$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)
       ON CONFLICT (match_id, turn_number) DO UPDATE SET
         summary = EXCLUDED.summary,
         resources_json = EXCLUDED.resources_json,
         units_json = EXCLUDED.units_json,
         cities_json = EXCLUDED.cities_json,
         factions_json = EXCLUDED.factions_json,
         plans_json = EXCLUDED.plans_json,
         thinking_chain_json = EXCLUDED.thinking_chain_json,
         unit_final_actions_json = EXCLUDED.unit_final_actions_json`,
      [
        t.match_id,
        t.turn_number,
        t.summary,
        t.action_mode_used,
        t.thinking_duration_ms,
        t.unit_final_actions.length,
        t.hostile_alert_level,
        JSON.stringify(t.resources),
        JSON.stringify(t.units),
        JSON.stringify(t.cities),
        JSON.stringify(t.factions),
        JSON.stringify(t.plans),
        JSON.stringify(t.thinking_chain),
        JSON.stringify(t.unit_final_actions),
      ]
    )
  }
}

async function seed(): Promise<void> {
  await ensureSchema()

  const wikiRes = await syncWikiKnowledge()
  console.log('[seed] wiki synced:', wikiRes)

  const strategies = loadFixtureStrategies()
  for (const s of strategies) {
    await pool.query(
      `INSERT INTO strategies (
         id, title, category, scope, ruleset, enabled, priority,
         trigger_condition, steps, abandon_condition, description, tags, confidence, source_kind
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         category = EXCLUDED.category,
         priority = EXCLUDED.priority,
         trigger_condition = EXCLUDED.trigger_condition,
         steps = EXCLUDED.steps,
         abandon_condition = EXCLUDED.abandon_condition,
         description = EXCLUDED.description,
         tags = EXCLUDED.tags,
         confidence = EXCLUDED.confidence`,
      [
        s.id,
        s.title,
        s.category,
        s.scope,
        s.ruleset,
        s.enabled,
        s.priority,
        s.trigger_condition,
        JSON.stringify(s.steps),
        s.abandon_condition,
        s.description,
        JSON.stringify(s.tags),
        s.confidence,
        s.source_kind,
      ]
    )
  }
  console.log(`[seed] strategies seeded: ${strategies.length}`)

  const realMeta = readRealSqliteSummary()
  await seedMatchesAndTurns(realMeta)
  console.log('[seed] matches & turns seeded successfully')
}

seed()
  .then(() => pool.end())
  .catch((err) => {
    console.error('[seed] failed:', err)
    process.exit(1)
  })
