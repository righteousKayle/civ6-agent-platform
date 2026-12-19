import { pool } from '../db.js'

export interface CoreStrategySeed {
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

export const CORE_MACRO_STRATEGIES: CoreStrategySeed[] = [
  {
    id: 'strat-early-pantheon-god-king',
    title: '开局抢万神殿：神王政策攒 25 信仰',
    category: 'religion',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 84,
    trigger_condition: 'T12–T45 尚未开启万神殿，信仰 < 25 且每回合信仰 = 0，或刚解锁法典/出现空政策槽',
    steps: [
      '核对当前信仰与每回合信仰，若尚无信仰来源且可选 POLICY_GOD_KING（神王），优先挂载神王卡',
      '持续产出信仰至攒满 25 信仰，可选择万神殿当回合立刻执行 choose_pantheon（优先宗教移民/锻造之神/丰产/工匠等高收益信条）',
      '选完万神殿后下一次换卡切回城市规划等高产经济卡',
    ],
    abandon_condition: '已选完万神殿，或已有圣地/宗教城邦/高信仰地块稳定产出信仰时切换常规经济卡',
    description: '避免前期回信为 0 导致错过万神殿窗口，用神王卡低成本抢占强力开局信条。',
    tags: ['万神殿', '神王', '信仰', '开局节奏'],
    confidence: 0.9,
    source_kind: 'manual',
  },
  {
    id: 'strat-early-campus-lock',
    title: '核心学院尽早拍地锁锤',
    category: 'science',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 86,
    trigger_condition: '已解锁写作且 placement_candidates 出现学院，周边无紧急军事危机且学院数为 0 或高人口城有空区域槽',
    steps: [
      '从 placement_candidates 挑选高相邻加成地块（优先邻山脉、地热裂隙、礁石）',
      '比较住房余量、净粮和下一人口区域槽；若短期有增长瓶颈，比较先放置学院锁造价、补粮仓再继续或直接完工的收益',
      '学院落地后优先评估补建图书馆与科技尤里卡联动',
    ],
    abandon_condition: '首都或边城正遭敌军压境需优先补守军/城墙，或正在抢建关键限时奇观时顺延',
    description: '《文明 VI》区域造价随科技/市政数量上涨，尽早拍下首座学院可锁锤并显著拉快中期科技节奏。',
    tags: ['学院', '区域锁锤', '科技胜利', '发育节奏'],
    confidence: 0.91,
    source_kind: 'manual',
  },
  {
    id: 'strat-commercial-harbor-trade',
    title: '商业中心/港口与商路经济闭环',
    category: 'economy',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 83,
    trigger_condition: 'T35 后尚无商业中心/港口，或存在空闲商路容量（trade.used < trade.capacity）且无商人在场或在建',
    steps: [
      '优先在临河/沿海高加成位拍下商业中心或港口，建成后尽快补市场或灯塔解锁额外商路容量',
      '每出现空闲商路槽且周边安全时，优先生产或用金币购买商人并立刻派出（兼顾内商拉锤/外商换金与城邦任务）',
      '保持稳定回合金用于买建造者、升级兵种与外交运营',
    ],
    abandon_condition: '周边蛮族肆虐商路极易被劫掠时先清线再发商',
    description: '防止长期忽视商业中心、港口与空闲商路导致中盘缺钱缺锤、滚雪球乏力。',
    tags: ['商业中心', '港口', '商路', '经济'],
    confidence: 0.89,
    source_kind: 'manual',
  },
  {
    id: 'strat-holy-site-religion-timing',
    title: '早圣地与大先知创教窗口',
    category: 'religion',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 85,
    trigger_condition: '宗教/文化胜利目标或拥有高信仰地形/自然奇观，T15–T55 尚未建圣地且仍可争夺大先知',
    steps: [
      '尽早研究占星术（留意发现自然奇观的尤里卡）并在高相邻位拍下首座圣地',
      '若大先知竞争激烈，及时补神社或运行圣地祈祷项目确保抢下创教资格',
      '结合黄金时代雄伟壮丽或宗教信条把信仰转化为开拓者、建造者或生产力',
    ],
    abandon_condition: '非宗教路线且大先知已被抢完，或遭遇近城早战危机需全力防守时放弃抢教',
    description: '圣地与大先知具有强先手竞争性，需要早规划避免拖到中盘错失创教与信仰经济。',
    tags: ['圣地', '宗教', '大先知', '文化胜利'],
    confidence: 0.88,
    source_kind: 'manual',
  },
  {
    id: 'strat-expansion-and-gov-plaza',
    title: '前期铺城波次与市政广场节奏',
    category: 'expansion',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 87,
    trigger_condition: 'T20–T80 周边无近城危机，城市数偏少（T55 前 < 3 城或 T80 前 < 5 城）或已解锁市政广场',
    steps: [
      '利用殖民政策（+50% 开拓者）与马格努斯（不减人口）集中铺设前期分城，避免长期停留在 1–2 城慢发育',
      '优先在核心城拍下市政广场（顺便为周边区域提供 +1 相邻加成）并补建祖庙，加速后续铺城与赠送建造者',
      '每座新分城尽早安排首个核心区域与基础改良',
    ],
    abandon_condition: '无安全可拓城点位或处于高强度本土防御战时暂停暴铺',
    description: '城市数量决定区域上限与中后期产值上限，确保前期平稳渡过 3–6 城扩张波次。',
    tags: ['铺城', '市政广场', '祖庙', '中期节奏'],
    confidence: 0.9,
    source_kind: 'manual',
  },
  {
    id: 'strat-classical-gov-and-governors',
    title: '古典政体切换与总督高效落位',
    category: 'economy',
    scope: 'global',
    ruleset: 'RULESET_EXPANSION_2',
    enabled: true,
    priority: 80,
    trigger_condition: '解锁政治哲学可脱离酋邦制，或存在未使用总督头衔/未派驻总督',
    steps: [
      '解锁一级古典政体当回合立刻切换（种田优先古典共和，作战优先寡头，抢奇观可考虑独裁），最大化政策槽收益',
      '总督头衔勿积压：优先任命并派驻平伽拉（拉升首都科文产出）或马格努斯（砍树加速奇观/开拓者与不减人口）',
      '切换政体后同步刷新政策卡，优先匹配当前铺城、工人或区域爆发阶段',
    ],
    abandon_condition: '已切至更高级政体且无空余总督头衔时无需操作',
    description: '避免滞留酋邦或积压总督头衔导致早期政策槽和科文/砍树收益大量流失。',
    tags: ['政体', '总督', '政策卡', '宏观运营'],
    confidence: 0.89,
    source_kind: 'manual',
  },
]

export async function ensureCoreMacroStrategies(): Promise<void> {
  for (const s of CORE_MACRO_STRATEGIES) {
    await pool.query(
      `INSERT INTO strategies (
         id, title, category, scope, ruleset, enabled, priority,
         trigger_condition, steps, abandon_condition, description, tags, confidence, source_kind
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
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
      ],
    )
  }
}
