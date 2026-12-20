import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

interface GeneratedCiv6Catalog {
  units: Record<string, { name: string; category: string }>
  codes: Record<string, string>
}

function loadGeneratedCatalog(): GeneratedCiv6Catalog {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(__dirname, 'civ6Catalog.generated.json'),
    path.resolve(__dirname, '../../src/domain/civ6Catalog.generated.json'),
  ]
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<GeneratedCiv6Catalog>
        return {
          units: parsed.units || {},
          codes: parsed.codes || {},
        }
      } catch {
        // Fallback to manual dictionary below
      }
    }
  }
  return { units: {}, codes: {} }
}

const GENERATED = loadGeneratedCatalog()

const MANUAL_UNIT_TYPE_ZH: Record<string, { name: string; category: string }> = {
  UNIT_SETTLER: { name: '开拓者', category: 'civilian' },
  UNIT_BUILDER: { name: '建造者', category: 'civilian' },
  UNIT_TRADER: { name: '商人', category: 'civilian' },
  UNIT_WARRIOR: { name: '勇士', category: 'melee' },
  UNIT_SCOUT: { name: '侦察兵', category: 'recon' },
  UNIT_SLINGER: { name: '投石兵', category: 'ranged' },
  UNIT_ARCHER: { name: '弓箭手', category: 'ranged' },
  UNIT_SPEARMAN: { name: '枪兵', category: 'anti_cavalry' },
  UNIT_SWORDSMAN: { name: '剑客', category: 'melee' },
  UNIT_HORSEMAN: { name: '骑手', category: 'light_cavalry' },
  UNIT_HEAVY_CHARIOT: { name: '重装战车', category: 'heavy_cavalry' },
  UNIT_GALLEY: { name: '桨帆船', category: 'naval' },
  UNIT_CROSSBOWMAN: { name: '弩手', category: 'ranged' },
  UNIT_KNIGHT: { name: '骑士', category: 'heavy_cavalry' },
  UNIT_CATAPULT: { name: '投石机', category: 'siege' },
}

export const UNIT_TYPE_ZH: Record<string, { name: string; category: string }> = {
  ...GENERATED.units,
  ...MANUAL_UNIT_TYPE_ZH,
}

const MANUAL_TECH_CIVIC_ZH: Record<string, string> = {
  TECH_POTTERY: '制陶术',
  TECH_ANIMAL_HUSBANDRY: '畜牧业',
  TECH_MINING: '采矿业',
  TECH_SAILING: '航海术',
  TECH_ASTROLOGY: '占星术',
  TECH_IRRIGATION: '灌溉',
  TECH_ARCHERY: '箭术',
  TECH_WRITING: '写作',
  TECH_MASONRY: '砌砖',
  TECH_BRONZE_WORKING: '铸铜术',
  TECH_IRON_WORKING: '炼铁术',
  TECH_THE_WHEEL: '轮子',
  CIVIC_CODE_OF_LAWS: '法典',
  CIVIC_CRAFTSMANSHIP: '技艺',
  CIVIC_FOREIGN_TRADE: '对外贸易',
  CIVIC_MILITARY_TRADITION: '军事传统',
  CIVIC_STATE_WORKFORCE: '国家劳动力',
  CIVIC_EARLY_EMPIRE: '帝国初期',
  CIVIC_MYSTICISM: '神秘主义',
  CIVIC_POLITICAL_PHILOSOPHY: '政治哲学',
  BUILDING_MONUMENT: '纪念碑',
  BUILDING_GRANARY: '粮仓',
  BUILDING_WALLS: '古城墙',
  POLICY_DISCIPLINE: '纪律（对蛮族+5力）',
  POLICY_SURVEY: '调查（侦察双倍经验）',
  POLICY_GOD_KING: '神王（+1金+1信仰）',
  POLICY_URBAN_PLANNING: '城市规划（全城+1产能）',
  POLICY_AGOGE: '斯巴达教育（远古/古典近远程+50%产）',
  POLICY_ILKUM: '役税（建造者+30%产）',
  POLICY_COLONIZATION: '殖民（开拓者+50%产）',
  POLICY_CONSCRIPTION: '征兵（单位维护费-1）',
  POLICY_DIPLOMATIC_LEAGUE: '外交联盟（首使双倍）',
  POLICY_CHARISMATIC_LEADER: '魅力领袖（+2影响力）',
  POLICY_CARAVANSARIES: '商队旅馆（商路+2金）',
  POLICY_LAND_SURVEYORS: '土地测量员（买地-20%）',
  POLICY_NATURAL_PHILOSOPHY: '自然哲学（学院相邻+100%）',
  GOVERNMENT_CHIEFDOM: '酋邦',
  GOVERNMENT_AUTOCRACY: '独裁',
  GOVERNMENT_OLIGARCHY: '寡头',
  GOVERNMENT_CLASSICAL_REPUBLIC: '古典共和',
  GOVERNMENT_MONARCHY: '君主制',
  GOVERNMENT_THEOCRACY: '神权政体',
  GOVERNMENT_MERCHANT_REPUBLIC: '商业共和',
  IMPROVEMENT_FARM: '农田',
  IMPROVEMENT_MINE: '矿山',
  IMPROVEMENT_PASTURE: '牧场',
  IMPROVEMENT_PLANTATION: '种植园',
  IMPROVEMENT_QUARRY: '采石场',
  IMPROVEMENT_CAMP: '营地',
  IMPROVEMENT_FISHING_BOATS: '渔船',
  IMPROVEMENT_LUMBER_MILL: '伐木场',
  IMPROVEMENT_OIL_WELL: '油井',
  IMPROVEMENT_OFFSHORE_OIL_RIG: '海上钻井平台',
  REPAIR: '修复改良设施',
}

export const TECH_CIVIC_ZH: Record<string, string> = {
  ...GENERATED.codes,
  ...MANUAL_TECH_CIVIC_ZH,
}

export const ACTION_LABEL_ZH: Record<string, string> = {
  found_city: '原地建立城市',
  move_unit: '移动单位',
  build_improvement: '修建改良设施',
  repair_improvement: '修复改良设施',
  remove_feature: '砍树/清除地貌',
  harvest_resource: '收获加成资源',
  remove_improvement: '移除改良设施',
  pillage: '掠夺地块',
  rush_wonder: '消耗劳力加速奇观',
  rush_district: '消耗劳力加速区域',
  explore: '自动探索开图',
  fortify_unit: '原地驻防',
  alert_unit: '原地警戒',
  skip_unit: '跳过本回合',
  heal_unit: '驻扎回血',
  upgrade_unit: '升级单位',
  promote_unit: '单位晋升',
  melee_attack: '近战进攻',
  ranged_attack: '远程射击',
  air_attack: '空中打击',
  city_ranged_attack: '城市远程齐射',
  trade_route: '开辟贸易路线',
  activate_great_person: '激活伟人',
  research: '选择科技研究',
  civic: '选择市政研究',
  set_production: '设定城市生产',
  purchase_item: '购买单位/建筑',
  purchase_plot: '购买地块',
  swap_tile: '交换地块归属',
  manage_citizen: '锁定/解锁市民',
  set_policy_slot: '装配政策卡',
  change_government: '切换政体',
  send_envoy: '派遣使者',
  open_diplomacy: '发起外交交互',
  respond_to_deal: '回应外交报价',
  respond_to_dialogue: '回应外交对话',
  propose_exchange: '发起外交交易',
  appoint_governor: '任命总督',
  assign_governor: '派遣总督赴任',
  promote_governor: '升级总督晋升',
  recruit_great_person: '招募伟人',
  reject_great_person: '放弃伟人',
  patronize_great_person: '赞助招募伟人',
  choose_dedication: '选择时代着力点',
  choose_pantheon: '选择万神殿',
  found_religion: '创立宗教',
  add_belief: '添加宗教信条',
  end_turn: '结束本回合',
}

export const RULESET_ZH: Record<string, string> = {
  RULESET_STANDARD: '标准规则',
  RULESET_EXPANSION_1: '迭起兴衰',
  RULESET_EXPANSION_2: '风云变幻',
}

export const GAME_MODE_ZH: Record<string, string> = {
  GAMEMODE_APOCALYPSE: '天启模式',
  GAMEMODE_DRAMATICAGES: '黄金与黑暗时代模式',
  GAMEMODE_MONOPOLIES: '垄断与公司模式',
  GAMEMODE_SECRETSOCIETIES: '秘密结社模式',
  GAMEMODE_HEROES: '英雄与传奇模式',
  GAMEMODE_TOWERDEFENSE: '丧尸围城模式',
  GAMEMODE_BARBARIANCLANS: '蛮族氏族模式',
  GAMEMODE_BARBARIAN_CLANS: '蛮族氏族模式',
  GAMEMODE_TREE_RANDOMIZER: '科技与市政随机模式',
}

export const DIFFICULTY_ZH: Record<string, string> = {
  DIFFICULTY_SETTLER: '开拓者',
  DIFFICULTY_CHIEFTAIN: '酋长',
  DIFFICULTY_WARLORD: '军阀',
  DIFFICULTY_PRINCE: '王子',
  DIFFICULTY_KING: '国王',
  DIFFICULTY_EMPEROR: '皇帝',
  DIFFICULTY_IMMORTAL: '不朽',
  DIFFICULTY_DEITY: '神级',
}

export const GAME_SPEED_ZH: Record<string, string> = {
  GAMESPEED_ONLINE: '联机',
  GAMESPEED_QUICK: '快速',
  GAMESPEED_STANDARD: '标准',
  GAMESPEED_EPIC: '史诗',
  GAMESPEED_MARATHON: '马拉松',
}

export const MAP_SIZE_ZH: Record<string, string> = {
  MAPSIZE_DUEL: '决斗',
  MAPSIZE_TINY: '极小',
  MAPSIZE_SMALL: '小',
  MAPSIZE_STANDARD: '标准',
  MAPSIZE_LARGE: '大',
  MAPSIZE_HUGE: '极大',
}

export const MAP_SCRIPT_ZH: Record<string, string> = {
  'Continents.lua': '大陆',
  'Pangaea.lua': '盘古大陆',
  'Fractal.lua': '分形',
  'InlandSea.lua': '内海',
  'Island_Plates.lua': '岛屿板块',
  'Lakes.lua': '湖泊',
  'Seven_Seas.lua': '七大洋',
  'Shuffle.lua': '随机',
  'Small_Continents.lua': '小大陆',
  'Terra.lua': '地球',
  'Archipelago.lua': '群岛',
  'Archipelago_XP2.lua': '群岛',
  'Continents_and_Islands.lua': '大陆与岛屿',
  'Highlands.lua': '高地',
  'Primordial.lua': '原始',
  'Splintered_Fractal.lua': '碎裂分形',
  'Wetlands.lua': '湿地',
  'Mirror.lua': '镜像',
  'EarthStandard.Civ6Map': '地球',
  'TSLEarthStandard.Civ6Map': '真实开局位置地球',
}

export function translateRuleset(code: string | null | undefined): string {
  if (!code) return '风云变幻'
  return RULESET_ZH[code] || code
}

export function translateGameMode(id: string, name?: string | null): string {
  const cleanName = (name || '').trim()
  if (cleanName && cleanName !== id && !cleanName.startsWith('LOC_')) return cleanName
  return GAME_MODE_ZH[id] || cleanName || id
}

export function translateDifficulty(code: string | null | undefined, name?: string | null): string {
  const cleanName = (name || '').trim()
  if (cleanName && !cleanName.startsWith('LOC_')) return cleanName
  if (code && DIFFICULTY_ZH[code]) return DIFFICULTY_ZH[code]
  return code || '标准'
}

export function translateGameSpeed(code: string | null | undefined, name?: string | null): string {
  const cleanName = (name || '').trim()
  if (cleanName && !cleanName.startsWith('LOC_')) return cleanName
  if (code && GAME_SPEED_ZH[code]) return GAME_SPEED_ZH[code]
  return code || '标准'
}

export function translateMapSize(code: string | null | undefined, name?: string | null): string {
  const cleanName = (name || '').trim()
  if (cleanName && !cleanName.startsWith('LOC_')) return cleanName
  if (code && MAP_SIZE_ZH[code]) return MAP_SIZE_ZH[code]
  return code || ''
}

export function translateMapScript(script: string | null | undefined, name?: string | null): string {
  const cleanName = (name || '').trim()
  if (cleanName && !cleanName.startsWith('LOC_')) return cleanName
  if (!script) return '实机地图'
  const base = script.split(/[\\/]/).pop() || script
  return MAP_SCRIPT_ZH[base] || base.replace(/\.(lua|Civ6Map)$/i, '')
}

export function translateCode(code: string | null | undefined): string {
  if (!code) return '未选择'
  return (
    TECH_CIVIC_ZH[code] ||
    UNIT_TYPE_ZH[code]?.name ||
    ACTION_LABEL_ZH[code] ||
    RULESET_ZH[code] ||
    GAME_MODE_ZH[code] ||
    DIFFICULTY_ZH[code] ||
    GAME_SPEED_ZH[code] ||
    MAP_SIZE_ZH[code] ||
    code
  )
}
