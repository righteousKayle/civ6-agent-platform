import type {
  LiveInspectResult,
  LiveMapPlayer,
  LiveMapSnapshot,
  LiveMapTile,
} from '../bridge/mcpClient.js'
import { hexDistance } from '../learning/policy.js'
import {
  hexNeighbors,
  type ActionableUnitBrief,
  type CompassDir,
  type UnitExplorationEntry,
} from './explorationContext.js'
import { UNIT_TYPE_ZH } from './i18n.js'

export interface BaseTileEntry {
  t: string
  f?: string
  y?: [number, number, number, number, number, number]
  r?: string
  im?: string
  di?: string
  wo?: string
  fw?: true
  rv?: true
  ow?: number
  pass?: false
  fog?: number
}

export interface EnrichedCityTileRelation {
  center?: string
  worked_tiles: Array<{ x: number; y: number; locked: boolean }>
  idle_workable_tiles: string[]
  owned_resources: string[]
  ring3_unowned_resources: string[]
  purchasable_plots: Array<{ x: number; y: number; cost: number }>
  swappable_plots: Array<{ x: number; y: number; owner_city_id: number }>
}

export interface UnitSpatialRelation {
  adjacent_blocked?: string[]
  nearby_impassable?: string[]
}

export interface UnitPathEstimate {
  reachable: boolean
  path_steps?: number
  path_turns?: number
  first_step?: string
  starts_this_turn?: boolean
  arrival_mp?: number
  target_min_hostile_dist?: number
  path_min_hostile_dist?: number
  reason?: string
}

export interface SpatialPoi {
  kind: 'goody_hut' | 'barbarian_camp'
  tile: string
}

export interface SpatialOverview {
  fog_boundary: string[]
  water_fog_boundary?: string[]
  pois: SpatialPoi[]
  high_yield_tiles: string[]
  natural_wonders: string[]
  unclaimed_resources: string[]
}

export interface SpatialBaseResult {
  legend: {
    coords: string
    y: string
    pass: string
    fog: string
    path: string
  }
  tile_base: Record<string, BaseTileEntry>
  city_tiles: Record<string, EnrichedCityTileRelation>
  unit_relations: Map<number, UnitSpatialRelation>
  settler_sites: Array<
    Omit<NonNullable<LiveInspectResult['settler_sites']>[number], 'ring1_food' | 'ring1_prod'> & {
      ring1_food?: number
      ring1_prod?: number
      ring1_yields?: [number, number, number, number, number, number]
      ring2_extra_yields?: { science: number; culture: number; faith: number }
      reachable?: boolean
      path_steps?: number
      path_turns?: number
      first_step?: string
      starts_this_turn?: boolean
    }
  >
  builder_tasks: Array<
    Omit<NonNullable<LiveInspectResult['builder_tasks']>[number], 'nearby_targets' | 'nearby_chops'> & {
      nearby_targets?: Array<
        NonNullable<NonNullable<LiveInspectResult['builder_tasks']>[number]['nearby_targets']>[number] & {
          reachable?: boolean
          path_steps?: number
          path_turns?: number
          starts_this_turn?: boolean
          arrival_mp?: number
        }
      >
      nearby_chops?: Array<
        NonNullable<NonNullable<LiveInspectResult['builder_tasks']>[number]['nearby_chops']>[number] & Partial<UnitPathEstimate>
      >
    }
  >
  map_overview: SpatialOverview
}

const TERRAIN_ZH: Record<string, string> = {
  g: '草原',
  gh: '草原丘陵',
  gm: '草原山脉',
  p: '平原',
  ph: '平原丘陵',
  pm: '平原山脉',
  d: '沙漠',
  dh: '沙漠丘陵',
  dm: '沙漠山脉',
  t: '冻土',
  th: '冻土丘陵',
  tm: '冻土山脉',
  s: '雪地',
  sh: '雪地丘陵',
  sm: '雪地山脉',
  c: '海岸',
  o: '海洋',
}

const FEATURE_ZH: Record<string, string> = {
  for: '树林',
  jun: '雨林',
  mar: '沼泽',
  fp: '泛滥平原',
  oas: '绿洲',
  ree: '礁石',
  ice: '浮冰',
  geo: '地热裂缝',
  vol: '火山',
  vso: '火山土',
}

// Authoritative list of Impassable=1 Natural Wonders from Civ6 Gathering Storm DebugGameplay.sqlite.
export const IMPASSABLE_NATURAL_WONDERS = new Set<string>([
  'FEATURE_DELICATE_ARCH',
  'FEATURE_DEVILSTOWER',
  'FEATURE_EVEREST',
  'FEATURE_EYJAFJALLAJOKULL',
  'FEATURE_GALAPAGOS',
  'FEATURE_GIANTS_CAUSEWAY',
  'FEATURE_IKKIL',
  'FEATURE_KILIMANJARO',
  'FEATURE_LYSEFJORDEN',
  'FEATURE_MATTERHORN',
  'FEATURE_PAITITI',
  'FEATURE_PAMUKKALE',
  'FEATURE_PIOPIOTAHI',
  'FEATURE_RORAIMA',
  'FEATURE_TORRES_DEL_PAINE',
  'FEATURE_TSINGY',
  'FEATURE_ULURU',
  'FEATURE_VESUVIUS',
  'FEATURE_YOSEMITE',
  'FEATURE_ZHANGYE_DANXIA',
])

export function spatialTileKey(x: number, y: number): string {
  return `${x},${y}`
}

export function isMountainTerrain(t: string): boolean {
  return t.length === 2 && t.endsWith('m')
}

export function isWaterTerrain(t: string): boolean {
  return t === 'c' || t === 'o'
}

export function isTileImpassable(tile: LiveMapTile): boolean {
  if (tile.f === 'ice') return true
  if (isMountainTerrain(tile.t) && tile.im !== 'IMPROVEMENT_MOUNTAIN_TUNNEL') return true
  if (tile.f?.startsWith('nw:') && IMPASSABLE_NATURAL_WONDERS.has(tile.f.slice(3))) return true
  return false
}

function unitCategoryOf(unit: Pick<ActionableUnitBrief, 'type' | 'raw_type' | 'category'>): string {
  if (unit.category) return unit.category
  const raw = unit.raw_type || unit.type
  return UNIT_TYPE_ZH[raw]?.category || 'melee'
}

/**
 * Unconditional move-target block check against the live map snapshot.
 * Never blocks unrevealed tiles (returns null) and never falsely blocks embarked land units
 * crossing water or ocean-capable naval units — those dynamic tech-dependent checks are
 * handled authoritatively by unit.lua via UnitManager.GetMoveToPath.
 */
export function getUnconditionalMoveBlockReason(
  rawMap: LiveMapSnapshot | null | undefined,
  unit: Pick<ActionableUnitBrief, 'type' | 'raw_type' | 'category'>,
  tx: number,
  ty: number,
): string | null {
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return null
  const cat = unitCategoryOf(unit)
  if (cat === 'air') return null
  const tile = rawMap.tiles.find((t) => t.x === tx && t.y === ty)
  if (!tile) return null
  if (tile.f === 'ice') return '浮冰不可通行'
  if (isMountainTerrain(tile.t) && tile.im !== 'IMPROVEMENT_MOUNTAIN_TUNNEL') {
    return `${TERRAIN_ZH[tile.t] || '山脉'}不可通行`
  }
  if (tile.f?.startsWith('nw:') && IMPASSABLE_NATURAL_WONDERS.has(tile.f.slice(3))) {
    return `自然奇观 ${tile.f.slice(3)} 不可通行`
  }
  if (cat === 'naval' && !isWaterTerrain(tile.t)) {
    const hasCity = (rawMap.cities || []).some((c) => c.x === tx && c.y === ty)
    if (!hasCity && tile.di !== 'DISTRICT_CITY_CENTER' && tile.di !== 'DISTRICT_CANAL') {
      return '海军单位无法驶入陆地'
    }
  }
  return null
}

function adjacentBlockReasonForUnit(
  tile: LiveMapTile,
  unit: ActionableUnitBrief,
  unitOnWater: boolean,
  me: number,
  playerById: Map<number, LiveMapPlayer>,
): string | null {
  if (tile.f === 'ice') return '浮冰'
  if (isMountainTerrain(tile.t) && tile.im !== 'IMPROVEMENT_MOUNTAIN_TUNNEL') {
    return TERRAIN_ZH[tile.t] || '山脉'
  }
  if (tile.f?.startsWith('nw:') && IMPASSABLE_NATURAL_WONDERS.has(tile.f.slice(3))) {
    return '不可通行奇观'
  }
  const cat = unitCategoryOf(unit)
  if (cat === 'naval') {
    if (!isWaterTerrain(tile.t) && tile.di !== 'DISTRICT_CITY_CENTER' && tile.di !== 'DISTRICT_CANAL') {
      return '陆地'
    }
  } else if (cat !== 'air') {
    if (isWaterTerrain(tile.t) && !unitOnWater) {
      return tile.t === 'c' ? '海岸' : '海洋'
    }
  }
  if (tile.ow !== undefined && tile.ow >= 0 && tile.ow !== me) {
    const owner = playerById.get(tile.ow)
    if (!owner) return '他国领土'
    if (owner.relation !== 'war' && owner.relation !== 'suzerain' && owner.kind !== 'barbarian') {
      return owner.kind === 'city_state' ? `${owner.name}领土` : `${owner.name}国境`
    }
  }
  return null
}

function formatBaseTile(tile: LiveMapTile, fogAdj = 0): BaseTileEntry {
  const entry: BaseTileEntry = {
    t: TERRAIN_ZH[tile.t] || tile.t,
  }
  if (tile.f) {
    entry.f = FEATURE_ZH[tile.f] || tile.f
  }
  if (Array.isArray(tile.ylds) && tile.ylds.length === 6) {
    const y: [number, number, number, number, number, number] = [
      Number(tile.ylds[0]) || 0,
      Number(tile.ylds[1]) || 0,
      Number(tile.ylds[2]) || 0,
      Number(tile.ylds[3]) || 0,
      Number(tile.ylds[4]) || 0,
      Number(tile.ylds[5]) || 0,
    ]
    if (y.some((v) => v !== 0)) entry.y = y
  }
  if (tile.rs) {
    entry.r = tile.rc ? `${tile.rs}(${tile.rc})` : tile.rs
  }
  if (tile.im) {
    entry.im = tile.ip ? `${tile.im}!` : tile.im
  }
  if (tile.di) entry.di = tile.di
  if (tile.wo) entry.wo = tile.wo
  if (tile.fw) entry.fw = true
  if (tile.rv && tile.rv > 0) entry.rv = true
  if (tile.ow !== undefined && tile.ow >= 0) entry.ow = tile.ow
  if (isTileImpassable(tile)) entry.pass = false
  if (fogAdj > 0) entry.fog = fogAdj
  return entry
}

function yieldSum(tile: LiveMapTile): number {
  if (!Array.isArray(tile.ylds)) return 0
  return tile.ylds.reduce((acc, v) => acc + (Number(v) || 0), 0)
}

function extraYieldSum(tile: LiveMapTile): number {
  if (!Array.isArray(tile.ylds) || tile.ylds.length < 6) return 0
  // science + culture + faith
  return (Number(tile.ylds[3]) || 0) + (Number(tile.ylds[4]) || 0) + (Number(tile.ylds[5]) || 0)
}

function tileCoordsWithinRadius(
  cx: number,
  cy: number,
  radius: number,
  width: number,
  height: number,
  wrapX: boolean,
): Array<{ x: number; y: number; dist: number }> {
  const result: Array<{ x: number; y: number; dist: number }> = []
  const seen = new Set<string>([spatialTileKey(cx, cy)])
  let frontier: Array<{ x: number; y: number }> = [{ x: cx, y: cy }]
  for (let d = 1; d <= radius; d++) {
    const next: Array<{ x: number; y: number }> = []
    for (const cur of frontier) {
      for (const n of hexNeighbors(cur.x, cur.y, width, height, wrapX)) {
        const k = spatialTileKey(n.x, n.y)
        if (seen.has(k)) continue
        seen.add(k)
        result.push({ x: n.x, y: n.y, dist: d })
        if (d < radius) next.push({ x: n.x, y: n.y })
      }
    }
    frontier = next
  }
  return result
}

function crossesRiver(from: LiveMapTile, to: LiveMapTile, dir: CompassDir): boolean {
  const fromRv = from.rv ?? 0
  const toRv = to.rv ?? 0
  switch (dir) {
    case 'E':
      return (fromRv & 1) !== 0
    case 'W':
      return (toRv & 1) !== 0
    case 'SE':
      return (fromRv & 2) !== 0
    case 'NW':
      return (toRv & 2) !== 0
    case 'SW':
      return (fromRv & 4) !== 0
    case 'NE':
      return (toRv & 4) !== 0
  }
}

function tileMoveCost(tile: LiveMapTile): number {
  if (tile.rd !== undefined && tile.rd >= 0) return 1
  let cost = 1
  if (tile.t.length === 2 && tile.t.endsWith('h')) cost += 1
  if (tile.f === 'for' || tile.f === 'jun' || tile.f === 'mar') cost += 1
  return cost
}

interface ReachNode {
  turns: number // 0-based turn offset: 0 = arrives this turn (path_turns = 1)
  mpLeft: number
  steps: number
  firstStep: string | null
  firstStepTurn: number | null
  parentKey: string | null
}

function isBetterReach(a: ReachNode, b: ReachNode): boolean {
  if (a.turns !== b.turns) return a.turns < b.turns
  if (a.mpLeft !== b.mpLeft) return a.mpLeft > b.mpLeft
  if (a.firstStepTurn !== b.firstStepTurn) return (a.firstStepTurn ?? 0) < (b.firstStepTurn ?? 0)
  return a.steps < b.steps
}

/**
 * Single-source Civ 6 terrain-weighted Dijkstra reachability map for a unit.
 * Models hills (+1 MP), woods/jungle/marsh (+1 MP), roads (1 MP, ignore rivers),
 * river crossings (consume remaining MP), and impassable/water/border obstacles.
 */
export function computeUnitReachMap(
  rawMap: LiveMapSnapshot | null | undefined,
  unit: Pick<ActionableUnitBrief, 'x' | 'y' | 'mp' | 'type' | 'raw_type' | 'category' | 'max_mp' | 'current_move_options'>,
  maxTurns = 12,
): Map<string, ReachNode> {
  const best = new Map<string, ReachNode>()
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return best
  const { width, height, wrap_x: wrapX, player: me } = rawMap
  if (width <= 0 || height <= 0) return best

  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) tileByKey.set(spatialTileKey(t.x, t.y), t)
  const playerById = new Map<number, LiveMapPlayer>()
  for (const p of rawMap.players || []) playerById.set(p.id, p)

  const startKey = spatialTileKey(unit.x, unit.y)
  const startTile = tileByKey.get(startKey)
  const unitOnWater = Boolean(startTile && isWaterTerrain(startTile.t))
  const curMp = Math.max(0, Math.round(unit.mp || 0))
  const maxMp = Math.max(1, Math.round(unit.max_mp || Math.max(2, curMp)))

  const initial: ReachNode = {
    turns: curMp > 0 ? 0 : 1,
    mpLeft: curMp > 0 ? curMp : maxMp,
    steps: 0,
    firstStep: null,
    firstStepTurn: null,
    parentKey: null,
  }
  best.set(startKey, initial)

  // Simple priority queue (map size is typically 100-1500 revealed tiles -> <1ms)
  const open: Array<{ x: number; y: number; key: string; node: ReachNode }> = [
    { x: unit.x, y: unit.y, key: startKey, node: initial },
  ]
  const unitBrief: ActionableUnitBrief = {
    id: 0,
    x: unit.x,
    y: unit.y,
    mp: curMp,
    type: unit.type,
    raw_type: unit.raw_type,
    category: unit.category,
  }

  while (open.length > 0) {
    let bestIdx = 0
    for (let i = 1; i < open.length; i++) {
      if (isBetterReach(open[i].node, open[bestIdx].node)) bestIdx = i
    }
    const cur = open[bestIdx]
    open[bestIdx] = open[open.length - 1]
    open.pop()

    const recorded = best.get(cur.key)
    if (!recorded || isBetterReach(recorded, cur.node)) continue
    if (cur.node.turns >= maxTurns) continue

    const curTile = tileByKey.get(cur.key)
    for (const n of hexNeighbors(cur.x, cur.y, width, height, wrapX)) {
      const nk = spatialTileKey(n.x, n.y)
      const nt = tileByKey.get(nk)
      if (!nt) continue
      if (adjacentBlockReasonForUnit(nt, unitBrief, unitOnWater, me, playerById) !== null) continue

      const hasRoad = (curTile?.rd !== undefined && curTile.rd >= 0) && (nt.rd !== undefined && nt.rd >= 0)
      const river = !hasRoad && curTile ? crossesRiver(curTile, nt, n.dir) : false
      const stepCost = hasRoad ? 1 : tileMoveCost(nt)

      let nextTurns = cur.node.turns
      let nextMpLeft = cur.node.mpLeft

      const liveFirstStep = cur.key === startKey && nextTurns === 0 && unit.current_move_options !== undefined
      const canMoveNow = liveFirstStep && unit.current_move_options!.some((p) => p.x === n.x && p.y === n.y)
      if (liveFirstStep && !canMoveNow) {
        nextTurns += 1
        nextMpLeft = maxMp
      }

      if (nextMpLeft === 0) {
        nextTurns += 1
        nextMpLeft = maxMp
      }

      if (river) {
        if (canMoveNow || nextMpLeft >= stepCost || nextMpLeft >= maxMp) {
          nextMpLeft = 0
        } else {
          nextTurns += 1
          nextMpLeft = 0
        }
      } else if (nextMpLeft >= stepCost) {
        nextMpLeft -= stepCost
      } else if (canMoveNow || nextMpLeft >= maxMp) {
        // Civ 6 rule: a unit with full movement can always enter an adjacent passable tile (e.g. 2 MP -> 3 MP hill+woods)
        nextMpLeft = 0
      } else {
        // Wait for next turn with full MP
        nextTurns += 1
        nextMpLeft = Math.max(0, maxMp - stepCost)
      }

      if (nextTurns >= maxTurns) continue

      const cand: ReachNode = {
        turns: nextTurns,
        mpLeft: nextMpLeft,
        steps: cur.node.steps + 1,
        firstStep: cur.node.firstStep ?? nk,
        firstStepTurn: cur.node.firstStepTurn ?? nextTurns,
        parentKey: cur.key,
      }
      const prev = best.get(nk)
      if (!prev || isBetterReach(cand, prev)) {
        best.set(nk, cand)
        open.push({ x: n.x, y: n.y, key: nk, node: cand })
      }
    }
  }

  return best
}

/**
 * Reusable spatial query tool: check whether a unit can reach (targetX, targetY)
 * over revealed passable terrain, returning terrain-weighted turns, first waypoint,
 * and optional minimum hex distance to visible combat hostiles along target & route.
 */
export function checkUnitPath(
  rawMap: LiveMapSnapshot | null | undefined,
  unit: Pick<ActionableUnitBrief, 'x' | 'y' | 'mp' | 'type' | 'raw_type' | 'category' | 'max_mp' | 'current_move_options'>,
  targetX: number,
  targetY: number,
  maxTurns = 12,
  visibleHostiles?: Array<{ x: number; y: number; type?: string }>,
): UnitPathEstimate {
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) {
    return { reachable: false, reason: '缺少实时地图快照' }
  }
  const blockReason = getUnconditionalMoveBlockReason(rawMap, unit, targetX, targetY)
  if (blockReason) return { reachable: false, reason: blockReason }

  const wrapWidth = rawMap.wrap_x ? rawMap.width : undefined
  const combatHostiles = (visibleHostiles || []).filter(
    (h) => UNIT_TYPE_ZH[h.type || '']?.category !== 'civilian',
  )
  const minHostileDistAt = (pos: { x: number; y: number }): number | undefined => {
    if (combatHostiles.length === 0) return undefined
    let best = Infinity
    for (const h of combatHostiles) {
      const d = hexDistance(pos, h, wrapWidth)
      if (d < best) best = d
    }
    return Number.isFinite(best) ? best : undefined
  }

  if (unit.x === targetX && unit.y === targetY) {
    const hDist = minHostileDistAt({ x: targetX, y: targetY })
    return {
      reachable: true,
      path_steps: 0,
      path_turns: 0,
      starts_this_turn: unit.mp > 0,
      arrival_mp: unit.mp,
      ...(hDist !== undefined ? { target_min_hostile_dist: hDist, path_min_hostile_dist: hDist } : {}),
    }
  }
  const reachMap = computeUnitReachMap(rawMap, unit, maxTurns)
  const targetKey = spatialTileKey(targetX, targetY)
  const hit = reachMap.get(targetKey)
  if (!hit) return { reachable: false, reason: '已探索陆路/水路不可达或超出寻路上限' }

  let targetHostileDist: number | undefined
  let pathHostileDist: number | undefined
  if (combatHostiles.length > 0) {
    targetHostileDist = minHostileDistAt({ x: targetX, y: targetY })
    pathHostileDist = targetHostileDist
    let curKey: string | null = hit.parentKey
    const startKey = spatialTileKey(unit.x, unit.y)
    let guard = 0
    while (curKey && curKey !== startKey && guard++ < 64) {
      const [px, py] = curKey.split(',').map(Number)
      if (Number.isInteger(px) && Number.isInteger(py)) {
        const d = minHostileDistAt({ x: px, y: py })
        if (d !== undefined && (pathHostileDist === undefined || d < pathHostileDist)) {
          pathHostileDist = d
        }
      }
      curKey = reachMap.get(curKey)?.parentKey ?? null
    }
  }

  return {
    reachable: true,
    path_steps: hit.steps,
    path_turns: hit.turns + 1,
    starts_this_turn: hit.firstStepTurn === 0,
    arrival_mp: hit.mpLeft,
    ...(hit.firstStep ? { first_step: hit.firstStep } : {}),
    ...(targetHostileDist !== undefined ? { target_min_hostile_dist: targetHostileDist } : {}),
    ...(pathHostileDist !== undefined ? { path_min_hostile_dist: pathHostileDist } : {}),
  }
}

export type MapTileFilterKind =
  | 'fog_boundary'
  | 'resource'
  | 'high_yield'
  | 'choppable'
  | 'poi'
  | 'wonder'

/**
 * Reusable general-purpose spatial search tool: filter revealed tiles objectively
 * by kind and optional spatial radius/ownership, ordered purely by geometry (no heuristic score).
 */
export function findMapTiles(
  rawMap: LiveMapSnapshot | null | undefined,
  opts: {
    kind: MapTileFilterKind
    near_x?: number
    near_y?: number
    max_dist?: number
    owned_only?: boolean
    unowned_only?: boolean
    limit?: number
  },
): {
  kind: MapTileFilterKind
  total_matched: number
  tiles: Record<string, BaseTileEntry>
  order: string[]
} {
  const empty = { kind: opts.kind, total_matched: 0, tiles: {}, order: [] }
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return empty
  const { width, height, wrap_x: wrapX, player: me } = rawMap
  if (width <= 0 || height <= 0) return empty
  const wrapWidth = wrapX ? width : undefined

  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) tileByKey.set(spatialTileKey(t.x, t.y), t)

  const fogAdjAt = (tile: LiveMapTile): number => {
    let n = 0
    for (const nb of hexNeighbors(tile.x, tile.y, width, height, wrapX)) {
      if (!tileByKey.has(spatialTileKey(nb.x, nb.y))) n++
    }
    return n
  }

  const hasAnchor = Number.isInteger(opts.near_x) && Number.isInteger(opts.near_y)
  const anchor = hasAnchor ? { x: opts.near_x as number, y: opts.near_y as number } : null
  const maxDist = Number.isInteger(opts.max_dist) && (opts.max_dist as number) > 0 ? (opts.max_dist as number) : null
  const limit = Math.max(1, Math.min(40, Number.isInteger(opts.limit) ? (opts.limit as number) : 20))

  const matches: Array<{ key: string; tile: LiveMapTile; dist: number; fogAdj: number }> = []
  for (const tile of rawMap.tiles) {
    if (opts.owned_only && tile.ow !== me) continue
    if (opts.unowned_only && tile.ow !== undefined && tile.ow >= 0) continue

    const dist = anchor ? hexDistance(anchor, tile, wrapWidth) : 0
    if (maxDist !== null && anchor && dist > maxDist) continue

    const fogAdj = fogAdjAt(tile)
    let matched = false
    switch (opts.kind) {
      case 'fog_boundary':
        matched = fogAdj > 0 && !isTileImpassable(tile) && !isWaterTerrain(tile.t)
        break
      case 'resource':
        matched = Boolean(tile.rs)
        break
      case 'high_yield': {
        const extra = extraYieldSum(tile)
        const total = yieldSum(tile)
        const gold = Array.isArray(tile.ylds) ? Number(tile.ylds[2]) || 0 : 0
        matched = extra > 0 || gold >= 3 || total >= 5
        break
      }
      case 'choppable':
        matched =
          tile.f === 'for' ||
          tile.f === 'jun' ||
          tile.f === 'mar' ||
          (Boolean(tile.rs) && tile.rc === 'B')
        break
      case 'poi':
        matched = tile.im === 'IMPROVEMENT_GOODY_HUT' || tile.im === 'IMPROVEMENT_BARBARIAN_CAMP'
        break
      case 'wonder':
        matched = Boolean(tile.f?.startsWith('nw:') || tile.wo)
        break
    }
    if (matched) matches.push({ key: spatialTileKey(tile.x, tile.y), tile, dist, fogAdj })
  }

  // Pure geometric ordering (distance to anchor when given, else coordinate order — zero heuristic scoring)
  matches.sort((a, b) => a.dist - b.dist || a.key.localeCompare(b.key))
  const sliced = matches.slice(0, limit)
  const tilesOut: Record<string, BaseTileEntry> = {}
  const order: string[] = []
  for (const m of sliced) {
    tilesOut[m.key] = formatBaseTile(m.tile, m.fogAdj)
    order.push(m.key)
  }
  return { kind: opts.kind, total_matched: matches.length, tiles: tilesOut, order }
}

/**
 * Reusable spatial query tool: return normalized BaseTileEntry records around (cx, cy).
 */
export function queryMapRegion(
  rawMap: LiveMapSnapshot | null | undefined,
  cx: number,
  cy: number,
  radius = 3,
): Record<string, BaseTileEntry> {
  const out: Record<string, BaseTileEntry> = {}
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return out
  const { width, height, wrap_x: wrapX } = rawMap
  if (width <= 0 || height <= 0) return out
  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) tileByKey.set(spatialTileKey(t.x, t.y), t)

  const fogCountAt = (x: number, y: number): number => {
    let n = 0
    for (const nb of hexNeighbors(x, y, width, height, wrapX)) {
      if (!tileByKey.has(spatialTileKey(nb.x, nb.y))) n++
    }
    return n
  }

  const centerKey = spatialTileKey(cx, cy)
  const center = tileByKey.get(centerKey)
  if (center) out[centerKey] = formatBaseTile(center, fogCountAt(cx, cy))
  for (const rel of tileCoordsWithinRadius(cx, cy, Math.max(1, Math.min(6, radius)), width, height, wrapX)) {
    const k = spatialTileKey(rel.x, rel.y)
    const t = tileByKey.get(k)
    if (t) out[k] = formatBaseTile(t, fogCountAt(rel.x, rel.y))
  }
  return out
}

/**
 * Reusable spatial query tool: compute objective 1-2 ring yields and resources for a candidate city site.
 */
export function previewCitySite(
  rawMap: LiveMapSnapshot | null | undefined,
  cx: number,
  cy: number,
): {
  center: string
  fresh_water: boolean
  coastal: boolean
  ring1_yields: [number, number, number, number, number, number]
  ring2_extra_yields: { science: number; culture: number; faith: number }
  resources: string[]
} | null {
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return null
  const { width, height, wrap_x: wrapX, player: me } = rawMap
  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) tileByKey.set(spatialTileKey(t.x, t.y), t)
  const centerTile = tileByKey.get(spatialTileKey(cx, cy))
  if (!centerTile) return null

  const r1: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  let r2Sci = 0
  let r2Cul = 0
  let r2Faith = 0
  let coastal = false
  const resources: string[] = []

  for (const rel of tileCoordsWithinRadius(cx, cy, 2, width, height, wrapX)) {
    const k = spatialTileKey(rel.x, rel.y)
    const tile = tileByKey.get(k)
    if (!tile) continue
    if (rel.dist === 1 && tile.t === 'c') coastal = true
    if (tile.ow !== undefined && tile.ow >= 0 && tile.ow !== me) continue
    if (Array.isArray(tile.ylds) && tile.ylds.length === 6) {
      if (rel.dist === 1) {
        for (let i = 0; i < 6; i++) r1[i] += Number(tile.ylds[i]) || 0
      }
      r2Sci += Number(tile.ylds[3]) || 0
      r2Cul += Number(tile.ylds[4]) || 0
      r2Faith += Number(tile.ylds[5]) || 0
    }
    if (tile.rs) resources.push(k)
  }

  return {
    center: spatialTileKey(cx, cy),
    fresh_water: Boolean(centerTile.fw),
    coastal,
    ring1_yields: r1,
    ring2_extra_yields: { science: r2Sci, culture: r2Cul, faith: r2Faith },
    resources,
  }
}

/**
 * Build a normalized, deduplicated tile_base (single source of truth) plus relational
 * coordinate references for cities, units, settler sites, and map-wide high-yield/resource hotspots.
 */
export function buildSpatialBase(params: {
  rawMap: LiveMapSnapshot | null | undefined
  inspect: LiveInspectResult
  actionableUnits: ActionableUnitBrief[]
  explorationTargets?: UnitExplorationEntry[]
  maxBaseTiles?: number
}): SpatialBaseResult | null {
  const { rawMap, inspect, actionableUnits, explorationTargets, maxBaseTiles = 320 } = params
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return null

  const { width, height, wrap_x: wrapX, player: me } = rawMap
  if (width <= 0 || height <= 0) return null
  const wrapWidth = wrapX ? width : undefined

  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) {
    tileByKey.set(spatialTileKey(t.x, t.y), t)
  }
  const playerById = new Map<number, LiveMapPlayer>()
  for (const p of rawMap.players || []) {
    playerById.set(p.id, p)
  }

  const coreKeys = new Set<string>()
  const addKey = (x: number, y: number) => {
    const k = spatialTileKey(x, y)
    if (tileByKey.has(k)) coreKeys.add(k)
  }

  // Own cities and city-center lookup
  const ownCities = Object.entries(inspect.cities || {})
    .filter(([, c]) => typeof c.x === 'number' && typeof c.y === 'number')
    .map(([id, c]) => ({ id: Number(id), idStr: id, x: c.x as number, y: c.y as number }))
  const ownCityCenterKeys = new Set<string>(ownCities.map((c) => spatialTileKey(c.x, c.y)))
  const allCityCenterKeys = new Set<string>([
    ...ownCityCenterKeys,
    ...(rawMap.cities || []).map((c) => spatialTileKey(c.x, c.y)),
  ])

  // Track which city works or owns each plot from inspect.city_tiles
  const workedByAnyCity = new Set<string>()
  const knownOwnerCity = new Map<string, number>()
  const swappableIntoCity = new Map<number, Set<string>>()

  for (const [cidStr, ct] of Object.entries(inspect.city_tiles || {})) {
    const cid = Number(cidStr)
    for (const w of ct.worked_tiles || []) {
      const k = spatialTileKey(w.x, w.y)
      workedByAnyCity.add(k)
      knownOwnerCity.set(k, cid)
      addKey(w.x, w.y)
    }
    for (const p of ct.purchasable_plots || []) {
      addKey(p.x, p.y)
    }
    const swapSet = new Set<string>()
    for (const s of ct.swappable_plots || []) {
      const k = spatialTileKey(s.x, s.y)
      swapSet.add(k)
      if (!knownOwnerCity.has(k) && Number.isFinite(s.owner_city_id)) {
        knownOwnerCity.set(k, s.owner_city_id)
      }
      addKey(s.x, s.y)
    }
    swappableIntoCity.set(cid, swapSet)
  }

  // Ring-1 tiles always belong to their city (cannot be swapped away in Civ 6).
  for (const city of ownCities) {
    knownOwnerCity.set(spatialTileKey(city.x, city.y), city.id)
    for (const n of hexNeighbors(city.x, city.y, width, height, wrapX)) {
      const k = spatialTileKey(n.x, n.y)
      const tile = tileByKey.get(k)
      if (tile?.ow === me && !knownOwnerCity.has(k)) {
        knownOwnerCity.set(k, city.id)
      }
    }
  }

  // Build relational city_tiles referencing tile_base
  const cityTilesOut: Record<string, EnrichedCityTileRelation> = {}
  const allCityIds = new Set<string>([
    ...ownCities.map((c) => c.idStr),
    ...Object.keys(inspect.city_tiles || {}),
  ])

  for (const cidStr of allCityIds) {
    const cid = Number(cidStr)
    const existing = inspect.city_tiles?.[cidStr]
    const city = ownCities.find((c) => c.idStr === cidStr)
    const idleWorkable: Array<{ key: string; dist: number }> = []
    const ownedResources: string[] = []
    const ring3UnownedResources: string[] = []

    if (city) {
      addKey(city.x, city.y)
      const centerTile = tileByKey.get(spatialTileKey(city.x, city.y))
      if (centerTile?.rs) ownedResources.push(spatialTileKey(city.x, city.y))

      const swapSet = swappableIntoCity.get(cid)
      for (const rel of tileCoordsWithinRadius(city.x, city.y, 3, width, height, wrapX)) {
        const k = spatialTileKey(rel.x, rel.y)
        const tile = tileByKey.get(k)
        if (!tile) continue
        addKey(rel.x, rel.y)

        if (tile.ow === me) {
          // Determine whether this owned plot belongs to `city`
          let ownerCid = knownOwnerCity.get(k)
          if (ownerCid === undefined) {
            if (swapSet?.has(k)) {
              ownerCid = -1
            } else {
              // Fall back to nearest own city when not explicitly marked swappable
              let bestCid = city.id
              let bestDist = rel.dist
              for (const other of ownCities) {
                if (other.id === city.id) continue
                const od = hexDistance(other, rel, wrapWidth)
                if (od < bestDist || (od === bestDist && other.id < bestCid)) {
                  bestDist = od
                  bestCid = other.id
                }
              }
              ownerCid = bestCid
            }
          }

          if (ownerCid === cid) {
            if (tile.rs) ownedResources.push(k)
            const hasBlockingOverlay =
              allCityCenterKeys.has(k) ||
              Boolean(tile.wo) ||
              Boolean(tile.di && tile.di !== 'DISTRICT_CITY_CENTER')
            if (!workedByAnyCity.has(k) && !isTileImpassable(tile) && !hasBlockingOverlay) {
              idleWorkable.push({ key: k, dist: rel.dist })
            }
          }
        } else if ((tile.ow === undefined || tile.ow < 0) && tile.rs) {
          ring3UnownedResources.push(k)
        }
      }
    }

    idleWorkable.sort((a, b) => a.dist - b.dist || a.key.localeCompare(b.key))
    cityTilesOut[cidStr] = {
      ...(city ? { center: spatialTileKey(city.x, city.y) } : {}),
      worked_tiles: existing?.worked_tiles || [],
      idle_workable_tiles: idleWorkable.map((item) => item.key),
      owned_resources: [...new Set(ownedResources)],
      ring3_unowned_resources: [...new Set(ring3UnownedResources)],
      purchasable_plots: existing?.purchasable_plots || [],
      swappable_plots: existing?.swappable_plots || [],
    }
  }

  // Unit spatial relations for ALL actionable units (including settlers & builders!)
  const unitRelations = new Map<number, UnitSpatialRelation>()
  for (const u of actionableUnits) {
    addKey(u.x, u.y)
    const startTile = tileByKey.get(spatialTileKey(u.x, u.y))
    const unitOnWater = Boolean(startTile && isWaterTerrain(startTile.t))
    const adjacentBlocked: string[] = []
    const nearbyImpassable: string[] = []

    for (const n of hexNeighbors(u.x, u.y, width, height, wrapX)) {
      const k = spatialTileKey(n.x, n.y)
      const nt = tileByKey.get(k)
      if (!nt) continue
      addKey(n.x, n.y)
      const reason = adjacentBlockReasonForUnit(nt, u, unitOnWater, me, playerById)
      if (reason) adjacentBlocked.push(`${n.dir}:${reason}(${n.x},${n.y})`)
    }

    for (const rel of tileCoordsWithinRadius(u.x, u.y, 2, width, height, wrapX)) {
      const k = spatialTileKey(rel.x, rel.y)
      const nt = tileByKey.get(k)
      if (!nt) continue
      addKey(rel.x, rel.y)
      if (rel.dist === 2 && isTileImpassable(nt)) {
        nearbyImpassable.push(k)
      }
    }

    if (adjacentBlocked.length > 0 || nearbyImpassable.length > 0) {
      unitRelations.set(u.id, {
        ...(adjacentBlocked.length > 0 ? { adjacent_blocked: adjacentBlocked } : {}),
        ...(nearbyImpassable.length > 0 ? { nearby_impassable: nearbyImpassable } : {}),
      })
    }
  }

  // Include builder tasks, placement candidates, and exploration targets in tile_base
  for (const bt of inspect.builder_tasks || []) {
    addKey(bt.x, bt.y)
    for (const t of bt.nearby_targets || []) addKey(t.x, t.y)
    for (const t of bt.nearby_chops || []) addKey(t.x, t.y)
  }
  for (const pc of inspect.placement_candidates || []) {
    for (const item of pc.items || []) {
      for (const t of item.valid_tiles || []) addKey(t.x, t.y)
    }
  }
  for (const et of explorationTargets || []) {
    for (const p of et.nearby_pois || []) {
      addKey(p.x, p.y)
      if (p.step_to) addKey(p.step_to[0], p.step_to[1])
    }
    for (const f of et.frontier_targets || []) addKey(f.x, f.y)
  }

  // Precompute terrain-weighted Dijkstra reach maps for actionable settlers and builders
  const reachMapByUnit = new Map<number, Map<string, ReachNode>>()
  const actionableById = new Map<number, ActionableUnitBrief>(actionableUnits.map((u) => [u.id, u]))
  const getReachMap = (uid: number): Map<string, ReachNode> | null => {
    const u = actionableById.get(uid)
    if (!u) return null
    let cached = reachMapByUnit.get(uid)
    if (!cached) {
      cached = computeUnitReachMap(rawMap, { ...u, current_move_options: inspect.unit_move_options?.[String(uid)] }, 12)
      reachMapByUnit.set(uid, cached)
    }
    return cached
  }

  // Enrich both improvement and chop destinations with the same movement estimates.
  const enrichedBuilderTasks = (inspect.builder_tasks || []).map((bt) => {
    const reachMap = getReachMap(bt.unit_id)
    if (!reachMap) return bt
    const estimate = (t: { x: number; y: number }): UnitPathEstimate => {
      const hit = reachMap.get(spatialTileKey(t.x, t.y))
      if (!hit) return { reachable: false }
      return {
        reachable: true,
        path_steps: hit.steps,
        path_turns: hit.turns + 1,
        starts_this_turn: hit.firstStepTurn === 0,
        arrival_mp: hit.mpLeft,
      }
    }
    return {
      ...bt,
      nearby_targets: bt.nearby_targets.map((t) => ({ ...t, ...estimate(t) })),
      nearby_chops: bt.nearby_chops?.map((t) => ({ ...t, ...estimate(t) })),
    }
  })

  // Enrich settler_sites with true 6-yield ring1 totals, ring2 extra yields, AND terrain-weighted path_turns
  const enrichedSettlerSites = (inspect.settler_sites || []).map((site) => {
    addKey(site.x, site.y)
    const r1: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
    let r2Sci = 0
    let r2Cul = 0
    let r2Faith = 0
    let anyR1Tile = false

    for (const rel of tileCoordsWithinRadius(site.x, site.y, 2, width, height, wrapX)) {
      const tile = tileByKey.get(spatialTileKey(rel.x, rel.y))
      if (!tile) continue
      if (tile.ow !== undefined && tile.ow >= 0 && tile.ow !== me) continue
      if (Array.isArray(tile.ylds) && tile.ylds.length === 6) {
        if (rel.dist === 1) {
          anyR1Tile = true
          for (let i = 0; i < 6; i++) r1[i] += Number(tile.ylds[i]) || 0
        }
        r2Sci += Number(tile.ylds[3]) || 0
        r2Cul += Number(tile.ylds[4]) || 0
        r2Faith += Number(tile.ylds[5]) || 0
      }
      if (rel.dist === 1 && (extraYieldSum(tile) > 0 || tile.rs)) {
        addKey(rel.x, rel.y)
      }
    }

    const reachMap = getReachMap(site.unit_id)
    const hit = reachMap?.get(spatialTileKey(site.x, site.y))
    if (hit?.firstStep) {
      const [fx, fy] = hit.firstStep.split(',').map(Number)
      if (Number.isInteger(fx) && Number.isInteger(fy)) addKey(fx, fy)
    }

    const { ring1_food: _rf, ring1_prod: _rp, ...siteRest } = site
    return {
      ...(anyR1Tile ? siteRest : site),
      ...(anyR1Tile ? { ring1_yields: r1 } : {}),
      ...(r2Sci + r2Cul + r2Faith > 0
        ? { ring2_extra_yields: { science: r2Sci, culture: r2Cul, faith: r2Faith } }
        : {}),
      ...(reachMap
        ? hit
          ? {
              reachable: true,
              path_steps: hit.steps,
              path_turns: hit.turns + 1,
              starts_this_turn: hit.firstStepTurn === 0,
              ...(hit.firstStep ? { first_step: hit.firstStep } : {}),
            }
          : { reachable: false }
        : {}),
    }
  })

  // Map-wide objective overview: fog boundary, POIs, natural wonders, high-yield anomalies, unclaimed resources
  const naturalWonderKeys: string[] = []
  const highYieldCandidates: Array<{ key: string; extra: number; total: number }> = []
  const unclaimedResourceCandidates: Array<{ key: string; dist: number; isLuxOrStrat: boolean }> = []
  const landBoundaryCandidates: Array<{ key: string; dist: number; fogAdj: number }> = []
  const waterBoundaryCandidates: Array<{ key: string; dist: number; fogAdj: number }> = []
  const poiCandidates: Array<{ kind: 'goody_hut' | 'barbarian_camp'; tile: string; dist: number }> = []
  const fogAdjByKey = new Map<string, number>()

  const anchors = [
    ...actionableUnits.map((u) => ({ x: u.x, y: u.y })),
    ...ownCities.map((c) => ({ x: c.x, y: c.y })),
  ]
  const minAnchorDist = (pos: { x: number; y: number }): number => {
    let best = 999
    for (const a of anchors) {
      const d = hexDistance(a, pos, wrapWidth)
      if (d < best) best = d
    }
    return best
  }
  const hasWaterActor = actionableUnits.some((u) => {
    const cat = unitCategoryOf(u)
    if (cat === 'naval') return true
    const st = tileByKey.get(spatialTileKey(u.x, u.y))
    return Boolean(st && isWaterTerrain(st.t))
  })
  const isClosedForeignBorder = (tile: LiveMapTile): boolean => {
    if (tile.ow === undefined || tile.ow < 0 || tile.ow === me) return false
    const owner = playerById.get(tile.ow)
    if (!owner) return true
    return owner.relation !== 'war' && owner.relation !== 'suzerain' && owner.kind !== 'barbarian'
  }

  for (const tile of rawMap.tiles) {
    const k = spatialTileKey(tile.x, tile.y)
    let fogAdj = 0
    for (const n of hexNeighbors(tile.x, tile.y, width, height, wrapX)) {
      if (!tileByKey.has(spatialTileKey(n.x, n.y))) fogAdj++
    }
    if (fogAdj > 0) {
      fogAdjByKey.set(k, fogAdj)
      if (!isTileImpassable(tile) && !isClosedForeignBorder(tile)) {
        const d = minAnchorDist(tile)
        if (isWaterTerrain(tile.t)) {
          if (hasWaterActor) waterBoundaryCandidates.push({ key: k, dist: d, fogAdj })
        } else {
          landBoundaryCandidates.push({ key: k, dist: d, fogAdj })
        }
      }
    }

    if (tile.im === 'IMPROVEMENT_GOODY_HUT' || tile.im === 'IMPROVEMENT_BARBARIAN_CAMP') {
      poiCandidates.push({
        kind: tile.im === 'IMPROVEMENT_GOODY_HUT' ? 'goody_hut' : 'barbarian_camp',
        tile: k,
        dist: minAnchorDist(tile),
      })
      coreKeys.add(k)
    }

    if (tile.f?.startsWith('nw:')) {
      naturalWonderKeys.push(k)
      coreKeys.add(k)
    }
    const unowned = tile.ow === undefined || tile.ow < 0
    if (unowned) {
      const extra = extraYieldSum(tile)
      const total = yieldSum(tile)
      const gold = Array.isArray(tile.ylds) ? Number(tile.ylds[2]) || 0 : 0
      if (extra > 0 || gold >= 3 || total >= 5) {
        highYieldCandidates.push({ key: k, extra, total })
      }
      if (tile.rs && (tile.rc === 'L' || tile.rc === 'S')) {
        unclaimedResourceCandidates.push({ key: k, dist: minAnchorDist(tile), isLuxOrStrat: true })
      }
    }
  }

  landBoundaryCandidates.sort((a, b) => a.dist - b.dist || b.fogAdj - a.fogAdj || a.key.localeCompare(b.key))
  waterBoundaryCandidates.sort((a, b) => a.dist - b.dist || b.fogAdj - a.fogAdj || a.key.localeCompare(b.key))
  poiCandidates.sort((a, b) => a.dist - b.dist || a.tile.localeCompare(b.tile))
  highYieldCandidates.sort((a, b) => b.extra - a.extra || b.total - a.total || a.key.localeCompare(b.key))
  unclaimedResourceCandidates.sort((a, b) => a.dist - b.dist || a.key.localeCompare(b.key))

  const fogBoundaryKeys = landBoundaryCandidates.slice(0, 120).map((x) => x.key)
  const waterFogBoundaryKeys = waterBoundaryCandidates.slice(0, 60).map((x) => x.key)
  const pois: SpatialPoi[] = poiCandidates.slice(0, 16).map(({ kind, tile }) => ({ kind, tile }))
  const highYieldKeys = highYieldCandidates.slice(0, 24).map((x) => x.key)
  const unclaimedResourceKeys = unclaimedResourceCandidates.slice(0, 30).map((x) => x.key)

  // Assemble final deduplicated tile_base within token budget (core keys always kept)
  const finalKeys = new Set<string>(coreKeys)
  for (const k of [...highYieldKeys, ...unclaimedResourceKeys, ...fogBoundaryKeys]) {
    if (finalKeys.size >= maxBaseTiles) break
    if (tileByKey.has(k)) finalKeys.add(k)
  }

  const tileBase: Record<string, BaseTileEntry> = {}
  for (const k of [...finalKeys].sort()) {
    const tile = tileByKey.get(k)
    if (tile) tileBase[k] = formatBaseTile(tile, fogAdjByKey.get(k) ?? 0)
  }

  return {
    legend: {
      coords: 'x,y (+x=东, +y=北, 六角格)',
      y: '[粮,产,金,科,文,信]',
      pass: 'false=不可通行(山脉/浮冰/奇观)',
      fog: '相邻未探索黑雾格数(仅边界格出现)',
      path: 'path_steps=绕障实际步数, path_turns=按地形/河流加权的到达回合数(1=本回合到达), starts_this_turn=本回合预计能迈出首步, arrival_mp=预计到达时剩余移动力',
    },
    tile_base: tileBase,
    city_tiles: cityTilesOut,
    unit_relations: unitRelations,
    settler_sites: enrichedSettlerSites,
    builder_tasks: enrichedBuilderTasks,
    map_overview: {
      fog_boundary: fogBoundaryKeys,
      ...(waterFogBoundaryKeys.length > 0 ? { water_fog_boundary: waterFogBoundaryKeys } : {}),
      pois,
      high_yield_tiles: highYieldKeys.filter((k) => Boolean(tileBase[k])),
      natural_wonders: [...new Set(naturalWonderKeys)],
      unclaimed_resources: unclaimedResourceKeys.filter((k) => Boolean(tileBase[k])),
    },
  }
}
