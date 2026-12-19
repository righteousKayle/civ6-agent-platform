export const BRAND = {
  name: '小文',
  subtitle: '文明 VI 助手管理界面',
  hostDetail: '风云变幻 · PostgreSQL 持久化',
  globalModelLabel: '全局模型',
  operatorName: '指挥官',
  operatorInitials: 'XW',
  operatorRole: '助手控制台',
  version: 'v3.0.0',
  creditLabel: 'Template by VibeFather',
  creditUrl: 'https://vibefather.ai/t/home-energy-dashboard',
}

export const WIKI_CATEGORIES = [
  { id: 'all', label: '全部词条' },
  { id: 'gameplay', label: '玩法机制' },
  { id: 'victory', label: '胜利条件' },
  { id: 'civilizations', label: '文明与领袖' },
  { id: 'units', label: '单位兵种' },
  { id: 'wonders', label: '世界与自然奇观' },
  { id: 'districts', label: '区域与建筑' },
  { id: 'tech_civic', label: '科技与市政' },
  { id: 'governments', label: '政体与政策' },
  { id: 'resources', label: '资源与改良' },
  { id: 'diplomacy', label: '外交与城邦' },
  { id: 'religion_gp', label: '总督·伟人·宗教' },
]

export const STRATEGY_CATEGORIES = [
  { id: 'all', label: '全部类别' },
  { id: 'defense', label: '防御战术' },
  { id: 'economy', label: '经济交易' },
  { id: 'science', label: '科技加速' },
  { id: 'diplomacy', label: '外交博弈' },
  { id: 'expansion', label: '开拓扩张' },
]

export const VICTORY_GOALS = ['科技胜利', '文化胜利', '征服胜利', '外交胜利', '宗教胜利']

export const THINKING_INTENSITIES = [
  {
    id: 'fast' as const,
    label: '快速',
    desc: '低延迟快速响应，仅做关键规则预检与当前单位决策。',
  },
  {
    id: 'standard' as const,
    label: '标准',
    desc: '平衡思考深度与耗时，兼顾策略匹配、账本约束与敌情扫描。',
  },
  {
    id: 'deep' as const,
    label: '深度',
    desc: '完整多步推演与反事实分支对比，展示完整 Agent 思考链路。',
  },
  {
    id: 'adaptive' as const,
    label: '自适应',
    desc: '常规和续步回合精简推理，重要决策提高预算，遇敌或受阻时恢复深度推演。',
  },
]

export const THINKING_SCOPES = [
  { id: 'tactical', label: '战术微操' },
  { id: 'economy', label: '经济发育' },
  { id: 'diplomacy', label: '外交博弈' },
  { id: 'grand_strategy', label: '宏观规划' },
  { id: 'religion_great_people', label: '宗教与伟人' },
]

export const ACTION_MODES = [
  {
    id: 'auto' as const,
    label: '自动执行',
    desc: '小文完成思考并校验前置条件后，自动向游戏端下发单位动作。',
  },
  {
    id: 'manual' as const,
    label: '手动确认（一回合一步）',
    desc: '汇总本回合全部待执行步骤，你只需确认一次并点击「下一步」即可按序执行并推进。',
  },
  {
    id: 'advise_only' as const,
    label: '仅提示不操作',
    desc: '纯观察与推演模式，绝不下发任何游戏端操作指令。',
  },
]

export const ACTION_MODE_LABEL: Record<string, string> = {
  auto: '自动执行',
  manual: '手动确认',
  advise_only: '仅提示不操作',
}

export const RULESET_LABEL: Record<string, string> = {
  RULESET_STANDARD: '标准规则',
  RULESET_EXPANSION_1: '迭起兴衰',
  RULESET_EXPANSION_2: '风云变幻',
}

export const INTENSITY_LABEL: Record<string, string> = {
  fast: '快速',
  standard: '标准',
  deep: '深度',
  adaptive: '自适应',
}

export const EXECUTION_STATUS_LABEL: Record<string, string> = {
  confirmed: '已确认生效',
  waiting: '等待结算',
  awaiting_confirm: '待确认执行',
  advised_only: '仅提示参考',
  submitting: '提交中',
  submitted: '已提交待核验',
  blocked: '游戏已拒绝',
  overridden_by_player: '玩家已改选',
  unverified: '已提交未核验',
  unresolved: '结果未知需核对',
  failed: '执行失败',
  executed: '历史未核验',
}

export const TURN_STATUS_LABEL: Record<string, string> = {
  synced: '已同步',
  thinking: '思考中',
  pending_review: '待确认',
  advised: '仅建议',
  in_progress: '进行中',
  waiting_settlement: '等待结算',
  blocked: '受阻待核对',
  unverified: '待核验',
  unresolved: '结果未知',
  settled: '已推进',
}
