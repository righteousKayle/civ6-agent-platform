import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ensureSchema, pool } from '../db.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../../..')

export interface WikiSeedEntry {
  slug: string
  category: string
  entity_type?: string
  entity_code?: string
  title: string
  summary: string
  content_md: string
  tags: string[]
  data_json?: Record<string, unknown>
  source_kind?: string
  source_url: string
  ruleset: string
}

const CURATED_WIKI_ENTRIES: WikiSeedEntry[] = [
  // gameplay
  {
    slug: 'gameplay-core-loop',
    category: 'gameplay',
    title: '核心回合循环与 4X 节奏',
    summary: '探索（eXplore）、扩张（eXpand）、开发（eXploit）、征服（eXterminate）四阶段在标准速度下的关键回合节点。',
    content_md: `## 回合节奏框架\n\n- **远古前期（T1–T30）**：侦察开图、踩部落村庄、抢占第一批自然奇观尤里卡，确保首都完成 1–2 个开拓者与基础防御单位。\n- **古典扩张（T31–T70）**：围绕黄金时代/古典雄心铺设 5–8 座核心城，规划相邻加成最高的学院与商业中心。\n- **中世纪发力（T71–T120）**：封建主义配合农奴制出大批建造者，完成主要区域锁锤与核心政体切换。\n\n## 小文观测要点\n1. 每回合先检查可升级单位与未成交外交报价。\n2. 保持城市队列连续，优先锁定高相邻加成区域地块。`,
    tags: ['新手导览', '节奏', '4X'],
    source_url: 'https://zh.wikipedia.org/wiki/%E6%96%87%E6%98%8EVI',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'gameplay-eureka-inspiration',
    category: 'gameplay',
    title: '尤里卡（Eureka）与鼓舞（Inspiration）机制',
    summary: '《文明 VI》标志性双树加速系统：达成条件直接减免 40% 科技或市政所需点数，避免无脑硬点导致进度浪费。',
    content_md: `## 机制说明\n\n- 默认情况下，触发尤里卡或鼓舞会立刻提供 **40%** 进度（中国领袖特性可提升至 **50%**）。\n- 当某项科技已研发至 60% 且即将达成尤里卡时，应手动切换研究目标，避免溢出浪费。\n\n## 高频必拿触发\n- **炼铁术**：改良 1 处铁矿（边城防守与剑客升级前提）。\n- **政治哲学**：结识 3 个城邦（T40 前解锁一级政体的关键）。\n- **学徒**：建造 3 个矿山（直接拉起全图生产力）。`,
    tags: ['科技树', '市政树', '尤里卡'],
    source_url: 'https://civilization.fandom.com/wiki/Eureka_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'gameplay-district-adjacency',
    category: 'gameplay',
    title: '区域规划与相邻加成原则',
    summary: '学院、商业中心、工业区与剧院广场的核心摆位法则，以及“三角/菱形工业区”几何布局。',
    content_md: `## 常见高收益组合\n\n- **学院**：贴近山脉（+1/格）、地热裂缝（+2/格）与礁石（+2/格）。\n- **商业中心**：优先贴近河流（+2）与港口（+2），形成双城“河海交汇”金三角。\n- **工业区**：围绕水渠（+2）与堤坝（+2）集中布局，多城共用工厂辐射范围。\n\n## 注意事项\n区域造价随已解锁科技/市政数量上涨，确定城址后应尽早拍下区域锁住锤数。`,
    tags: ['区域布局', '相邻加成', '城市规划'],
    source_url: 'https://civilization.fandom.com/wiki/District_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'gameplay-loyalty-era-score',
    category: 'gameplay',
    title: '《风云变幻》忠诚度与时代分管理',
    summary: '控制边境城市忠诚度、利用总督维稳，以及卡准时代分线避免落入黑暗时代或溢出浪费。',
    content_md: `## 忠诚度来源\n\n- 周边 9 格内的自身人口与邻国人口按距离递减施加忠诚度压力。\n- 黄金时代每个公民提供 **1.5** 忠诚压力，黑暗时代仅 **0.5**。\n\n## 应对手段\n1. 新拍边境城立刻派任总督（+8 忠诚度）并配合「驻军+2忠诚」政策卡。\n2. 时代分够线后尽量将剩余历史时刻延后到下一时代触发。`,
    tags: ['风云变幻', '忠诚度', '时代分'],
    source_url: 'https://civilization.fandom.com/wiki/Loyalty_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // victory
  {
    slug: 'victory-science',
    category: 'victory',
    title: '科技胜利（Science Victory）完整路径',
    summary: '从学院区扩张、牛津大学/基尔瓦基斯瓦尼到宇航中心发射系外行星探索的完整胜利条件。',
    content_md: `## 胜利里程碑（风云变幻）\n\n1. **发射地球卫星**（火箭技术）\n2. **登月工程**（卫星）\n3. **建立火星基地**（核聚变/纳米技术）\n4. **发射系外行星探索**（智慧材料）并加速至 50 光年（拉格朗日/地面激光站）。\n\n## 关键抓手\n- 高科研配合 1–2 座超高生产力城市（工业区+鲁尔山谷+大工程师）。`,
    tags: ['胜利条件', '科技胜利', '宇航中心'],
    source_url: 'https://civilization.fandom.com/wiki/Science_victory_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'victory-culture',
    category: 'victory',
    title: '文化胜利（Culture Victory）与旅游业绩',
    summary: '吸引外国游客数超越所有其他文明的国内游客数：剧院广场、国家公园、摇滚乐队与开放边界加成。',
    content_md: `## 核心公式\n\n- 需要使你的 **国际游客数量** 严格大于场上其余所有文明各自最高的 **国内游客数量**。\n- 开放边界（+25%）、贸易路线（+25%）与相同政体可显著放大对单国旅游输出。\n\n## 关键加速\n- 电脑（Computer）+25% 全域旅游业绩、环保主义 +25%、摇滚乐队针对文化最高 AI 精准收割。`,
    tags: ['胜利条件', '文化胜利', '旅游业绩'],
    source_url: 'https://civilization.fandom.com/wiki/Culture_victory_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'victory-domination',
    category: 'victory',
    title: '征服胜利（Domination Victory）节奏框架',
    summary: '占领所有主要文明的原始首都。强调时机窗口、攻城武器与不打无准备的消耗战。',
    content_md: `## 常见强势窗口\n\n- **古典铁剑 + 攻城塔**、**中世纪骑士/追猎者**、**近代火枪/胸甲骑兵**、**现代火炮 + 气球**。\n- 在《风云变幻》中需留意占领首都后的忠诚度反叛，推荐“一轮连推 2–3 城”并随军调动总督维稳。`,
    tags: ['胜利条件', '征服胜利', '战争节奏'],
    source_url: 'https://civilization.fandom.com/wiki/Domination_victory_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'victory-diplomatic-religious',
    category: 'victory',
    title: '外交胜利与宗教胜利概览',
    summary: '20 点外交胜利点与全图半数以上城市皈依宗教的两种非常规胜利路线。',
    content_md: `## 外交胜利（20 点）\n- 世界议会投票猜中选项、救援竞赛金牌、摩诃菩提寺（+2）、波塔拉宫（+1）、自由女神像（+4）。\n\n## 宗教胜利\n- 使场上**所有现存主要文明**均有超过 50% 的城市信奉你创立的宗教，依赖大量信仰产出与传教士/使徒神学战斗。`,
    tags: ['胜利条件', '外交胜利', '宗教胜利'],
    source_url: 'https://civilization.fandom.com/wiki/Diplomatic_victory_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // civilizations
  {
    slug: 'civ-china-qin',
    category: 'civilizations',
    title: '中国 · 秦始皇（天命）',
    summary: '建造者额外 +1 次数并可用次数加速远古/古典奇观；尤里卡与鼓舞提升至 50%。',
    content_md: `## 核心特性\n\n- **朝代更替**：尤里卡与鼓舞提供 50% 而非 40%，科研与市政容错极高。\n- **始皇帝**：建造者拥有 4 次劳力，可消耗 1 次直接完成远古/古典奇观 15% 进度（大金字塔+1次极度契合）。\n- **长城与虎蹲炮**：长城后期兼具大量金币与文化旅游收益，适合科技/文化双修。`,
    tags: ['中国', '秦始皇', '奇观流'],
    source_url: 'https://civilization.fandom.com/wiki/Qin_Shi_Huang_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'civ-germany-frederick',
    category: 'civilizations',
    title: '德国 · 腓特烈一世（神圣罗马）',
    summary: '每座城市可多建 1 个专业区域，特色工业区「商业同业工会」提供超高生产力骨架。',
    content_md: `## 核心特性\n\n- **自由帝国城市**：人口不足 4 即可建 2 个区域，全游戏前期发力极稳。\n- **商业同业工会（Hansa）**：造价减半，相邻商业中心 +2、相邻资源 +1，配合水渠与堤坝轻松堆出 +8~+12 锤工业核心。`,
    tags: ['德国', '工业区', '生产力'],
    source_url: 'https://civilization.fandom.com/wiki/Frederick_Barbarossa_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'civ-korea-seondeok',
    category: 'civilizations',
    title: '韩国 · 善德女王（花郎）',
    summary: '固定 +4 相邻加成的半价特色书院（Seowon），科技胜利标杆文明。',
    content_md: `## 核心特性\n\n- **书院**：必须建在丘陵上，基础固定 +4 科技且造价半价；注意避免紧邻其他区域（每相邻 1 个区域 -1）。\n- **花郎**：拥有总督的城市每级总督晋升额外 +3% 科技与文化。`,
    tags: ['韩国', '科技胜利', '书院'],
    source_url: 'https://civilization.fandom.com/wiki/Seondeok_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // units
  {
    slug: 'units-ancient-classical-combat',
    category: 'units',
    title: '远古与古典陆军兵种克制链',
    summary: '勇士、投石兵、弓箭手、枪兵、剑客与重装战车的战力阈值、升级费用与地形防御加成。',
    content_md: `## 常用单位对照（标准速度）\n\n| 单位 | 战力 | 升级路径 | 核心定位 |\n| --- | --- | --- | --- |\n| 侦察兵 | 10（近战） | 散兵 | 探图踩村、开视野与卡山谷 |\n| 勇士 | 20（近战） | 剑客（110金+20铁） | 前期肉盾、护送开拓者 |\n| 投石兵 | 15（远程） | 弓箭手（60金） | 击杀蛮族触发箭术尤里卡 |\n| 弓箭手 | 25（远程） | 弩手（180金） | 远古/古典最强守城主力 |\n| 剑客 | 36（近战） | 披甲战士（20铁） | 正面抗线与反推边城核心 |`,
    tags: ['单位兵种', '升级成本', '战斗力'],
    source_url: 'https://civilization.fandom.com/wiki/Units_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'units-civilian-and-support',
    category: 'units',
    title: '开拓者、建造者与支援单位规则',
    summary: '开拓者涨价机制、建造者随封建主义提效以及攻城塔/破城槌对城墙的机制差异。',
    content_md: `## 平民与支援要点\n\n- **开拓者**：每生产或购买 1 个递增造价；落地消耗当前城市 1 人口，搭配「殖民」政策卡 +50% 产能与老马（马格努斯）2 级晋升不耗人口。\n- **攻城支援**：破城槌对远古/中世纪城墙有效；文艺复兴城墙必须依赖射石炮/射石机/观测气球。`,
    tags: ['开拓者', '建造者', '攻城'],
    source_url: 'https://civilization.fandom.com/wiki/Civilian_units_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // districts
  {
    slug: 'districts-campus-commercial',
    category: 'districts',
    title: '学院、商业中心与港口三角布局',
    summary: '城市早期最核心的两个经济与科研支柱区域及其建筑升级收益。',
    content_md: `## 收益优先级\n\n- **学院**：图书馆（+2科研）→ 大学（+4科研+1住房）→ 研究实验室。\n- **商业中心 / 港口**：两者都可为城市提供 **+1 贸易路线容量**（二者取一即可，建造市场或灯塔后生效）。\n- 沿海城建港口、内陆河城建商业中心是标准开局习惯。`,
    tags: ['学院', '商业中心', '贸易路线'],
    source_url: 'https://civilization.fandom.com/wiki/Campus_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'districts-government-plaza',
    category: 'districts',
    title: '市政广场（Government Plaza）与三级建筑',
    summary: '全帝国唯一的战略枢纽区域：所有相邻区域 +1 相邻加成，并提供 1 级「祖祠」/「谒见厅」选择。',
    content_md: `## 一级建筑抉择\n\n- **祖祠**：所有城市生产开拓者 +50%，且每座新建城市免费赠送 1 名建造者（爆铺首选）。\n- **谒见厅**：拥有总督的城市 +2 宜居度、+4 住房（精铺高人口路线）。\n- **军阀宝座**：占领敌城后全城 5 回合 +20% 生产力（战狂核心）。`,
    tags: ['市政广场', '祖祠', '总督'],
    source_url: 'https://civilization.fandom.com/wiki/Government_Plaza_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // tech_civic
  {
    slug: 'tech-early-defense-path',
    category: 'tech_civic',
    title: '神级开局科技线：畜牧→箭术→采矿→炼铁',
    summary: '面对高难度 AI 早战压迫时的标准保命与开发科技序列。',
    content_md: `## 推荐序列\n\n1. **畜牧业**：暴露马匹并前置箭术。\n2. **采矿业 / 制陶术**：依首都奢侈品（矿产 vs 种植园）选择先后。\n3. **箭术**：投石兵打死蛮族触发尤里卡后直接点出，保证 2–3 名弓箭手守线。\n4. **炼铁术**：暴露铁矿，配合 20 铁 + 110 金升级剑客反打。`,
    tags: ['科技线', '炼铁术', '箭术'],
    source_url: 'https://civilization.fandom.com/wiki/Technology_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'civic-political-philosophy',
    category: 'tech_civic',
    title: '前期核心市政：法典→对外贸易→帝国初期→政治哲学',
    summary: '尽快解锁一级政体（古典共和 / 寡头 / 独裁），获得 4 个政策槽位与政体传承加成。',
    content_md: `## 关键政策卡节点\n\n- **法典**：纪律（对蛮族+5力）+ 调查/城市规划（+1锤）。\n- **对外贸易**：发现第二块大陆触发鼓舞，解锁商路。\n- **政治哲学**：一般选择 **古典共和**（+1宜居度+15%伟人点）发育，或临战切换 **寡头**（近战+4力）。`,
    tags: ['市政树', '政治哲学', '政策卡'],
    source_url: 'https://civilization.fandom.com/wiki/Civics_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  // diplomacy
  {
    slug: 'diplomacy-trade-and-grievances',
    category: 'diplomacy',
    title: '外交交易、代表团与不满值（Grievances）',
    summary: '开局首回合送代表团缓和 AI 关系、合理兜售多余奢侈品/战略资源换取现金流。',
    content_md: `## 实用外交技巧\n\n- **初见代表团**：遇到 AI 的同一回合直接花 25 金派遣代表团，常能有效降低早战概率。\n- **战略资源兜售**：在确认自身无需升级剑客/骑手前，不轻易将战略资源卖空至安全线以下。\n- **奢侈品变现**：同种奢侈品第 2 份以上不额外提供宜居度，优先卖给友善 AI 换回合金币。`,
    tags: ['外交', '交易', '不满值'],
    source_url: 'https://civilization.fandom.com/wiki/Diplomacy_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
  {
    slug: 'diplomacy-city-states',
    category: 'diplomacy',
    title: '城邦（City-States）使者与宗主国加成',
    summary: '1/3/6 使者阈值对应的首都及各级区域加成，以及关键宗主国特效。',
    content_md: `## 使者阈值收益\n\n- **1 使者**：首都固定 +1 对应产出（科技/文化/金币/信仰/生产/外交）。\n- **3 使者**：所有一级建筑（如图书馆、市场、神社）再 +2 产出。\n- **6 使者**：所有二级建筑再 +2 产出。\n- 尽量完成城邦任务免费拿使者，再用「外交联盟」双倍第一名使者卡放大收益。`,
    tags: ['城邦', '使者', '宗主国'],
    source_url: 'https://civilization.fandom.com/wiki/City-state_(Civ6)',
    ruleset: 'RULESET_EXPANSION_2',
  },
]

async function fetchWikipediaSummary(title: string): Promise<{ extract?: string; url?: string } | null> {
  const encoded = encodeURIComponent(title)
  const apiUrl = `https://zh.wikipedia.org/api/rest_v1/page/summary/${encoded}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const resp = await fetch(apiUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'XiaowenCiv6Assistant/1.0 (local encyclopedia sync)',
        Accept: 'application/json',
      },
    })
    if (!resp.ok) return null
    const data = (await resp.json()) as { extract?: string; content_urls?: { desktop?: { page?: string } } }
    if (!data.extract) return null
    return {
      extract: data.extract,
      url: data.content_urls?.desktop?.page || `https://zh.wikipedia.org/wiki/${encoded}`,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function extractOfficialSqliteEntries(pullRemote: boolean): Promise<{
  entries: WikiSeedEntry[]
  summaryNote: string
  pulledOfficial: boolean
}> {
  const extractor = path.join(REPO_ROOT, 'civ6_advisor/knowledge/extract_civ6_wiki.py')
  const outPath = path.join(REPO_ROOT, '.civ6-ai/cache/official_wiki_entries.json')
  const i18nOut = path.join(REPO_ROOT, 'xiaowen/server/src/domain/civ6Catalog.generated.json')

  if (!fs.existsSync(extractor)) {
    return {
      entries: [],
      summaryNote: '未找到官方 SQLite 抽取脚本',
      pulledOfficial: false,
    }
  }

  const args = [extractor, '--out', outPath, '--i18n-out', i18nOut]
  if (pullRemote) {
    args.push('--pull-remote')
  }

  try {
    const { stdout } = await execFileAsync('python3', args, {
      cwd: REPO_ROOT,
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const meta = JSON.parse(stdout.trim().split('\n').pop() || '{}') as {
      total_entries?: number
      by_entity_type?: Record<string, number>
    }
    if (!fs.existsSync(outPath)) {
      return { entries: [], summaryNote: '官方抽取未生成输出文件', pulledOfficial: false }
    }
    const raw = JSON.parse(fs.readFileSync(outPath, 'utf-8')) as WikiSeedEntry[]
    const units = meta.by_entity_type?.UNIT ?? 0
    const wonders = (meta.by_entity_type?.WONDER ?? 0) + (meta.by_entity_type?.NATURAL_WONDER ?? 0)
    const techs = (meta.by_entity_type?.TECH ?? 0) + (meta.by_entity_type?.CIVIC ?? 0)
    return {
      entries: raw,
      pulledOfficial: true,
      summaryNote: `已同步官方《风云变幻》全量数据库（${raw.length} 篇：${units} 单位、${wonders} 奇观、${techs} 科技市政等）`,
    }
  } catch (err) {
    // If extraction failed (e.g. remote offline), try reading already-extracted JSON cache
    if (fs.existsSync(outPath)) {
      const raw = JSON.parse(fs.readFileSync(outPath, 'utf-8')) as WikiSeedEntry[]
      return {
        entries: raw,
        pulledOfficial: true,
        summaryNote: `使用已缓存的官方《风云变幻》规则数据（${raw.length} 篇）`,
      }
    }
    return {
      entries: [],
      pulledOfficial: false,
      summaryNote: `官方规则库同步跳过：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

async function upsertEntriesInBatch(entries: WikiSeedEntry[]): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const BATCH_SIZE = 100
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE)
      const values: unknown[] = []
      const placeholders: string[] = []
      batch.forEach((item, idx) => {
        const base = idx * 12
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}::jsonb, $${base + 9}::jsonb, $${base + 10}, $${base + 11}, $${base + 12})`
        )
        values.push(
          item.slug,
          item.category,
          item.entity_type || 'GUIDE',
          item.entity_code || '',
          item.title,
          item.summary,
          item.content_md,
          JSON.stringify(item.tags || []),
          JSON.stringify(item.data_json || {}),
          item.source_kind || 'curated',
          item.source_url || '',
          item.ruleset || 'RULESET_EXPANSION_2'
        )
      })
      await client.query(
        `INSERT INTO wiki_entries (
           slug, category, entity_type, entity_code, title, summary, content_md,
           tags, data_json, source_kind, source_url, ruleset
         )
         VALUES ${placeholders.join(', ')}
         ON CONFLICT (slug) DO UPDATE SET
           category = EXCLUDED.category,
           entity_type = EXCLUDED.entity_type,
           entity_code = EXCLUDED.entity_code,
           title = EXCLUDED.title,
           summary = EXCLUDED.summary,
           content_md = EXCLUDED.content_md,
           tags = EXCLUDED.tags,
           data_json = EXCLUDED.data_json,
           source_kind = EXCLUDED.source_kind,
           source_url = EXCLUDED.source_url,
           ruleset = EXCLUDED.ruleset,
           updated_at = NOW()`,
        values
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function syncWikiKnowledge(options: { pullRemote?: boolean } = {}): Promise<{
  total: number
  official_count: number
  curated_count: number
  fetched_live: boolean
  live_note: string
}> {
  await ensureSchema()

  const curatedEntries: WikiSeedEntry[] = CURATED_WIKI_ENTRIES.map((e) => ({
    ...e,
    entity_type: 'GUIDE',
    entity_code: '',
    data_json: {},
    source_kind: 'curated',
  }))

  const official = await extractOfficialSqliteEntries(Boolean(options.pullRemote))

  let fetchedLive = official.pulledOfficial
  let liveNote = official.summaryNote

  if (!official.pulledOfficial) {
    const liveWiki = await fetchWikipediaSummary('文明VI')
    if (liveWiki?.extract) {
      fetchedLive = true
      liveNote = '已从中文维基百科抓取《文明 VI》词条概览并与本地框架同步'
      curatedEntries.unshift({
        slug: 'wiki-civ6-overview-live',
        category: 'gameplay',
        entity_type: 'GUIDE',
        entity_code: '',
        title: '《文明 VI》官方与百科概览（在线同步）',
        summary: liveWiki.extract.slice(0, 140) + (liveWiki.extract.length > 140 ? '…' : ''),
        content_md: `## 维基百科摘要\n\n${liveWiki.extract}`,
        tags: ['在线抓取', '百科概览', '风云变幻'],
        data_json: {},
        source_kind: 'curated',
        source_url: liveWiki.url || 'https://zh.wikipedia.org/wiki/%E6%96%87%E6%98%8EVI',
        ruleset: 'RULESET_EXPANSION_2',
      })
    } else {
      liveNote = '使用内置中文《文明 VI》百科基础框架（离线可用）'
    }
  }

  const allEntries = [...curatedEntries, ...official.entries]
  await upsertEntriesInBatch(allEntries)

  const countRes = await pool.query<{ count: string }>(`SELECT COUNT(*) AS count FROM wiki_entries`)
  return {
    total: Number(countRes.rows[0]?.count ?? allEntries.length),
    official_count: official.entries.length,
    curated_count: curatedEntries.length,
    fetched_live: fetchedLive,
    live_note: liveNote,
  }
}

if (process.argv[1] && process.argv[1].endsWith('fetchWiki.ts')) {
  const pullRemote = process.argv.includes('--pull-remote')
  syncWikiKnowledge({ pullRemote })
    .then((r) => {
      console.log('[fetchWiki]', JSON.stringify(r))
      return pool.end()
    })
    .catch((err) => {
      console.error('[fetchWiki] failed:', err)
      process.exit(1)
    })
}
