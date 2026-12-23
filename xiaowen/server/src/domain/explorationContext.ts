import type { LiveMapPlayer, LiveMapSnapshot, LiveMapTile } from '../bridge/mcpClient.js'
import { UNIT_TYPE_ZH } from './i18n.js'
import { hexDistance, type Frame, type SafetyWorld } from '../learning/policy.js'

export type CompassDir = 'E' | 'NE' | 'NW' | 'W' | 'SW' | 'SE'

export interface UnitPositionRecord {
  turn: number
  x: number
  y: number
}

export interface UnitMovementHistory {
  unit_id: number
  recent_positions: UnitPositionRecord[]
  previous_position?: [number, number]
  last_direction?: CompassDir
  turns_stationary: number
  visited_tiles: Array<[number, number]>
  oscillation_detected: boolean
  oscillation_note?: string
}

export interface ExplorationPoi {
  kind: 'goody_hut' | 'barbarian_camp'
  x: number
  y: number
  distance: number
  step_to?: [number, number]
  min_hostile_dist?: number
}

export interface FrontierCandidate {
  x: number
  y: number
  direction: CompassDir
  distance: number
  unrevealed_nearby: number
  terrain: string
  feature?: string
  continues_heading?: boolean
  recently_visited: boolean
  ally_nearby?: boolean
  min_hostile_dist?: number
  toward_frontier?: [number, number]
  frontier_distance?: number
  frontier_unrevealed?: number
}

export interface UnitExplorationEntry {
  unit_id: number
  pos: [number, number]
  last_direction?: CompassDir
  visited_tiles?: Array<[number, number]>
  adjacent_blocked?: string[]
  nearby_pois?: ExplorationPoi[]
  frontier_targets: FrontierCandidate[]
  fully_explored_nearby?: boolean
}

export interface ActionableUnitBrief {
  id: number
  x: number
  y: number
  mp: number
  max_mp?: number
  current_move_options?: Array<{ x: number; y: number }>
  type: string
  raw_type?: string
  category?: string
}

export interface BlockedMoveHint {
  action_code: string
  unit_id?: number
  x?: number
  y?: number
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

const COMPASS_ORDER: CompassDir[] = ['E', 'NE', 'NW', 'W', 'SW', 'SE']

const OPPOSITE_DIR: Record<CompassDir, CompassDir> = {
  E: 'W',
  W: 'E',
  NE: 'SW',
  SW: 'NE',
  NW: 'SE',
  SE: 'NW',
}

const ALIGNED_DIRS: Record<CompassDir, Set<CompassDir>> = {
  E: new Set(['E', 'NE', 'SE']),
  NE: new Set(['NE', 'E', 'NW']),
  NW: new Set(['NW', 'NE', 'W']),
  W: new Set(['W', 'NW', 'SW']),
  SW: new Set(['SW', 'W', 'SE']),
  SE: new Set(['SE', 'SW', 'E']),
}

const OCEAN_CAPABLE_NAVAL_TYPES = new Set([
  'UNIT_CARAVEL',
  'UNIT_PRIVATEER',
  'UNIT_FRIGATE',
  'UNIT_IRONCLAD',
  'UNIT_DESTROYER',
  'UNIT_BATTLESHIP',
  'UNIT_SUBMARINE',
  'UNIT_NUCLEAR_SUBMARINE',
  'UNIT_AIRCRAFT_CARRIER',
  'UNIT_MISSILE_CRUISER',
  'UNIT_ENGLISH_SEADOG',
  'UNIT_BRAZILIAN_MINAS_GERAES',
  'UNIT_GERMAN_UBOAT',
  'UNIT_DUTCH_ZEVEN_PROVINCIEN',
  'UNIT_OTTOMAN_BARBARY_CORSAIR',
  'UNIT_PORTUGUESE_NAU',
  'UNIT_NORWEGIAN_LONGSHIP',
])

function tileKey(x: number, y: number): string {
  return `${x},${y}`
}

export function normalizeX(x: number, width: number, wrapX: boolean): number {
  if (!wrapX || width <= 0) return x
  return ((x % width) + width) % width
}

export function hexNeighbors(
  x: number,
  y: number,
  width: number,
  height: number,
  wrapX: boolean,
): Array<{ x: number; y: number; dir: CompassDir }> {
  const isOdd = (y & 1) !== 0
  const offsets: Array<[number, number, CompassDir]> = isOdd
    ? [
        [1, 0, 'E'],
        [1, 1, 'NE'],
        [0, 1, 'NW'],
        [-1, 0, 'W'],
        [0, -1, 'SW'],
        [1, -1, 'SE'],
      ]
    : [
        [1, 0, 'E'],
        [0, 1, 'NE'],
        [-1, 1, 'NW'],
        [-1, 0, 'W'],
        [-1, -1, 'SW'],
        [0, -1, 'SE'],
      ]
  const out: Array<{ x: number; y: number; dir: CompassDir }> = []
  for (const [dx, dy, dir] of offsets) {
    const ny = y + dy
    if (ny < 0 || ny >= height) continue
    const nx = normalizeX(x + dx, width, wrapX)
    if (!wrapX && (nx < 0 || nx >= width)) continue
    out.push({ x: nx, y: ny, dir })
  }
  return out
}

export function compassDirection(
  from: { x: number; y: number },
  to: { x: number; y: number },
  wrapWidth?: number,
): CompassDir {
  let dx = to.x - from.x
  if (wrapWidth && wrapWidth > 0) {
    while (dx > wrapWidth / 2) dx -= wrapWidth
    while (dx < -wrapWidth / 2) dx += wrapWidth
  }
  const wx = dx + (((to.y & 1) !== 0 ? 0.5 : 0) - ((from.y & 1) !== 0 ? 0.5 : 0))
  const wy = (to.y - from.y) * 0.8660254
  const deg = (Math.atan2(wy, wx) * 180) / Math.PI
  if (deg >= -30 && deg < 30) return 'E'
  if (deg >= 30 && deg < 90) return 'NE'
  if (deg >= 90 && deg < 150) return 'NW'
  if (deg >= 150 || deg < -150) return 'W'
  if (deg >= -150 && deg < -90) return 'SW'
  return 'SE'
}

export function isOppositeDir(a: CompassDir, b: CompassDir): boolean {
  return OPPOSITE_DIR[a] === b
}

function isAlignedDir(a: CompassDir, b: CompassDir): boolean {
  return ALIGNED_DIRS[a].has(b)
}

function unitCategoryOf(unit: Pick<ActionableUnitBrief, 'type' | 'raw_type' | 'category'>): string {
  if (unit.category) return unit.category
  const raw = unit.raw_type || unit.type
  return UNIT_TYPE_ZH[raw]?.category || 'melee'
}

function isExploringUnit(unit: ActionableUnitBrief): boolean {
  if (unit.mp <= 0) return false
  const cat = unitCategoryOf(unit)
  if (['civilian', 'support', 'air'].includes(cat)) return false
  const raw = unit.raw_type || unit.type
  if (
    raw === 'UNIT_BUILDER' ||
    raw === 'UNIT_SETTLER' ||
    raw === 'UNIT_TRADER' ||
    raw === 'UNIT_SPY' ||
    /^UNIT_GREAT_/.test(raw)
  ) {
    return false
  }
  return true
}

function isMountain(t: string): boolean {
  return t.length === 2 && t.endsWith('m')
}

function isHill(t: string): boolean {
  return t.length === 2 && t.endsWith('h')
}

function isWater(t: string): boolean {
  return t === 'c' || t === 'o'
}

type ObservedUnitStep = {
  action_code: string
  parameters: Record<string, unknown>
  status?: string
  summary?: string
  evidence?: Record<string, unknown>
}

function extractMovePositions(
  executedSteps?: ObservedUnitStep[],
): Map<number, Array<[number, number]>> {
  const map = new Map<number, Array<[number, number]>>()
  if (!executedSteps?.length) return map
  for (const step of executedSteps) {
    if (step.action_code !== 'move_unit' || (step.status !== undefined && step.status !== 'confirmed')) continue
    const uid = Number(step.parameters?.unit_id)
    if (!Number.isFinite(uid)) continue
    const list = map.get(uid) ?? []
    const validPosition = (p: unknown): p is [number, number] =>
      Array.isArray(p) && p.length === 2 && p.every(Number.isInteger)
    if (validPosition(step.evidence?.from) && validPosition(step.evidence?.to)) {
      list.push(step.evidence.from, step.evidence.to)
    } else {
      // Older same-turn records may only have the human-readable verification summary.
      const match = step.summary?.match(/\((\d+)\s*,\s*(\d+)\)\s*→\s*\((\d+)\s*,\s*(\d+)\)/)
      if (match) list.push([Number(match[1]), Number(match[2])], [Number(match[3]), Number(match[4])])
    }
    if (list.length === 0) continue
    map.set(uid, list)
  }
  return map
}

/**
 * Extract compact per-unit movement trails and anti-oscillation diagnostics from
 * previous turns in the same session/player branch (plus same-turn moves).
 */
export function buildUnitMovementHistories(params: {
  world: {
    session: string
    host: string
    player: number
    ruleset: string
    turn: number
    mapInfo?: { width: number; height: number; wrap_x: boolean }
  }
  units: Array<{ id: number; x: number; y: number }>
  history: Frame[]
  sameTurnExecutedSteps?: ObservedUnitStep[]
  maxTurns?: number
}): Map<number, UnitMovementHistory> {
  const { world, units, history, sameTurnExecutedSteps, maxTurns = 12 } = params
  const wrapWidth = world.mapInfo?.wrap_x ? world.mapInfo.width : undefined

  // Retain all planning observations and confirmed movements within each prior turn.
  const byTurn = new Map<number, Frame[]>()
  for (const f of history) {
    const p = f.world
    if (
      p.session !== world.session ||
      p.host !== world.host ||
      p.player !== world.player ||
      p.ruleset !== world.ruleset
    ) {
      continue
    }
    if (p.turn >= world.turn) continue
    const frames = byTurn.get(p.turn) ?? []
    frames.push(f)
    byTurn.set(p.turn, frames)
  }
  const priorFrames = [...byTurn.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-maxTurns)
    .flatMap(([, frames]) => frames.map(frame => ({ frame, moves: extractMovePositions(frame.submitted) })))

  const sameTurnMoves = extractMovePositions(sameTurnExecutedSteps)
  const result = new Map<number, UnitMovementHistory>()

  for (const u of units) {
    const rawTrail: UnitPositionRecord[] = []
    for (const { frame: f, moves } of priorFrames) {
      const pu = f.world.units[String(u.id)]
      if (!pu) continue
      rawTrail.push({ turn: f.world.turn, x: pu.x, y: pu.y })
      for (const [x, y] of moves.get(u.id) || []) {
        rawTrail.push({ turn: f.world.turn, x, y })
      }
    }
    const extraSameTurn = sameTurnMoves.get(u.id) || []
    for (const [fx, fy] of extraSameTurn) {
      const last = rawTrail.at(-1)
      if (!last || last.x !== fx || last.y !== fy) {
        rawTrail.push({ turn: world.turn, x: fx, y: fy })
      }
    }

    if (rawTrail.length === 0) continue

    // A turn with a recorded excursion is not stationary, even if its final
    // observation is back at the starting position. Missing turns break the count.
    let turnsStationary = 0
    const atCurrent = (p: { x: number; y: number }) => p.x === u.x && p.y === u.y
    const movedThisTurn = rawTrail.some(p => p.turn === world.turn && !atCurrent(p))
    if (!movedThisTurn) {
      for (let turn = world.turn - 1; turn >= world.turn - maxTurns; turn--) {
        const positions = rawTrail.filter(p => p.turn === turn)
        if (positions.length === 0 || !positions.every(atCurrent)) break
        turnsStationary++
      }
    }

    // Compress consecutive identical positions (keeping the latest turn at each position) for concise prompt context.
    const compressed: UnitPositionRecord[] = []
    for (const rec of rawTrail) {
      const prev = compressed.at(-1)
      if (prev && prev.x === rec.x && prev.y === rec.y) {
        compressed[compressed.length - 1] = rec
      } else {
        compressed.push(rec)
      }
    }
    const recentPositions = compressed.slice(-6)

    // Most recent distinct position before current (u.x, u.y).
    let previousPos: [number, number] | undefined
    for (let i = compressed.length - 1; i >= 0; i--) {
      if (compressed[i].x !== u.x || compressed[i].y !== u.y) {
        previousPos = [compressed[i].x, compressed[i].y]
        break
      }
    }
    const lastDirection = previousPos
      ? compassDirection({ x: previousPos[0], y: previousPos[1] }, { x: u.x, y: u.y }, wrapWidth)
      : undefined

    // Unique visited coordinates (excluding current tile), most recent first.
    const seenVisited = new Set<string>([tileKey(u.x, u.y)])
    const visitedTiles: Array<[number, number]> = []
    for (let i = rawTrail.length - 1; i >= 0; i--) {
      const k = tileKey(rawTrail[i].x, rawTrail[i].y)
      if (seenVisited.has(k)) continue
      seenVisited.add(k)
      visitedTiles.push([rawTrail[i].x, rawTrail[i].y])
      if (visitedTiles.length >= 10) break
    }

    // Oscillation detection over the last 5 distinct moves leading into current (u.x, u.y).
    // Skip if the unit has been stationary for 2+ turns (e.g., fortifying, healing, or garrisoning).
    const waypoints: Array<[number, number]> = compressed.map((r) => [r.x, r.y])
    const lastWp = waypoints.at(-1)
    if (!lastWp || lastWp[0] !== u.x || lastWp[1] !== u.y) {
      waypoints.push([u.x, u.y])
    }
    const recentWp = waypoints.slice(-5)
    let oscillationDetected = false
    let oscillationNote: string | undefined

    // Pattern 1: Direct backtrack A -> B -> A (current tile appeared 2-4 moves ago).
    if (turnsStationary <= 1 && recentWp.length >= 3) {
      const earlier = recentWp.slice(0, -1)
      const revisitedIdx = earlier.findIndex(([wx, wy]) => wx === u.x && wy === u.y)
      if (revisitedIdx >= 0 && revisitedIdx <= earlier.length - 2) {
        oscillationDetected = true
        oscillationNote = `近期记录的位移出现往返折返，${earlier.length - revisitedIdx} 次位移后再次到达 (${u.x},${u.y})`
      }
    }
    // Pattern 2: Reversal ping-pong across >=3 moves ending within distance <=1 of starting waypoint.
    if (turnsStationary <= 1 && !oscillationDetected && recentWp.length >= 4) {
      const start = recentWp[0]
      const end = recentWp[recentWp.length - 1]
      const netDist = hexDistance({ x: start[0], y: start[1] }, { x: end[0], y: end[1] }, wrapWidth)
      const d1 = compassDirection(
        { x: recentWp[recentWp.length - 3][0], y: recentWp[recentWp.length - 3][1] },
        { x: recentWp[recentWp.length - 2][0], y: recentWp[recentWp.length - 2][1] },
        wrapWidth,
      )
      const d2 = compassDirection(
        { x: recentWp[recentWp.length - 2][0], y: recentWp[recentWp.length - 2][1] },
        { x: end[0], y: end[1] },
        wrapWidth,
      )
      if (netDist <= 1 && isOppositeDir(d1, d2)) {
        oscillationDetected = true
        oscillationNote = `最近两次记录的位移方向相反，近 ${recentWp.length - 1} 次位移的净距离为 ${netDist} 格`
      }
    }

    result.set(u.id, {
      unit_id: u.id,
      recent_positions: recentPositions,
      ...(previousPos ? { previous_position: previousPos } : {}),
      ...(lastDirection ? { last_direction: lastDirection } : {}),
      turns_stationary: turnsStationary,
      visited_tiles: visitedTiles,
      oscillation_detected: oscillationDetected,
      ...(oscillationNote ? { oscillation_note: oscillationNote } : {}),
    })
  }

  return result
}

function borderBlockedReason(
  tile: LiveMapTile,
  me: number,
  playerById: Map<number, LiveMapPlayer>,
): string | null {
  if (tile.ow === undefined || tile.ow < 0 || tile.ow === me) return null
  const owner = playerById.get(tile.ow)
  if (!owner) return '他国领土'
  if (owner.relation === 'war' || owner.relation === 'suzerain' || owner.kind === 'barbarian') {
    return null
  }
  return owner.kind === 'city_state' ? `${owner.name}领土` : `${owner.name}国境`
}

function tileBlockReasonForUnit(
  tile: LiveMapTile | undefined,
  unit: ActionableUnitBrief,
  unitOnWater: boolean,
  unitOnOcean: boolean,
  me: number,
  playerById: Map<number, LiveMapPlayer>,
): string | null {
  if (!tile) return null // unrevealed — not known passable for BFS expansion
  if (isMountain(tile.t)) return '山脉'
  if (tile.f === 'ice') return '浮冰'
  const cat = unitCategoryOf(unit)
  const raw = unit.raw_type || unit.type
  if (cat === 'naval') {
    if (!isWater(tile.t)) return '陆地'
    if (tile.t === 'o' && !unitOnOcean && !OCEAN_CAPABLE_NAVAL_TYPES.has(raw)) {
      return '远洋'
    }
  } else {
    if (isWater(tile.t) && !unitOnWater) return tile.t === 'c' ? '海岸' : '海洋'
    if (tile.t === 'o' && !unitOnOcean) return '远洋'
  }
  return borderBlockedReason(tile, me, playerById)
}

function countUnrevealedWithinRadius(
  cx: number,
  cy: number,
  radius: number,
  width: number,
  height: number,
  wrapX: boolean,
  tileByKey: Map<string, LiveMapTile>,
): { r1: number; r2: number } {
  const seen = new Set<string>([tileKey(cx, cy)])
  let frontier: Array<[number, number]> = [[cx, cy]]
  let r1 = 0
  let r2 = 0
  for (let depth = 1; depth <= radius; depth++) {
    const next: Array<[number, number]> = []
    for (const [fx, fy] of frontier) {
      for (const n of hexNeighbors(fx, fy, width, height, wrapX)) {
        const k = tileKey(n.x, n.y)
        if (seen.has(k)) continue
        seen.add(k)
        if (!tileByKey.has(k)) {
          if (depth === 1) r1++
          r2++
        }
        if (depth < radius) next.push([n.x, n.y])
      }
    }
    frontier = next
  }
  return { r1, r2 }
}

/**
 * Compute objective, BFS-verified exploration frontier candidates and points of interest
 * for each actionable mobile combat/recon/naval unit from the live map snapshot.
 */
export function buildUnitExplorationContext(params: {
  rawMap: LiveMapSnapshot | null | undefined
  world: Pick<SafetyWorld, 'units' | 'cities' | 'visibleHostiles' | 'mapInfo'>
  actionableUnits: ActionableUnitBrief[]
  histories: Map<number, UnitMovementHistory>
  blockedActions?: BlockedMoveHint[]
  maxBfsSteps?: number
}): UnitExplorationEntry[] {
  const { rawMap, world, actionableUnits, histories, blockedActions, maxBfsSteps = 14 } = params
  if (!rawMap || !Array.isArray(rawMap.tiles) || rawMap.tiles.length === 0) return []

  const exploringUnits = actionableUnits.filter(isExploringUnit)
  if (exploringUnits.length === 0) return []

  const { width, height, wrap_x: wrapX, player: me } = rawMap
  if (width <= 0 || height <= 0) return []
  const wrapWidth = wrapX ? width : undefined

  const tileByKey = new Map<string, LiveMapTile>()
  for (const t of rawMap.tiles) {
    tileByKey.set(tileKey(t.x, t.y), t)
  }
  const playerById = new Map<number, LiveMapPlayer>()
  for (const p of rawMap.players || []) {
    playerById.set(p.id, p)
  }

  const hostiles = (world.visibleHostiles || []).filter(
    (h) => UNIT_TYPE_ZH[h.type || '']?.category !== 'civilian',
  )

  // Occupied tiles by own non-civilian units (cannot stack two combat units on the same tile).
  const ownCombatTiles = new Map<string, number>()
  for (const u of Object.values(world.units || {})) {
    const cat = UNIT_TYPE_ZH[u.type || '']?.category
    if (cat && !['civilian', 'support', 'air'].includes(cat)) {
      ownCombatTiles.set(tileKey(u.x, u.y), u.id)
    }
  }

  // Track other exploring units' positions so multiple scouts naturally spread out.
  const otherUnitPositions = (selfId: number) =>
    exploringUnits
      .filter((o) => o.id !== selfId)
      .map((o) => ({ x: o.x, y: o.y }))

  const blockedMovesByUnit = new Map<number, Set<string>>()
  for (const b of blockedActions || []) {
    if (b.action_code !== 'move_unit' || b.unit_id == null || b.x == null || b.y == null) continue
    const set = blockedMovesByUnit.get(b.unit_id) ?? new Set<string>()
    set.add(tileKey(b.x, b.y))
    blockedMovesByUnit.set(b.unit_id, set)
  }

  const entries: UnitExplorationEntry[] = []

  for (const u of exploringUnits) {
    const startTile = tileByKey.get(tileKey(u.x, u.y))
    const unitOnWater = Boolean(startTile && isWater(startTile.t))
    const unitOnOcean = Boolean(startTile && startTile.t === 'o')
    const hist = histories.get(u.id)
    const visitedSet = new Set<string>((hist?.visited_tiles || []).map(([vx, vy]) => tileKey(vx, vy)))
    const blockedSet = blockedMovesByUnit.get(u.id)
    const allies = otherUnitPositions(u.id)

    // Identify immediate adjacent blocked directions so the agent doesn't waste moves into ocean/mountains/borders.
    const adjacentBlocked: string[] = []
    for (const n of hexNeighbors(u.x, u.y, width, height, wrapX)) {
      const nt = tileByKey.get(tileKey(n.x, n.y))
      if (!nt) continue
      const reason = tileBlockReasonForUnit(nt, u, unitOnWater, unitOnOcean, me, playerById)
      if (reason) adjacentBlocked.push(`${n.dir}:${reason}`)
    }

    // BFS over revealed passable tiles from (u.x, u.y).
    interface Node {
      x: number
      y: number
      dist: number
      parentKey: string | null
    }
    const startKey = tileKey(u.x, u.y)
    const nodes = new Map<string, Node>([[startKey, { x: u.x, y: u.y, dist: 0, parentKey: null }]])
    const queue: Node[] = [{ x: u.x, y: u.y, dist: 0, parentKey: null }]
    let head = 0

    while (head < queue.length) {
      const cur = queue[head++]
      if (cur.dist >= maxBfsSteps) continue
      for (const n of hexNeighbors(cur.x, cur.y, width, height, wrapX)) {
        const nk = tileKey(n.x, n.y)
        if (nodes.has(nk)) continue
        const nt = tileByKey.get(nk)
        if (!nt) continue
        if (tileBlockReasonForUnit(nt, u, unitOnWater, unitOnOcean, me, playerById) !== null) continue
        // Avoid routing directly across impassable-like natural wonder tiles if non-water/mountain,
        // unless the unit is already adjacent and testing it; keep simple: allow traversal only if not nw:
        if (nt.f?.startsWith('nw:')) continue
        const node: Node = { x: n.x, y: n.y, dist: cur.dist + 1, parentKey: tileKey(cur.x, cur.y) }
        nodes.set(nk, node)
        queue.push(node)
      }
    }

    const isUsableDestination = (k: string): boolean => {
      const occ = ownCombatTiles.get(k)
      if (occ !== undefined && occ !== u.id) return false
      if (blockedSet?.has(k)) return false
      return true
    }

    // Walk back along BFS parent pointers to get a 1..stepLimit waypoint along the shortest path.
    const stepLimit = Math.max(2, Math.min(3, Math.ceil(u.mp || 2)))
    const waypointFor = (targetKey: string): Node | null => {
      const path: Node[] = []
      let cur = nodes.get(targetKey)
      while (cur && cur.dist > 0) {
        path.push(cur)
        cur = cur.parentKey ? nodes.get(cur.parentKey) : undefined
      }
      path.reverse() // dist 1 .. target.dist
      if (path.length === 0) return null
      const preferredIdx = Math.min(path.length - 1, stepLimit - 1)
      // Prefer preferredIdx, else search nearest unoccupied/unblocked node along path.
      for (let delta = 0; delta < path.length; delta++) {
        for (const sign of [0, -1, 1]) {
          if (delta === 0 && sign !== 0) continue
          const idx = preferredIdx + sign * delta
          if (idx < 0 || idx >= path.length) continue
          const cand = path[idx]
          if (isUsableDestination(tileKey(cand.x, cand.y))) return cand
        }
      }
      return null
    }

    const minHostileDistOf = (x: number, y: number): number | undefined => {
      if (hostiles.length === 0) return undefined
      let best = Infinity
      for (const h of hostiles) {
        const d = hexDistance({ x, y }, h, wrapWidth)
        if (d < best) best = d
      }
      return Number.isFinite(best) ? best : undefined
    }

    const nearbyPois: ExplorationPoi[] = []
    const sectorNearest = new Map<
      CompassDir,
      { frontierDist: number; unrevR1: number; unrevR2: number; candidate: FrontierCandidate }
    >()

    for (const [k, node] of nodes.entries()) {
      if (node.dist === 0) continue
      const tile = tileByKey.get(k)
      if (!tile) continue

      // Check POIs (Tribal Villages & Barbarian Camps) within 8 BFS steps.
      if (
        node.dist <= 8 &&
        (tile.im === 'IMPROVEMENT_GOODY_HUT' || tile.im === 'IMPROVEMENT_BARBARIAN_CAMP') &&
        isUsableDestination(k)
      ) {
        const wp = node.dist > stepLimit ? waypointFor(k) : null
        const hDist = minHostileDistOf(node.x, node.y)
        nearbyPois.push({
          kind: tile.im === 'IMPROVEMENT_GOODY_HUT' ? 'goody_hut' : 'barbarian_camp',
          x: node.x,
          y: node.y,
          distance: node.dist,
          ...(wp && (wp.x !== node.x || wp.y !== node.y) ? { step_to: [wp.x, wp.y] } : {}),
          ...(hDist !== undefined ? { min_hostile_dist: hDist } : {}),
        })
      }

      // Evaluate fog-of-war frontier potential (pure objective geometry, no heuristic scoring).
      const unrev = countUnrevealedWithinRadius(node.x, node.y, 2, width, height, wrapX, tileByKey)
      if (unrev.r2 === 0) continue

      // Determine the actual move destination (direct if within stepLimit, otherwise waypoint toward this frontier).
      const destNode = node.dist <= stepLimit && isUsableDestination(k) ? node : waypointFor(k)
      if (!destNode) continue
      const destKey = tileKey(destNode.x, destNode.y)
      const destTile = tileByKey.get(destKey)
      if (!destTile) continue

      const dir = compassDirection({ x: u.x, y: u.y }, { x: node.x, y: node.y }, wrapWidth)
      const isDistant = destNode.x !== node.x || destNode.y !== node.y
      const destUnrev = isDistant
        ? countUnrevealedWithinRadius(destNode.x, destNode.y, 2, width, height, wrapX, tileByKey)
        : unrev
      const destVisited = visitedSet.has(destKey)
      const frontierVisited = visitedSet.has(k)
      const recentlyVisited = destVisited || frontierVisited
      const hDist = minHostileDistOf(destNode.x, destNode.y)
      const allyNearby = allies.some((a) => hexDistance(a, node, wrapWidth) <= 3)
      const continuesHeading = hist?.last_direction ? isAlignedDir(hist.last_direction, dir) : undefined

      // Per compass sector, keep the geometrically nearest reachable fog-edge tile (objective tie-break by unrevealed count).
      const existing = sectorNearest.get(dir)
      const isCloser =
        !existing ||
        node.dist < existing.frontierDist ||
        (node.dist === existing.frontierDist &&
          (unrev.r1 > existing.unrevR1 || (unrev.r1 === existing.unrevR1 && unrev.r2 > existing.unrevR2)))
      if (isCloser) {
        const featLabel = destTile.f ? FEATURE_ZH[destTile.f] : undefined
        const candidate: FrontierCandidate = {
          x: destNode.x,
          y: destNode.y,
          direction: dir,
          distance: destNode.dist,
          unrevealed_nearby: destUnrev.r2,
          terrain: TERRAIN_ZH[destTile.t] || destTile.t,
          ...(featLabel ? { feature: featLabel } : {}),
          ...(continuesHeading !== undefined ? { continues_heading: continuesHeading } : {}),
          recently_visited: recentlyVisited,
          ...(allyNearby ? { ally_nearby: true } : {}),
          ...(hDist !== undefined ? { min_hostile_dist: hDist } : {}),
          ...(isDistant
            ? {
                toward_frontier: [node.x, node.y] as [number, number],
                frontier_distance: node.dist,
                frontier_unrevealed: unrev.r2,
              }
            : {}),
        }
        sectorNearest.set(dir, {
          frontierDist: node.dist,
          unrevR1: unrev.r1,
          unrevR2: unrev.r2,
          candidate,
        })
      }
    }

    nearbyPois.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'goody_hut' ? -1 : 1
      return a.distance - b.distance
    })

    // Deduplicate waypoints and sort purely by geometric distance to fog edge ascending.
    const dedupTargets: FrontierCandidate[] = []
    const seenDest = new Set<string>()
    const orderedSectors = COMPASS_ORDER.map((dir) => sectorNearest.get(dir))
      .filter(
        (x): x is { frontierDist: number; unrevR1: number; unrevR2: number; candidate: FrontierCandidate } =>
          Boolean(x),
      )
      .sort((a, b) => a.frontierDist - b.frontierDist || b.unrevR2 - a.unrevR2)

    for (const item of orderedSectors) {
      const dk = tileKey(item.candidate.x, item.candidate.y)
      if (seenDest.has(dk)) continue
      seenDest.add(dk)
      dedupTargets.push(item.candidate)
      if (dedupTargets.length >= 6) break
    }

    entries.push({
      unit_id: u.id,
      pos: [u.x, u.y],
      ...(hist?.last_direction ? { last_direction: hist.last_direction } : {}),
      ...(hist?.visited_tiles?.length ? { visited_tiles: hist.visited_tiles.slice(0, 8) } : {}),
      ...(adjacentBlocked.length ? { adjacent_blocked: adjacentBlocked } : {}),
      ...(nearbyPois.length ? { nearby_pois: nearbyPois.slice(0, 4) } : {}),
      frontier_targets: dedupTargets,
      ...(dedupTargets.length === 0 ? { fully_explored_nearby: true } : {}),
    })
  }

  return entries
}
