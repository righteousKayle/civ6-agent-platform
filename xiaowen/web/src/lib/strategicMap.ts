import type {
  MatchTurn,
  StrategicMapCity,
  StrategicMapPlayer,
  StrategicMapSnapshot,
  StrategicMapTile,
  StrategicMapUnit,
  UnitFinalAction,
} from '../types'

export const SQRT3 = Math.sqrt(3)
export const BASE_HEX_RADIUS = 30

export interface MapLayerOptions {
  grid: boolean
  yields: boolean
  resources: boolean
  actions: boolean
  labels: boolean
  coords: boolean
}

export interface MapActionOverlay {
  id: string
  kind: 'move' | 'attack' | 'found_city' | 'place' | 'build' | 'other'
  fromX: number
  fromY: number
  toX: number
  toY: number
  label: string
  unitName: string
  status: UnitFinalAction['execution_status']
  reason: string
}

export interface PreparedStrategicMap {
  snapshot: StrategicMapSnapshot
  isSynthetic: boolean
  tileByKey: Map<string, StrategicMapTile>
  playerById: Map<number, StrategicMapPlayer>
  citiesByKey: Map<string, StrategicMapCity[]>
  unitsByKey: Map<string, StrategicMapUnit[]>
  actions: MapActionOverlay[]
  /** Unwrap threshold for cylindrical maps spanning the 0/width seam. */
  unwrapThreshold: number
  minWx: number
  maxWx: number
  minWy: number
  maxWy: number
  ownCenterWx: number
  ownCenterWy: number
  visibleCount: number
}

export const TERRAIN_META: Record<
  string,
  { label: string; fill: string; hills?: boolean; mountain?: boolean; water?: boolean }
> = {
  o: { label: '海洋', fill: '#10243B', water: true },
  c: { label: '海岸', fill: '#1C486B', water: true },
  g: { label: '草原', fill: '#538246' },
  gh: { label: '草原丘陵', fill: '#4A753F', hills: true },
  gm: { label: '草原山脉', fill: '#4E5860', mountain: true },
  p: { label: '平原', fill: '#8F854D' },
  ph: { label: '平原丘陵', fill: '#7E7442', hills: true },
  pm: { label: '平原山脉', fill: '#645F54', mountain: true },
  d: { label: '沙漠', fill: '#BF9E66' },
  dh: { label: '沙漠丘陵', fill: '#AA8B55', hills: true },
  dm: { label: '沙漠山脉', fill: '#7A6B56', mountain: true },
  t: { label: '冻土', fill: '#66737B' },
  th: { label: '冻土丘陵', fill: '#59666E', hills: true },
  tm: { label: '冻土山脉', fill: '#4E565D', mountain: true },
  s: { label: '雪地', fill: '#C5D4E0' },
  sh: { label: '雪地丘陵', fill: '#AEBFCD', hills: true },
  sm: { label: '雪地山脉', fill: '#8495A3', mountain: true },
  unk: { label: '未采集地形', fill: '#1A232E' },
}

export const FEATURE_LABEL: Record<string, string> = {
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

const FALLBACK_FACTION_COLORS = [
  '#C6FF3D', // 0: me (Xiaowen lime)
  '#38BDF8', // sky
  '#F472B6', // pink
  '#A78BFA', // violet
  '#FB923C', // orange
  '#2DD4BF', // teal
  '#FACC15', // yellow
  '#818CF8', // indigo
  '#34D399', // emerald
]

export function tileKey(x: number, y: number): string {
  return `${x},${y}`
}

export function getPlayerColor(player: StrategicMapPlayer | undefined, ownerId: number, meId: number): string {
  if (ownerId === meId || player?.kind === 'me') return '#C6FF3D'
  if (player?.kind === 'barbarian' || ownerId === 63) return '#F85149'
  if (player?.kind === 'free_city' || ownerId === 62) return '#FB7185'
  if (player?.relation === 'war') return '#F97316'
  if (player?.primary_color && /^#[0-9A-Fa-f]{6}$/.test(player.primary_color)) {
    return player.primary_color
  }
  if (player?.kind === 'city_state') {
    switch (player.category) {
      case 'scientific':
        return '#38BDF8'
      case 'cultural':
        return '#C084FC'
      case 'industrial':
        return '#FB923C'
      case 'militaristic':
        return '#F87171'
      case 'religious':
        return '#E2E8F0'
      case 'trade':
        return '#FACC15'
      default:
        return '#2DD4BF'
    }
  }
  return FALLBACK_FACTION_COLORS[(Math.abs(ownerId) % (FALLBACK_FACTION_COLORS.length - 1)) + 1]
}

/**
 * Odd-r pointy-top hex center in world pixels (y increases North => wy decreases).
 */
export function hexToWorld(
  x: number,
  y: number,
  R = BASE_HEX_RADIUS,
  unwrapThreshold = 0,
  mapWidth = 0
): { wx: number; wy: number } {
  const rx = unwrapThreshold > 0 && mapWidth > 0 && x < unwrapThreshold ? x + mapWidth : x
  const wx = (rx + ((y & 1) !== 0 ? 0.5 : 0)) * SQRT3 * R
  const wy = -y * 1.5 * R
  return { wx, wy }
}

/**
 * Pixel-exact inverse of hexToWorld using cube rounding.
 */
export function worldToHex(
  wx: number,
  wy: number,
  R = BASE_HEX_RADIUS,
  unwrapThreshold = 0,
  mapWidth = 0,
  wrapX = false
): { x: number; y: number } {
  const ny = -wy
  const rFrac = ny / (1.5 * R)
  const qFrac = wx / (SQRT3 * R) - rFrac / 2
  const sFrac = -qFrac - rFrac

  let q = Math.round(qFrac)
  let r = Math.round(rFrac)
  const s = Math.round(sFrac)

  const qDiff = Math.abs(q - qFrac)
  const rDiff = Math.abs(r - rFrac)
  const sDiff = Math.abs(s - sFrac)

  if (qDiff > rDiff && qDiff > sDiff) {
    q = -r - s
  } else if (rDiff > sDiff) {
    r = -q - s
  }

  let x = q + Math.floor(r / 2)
  const y = r
  if (wrapX && mapWidth > 0) {
    x = ((x % mapWidth) + mapWidth) % mapWidth
  } else if (unwrapThreshold > 0 && mapWidth > 0 && x >= mapWidth) {
    x -= mapWidth
  }
  return { x, y }
}

/**
 * Returns the 6 odd-r neighbors in clockwise order starting from NE (edges V0-V1 .. V5-V0).
 */
export function getHexNeighbors(
  x: number,
  y: number,
  mapWidth: number,
  wrapX: boolean
): Array<{ x: number; y: number; edgeIdx: number }> {
  const odd = (y & 1) !== 0 ? 1 : 0
  const raw = [
    { x: x + odd, y: y + 1, edgeIdx: 0 }, // NE (V0-V1)
    { x: x + 1, y, edgeIdx: 1 }, // E (V1-V2)
    { x: x + odd, y: y - 1, edgeIdx: 2 }, // SE (V2-V3)
    { x: x + odd - 1, y: y - 1, edgeIdx: 3 }, // SW (V3-V4)
    { x: x - 1, y, edgeIdx: 4 }, // W (V4-V5)
    { x: x + odd - 1, y: y + 1, edgeIdx: 5 }, // NW (V5-V0)
  ]
  if (!wrapX || mapWidth <= 0) return raw
  return raw.map((n) => ({
    ...n,
    x: ((n.x % mapWidth) + mapWidth) % mapWidth,
  }))
}

export function hexVertices(cx: number, cy: number, R: number): Array<[number, number]> {
  const halfW = (SQRT3 * R) / 2
  const halfR = R / 2
  return [
    [cx, cy - R], // V0 Top
    [cx + halfW, cy - halfR], // V1 Top-Right
    [cx + halfW, cy + halfR], // V2 Bottom-Right
    [cx, cy + R], // V3 Bottom
    [cx - halfW, cy + halfR], // V4 Bottom-Left
    [cx - halfW, cy - halfR], // V5 Top-Left
  ]
}

function parseCoordPair(text: string | undefined | null): { x: number; y: number } | null {
  if (!text) return null
  const m = String(text).match(/\((-?\d+)\s*,\s*(-?\d+)\)/)
  if (!m) return null
  return { x: Number(m[1]), y: Number(m[2]) }
}

function extractActions(turn: MatchTurn, unitPosById: Map<number, { x: number; y: number }>, cityPosById: Map<number, { x: number; y: number }>): MapActionOverlay[] {
  const overlays: MapActionOverlay[] = []
  const actions = turn.unit_final_actions_json || []

  actions.forEach((act, idx) => {
    const params = (act.parameters || {}) as Record<string, unknown>
    const code = act.action_code || ''
    const paramX = typeof params.x === 'number' ? params.x : undefined
    const paramY = typeof params.y === 'number' ? params.y : undefined
    const uid = typeof params.unit_id === 'number' ? params.unit_id : act.unit_id
    const cid = typeof params.city_id === 'number' ? params.city_id : undefined

    const fromParsed =
      (uid != null ? unitPosById.get(uid) : undefined) ||
      (cid != null ? cityPosById.get(cid) : undefined) ||
      parseCoordPair(act.coords)

    if (!fromParsed && (paramX == null || paramY == null)) return

    const fromX = fromParsed ? fromParsed.x : paramX!
    const fromY = fromParsed ? fromParsed.y : paramY!
    const toParsed = paramX != null && paramY != null ? { x: paramX, y: paramY } : parseCoordPair(act.target)
    const toX = toParsed ? toParsed.x : fromX
    const toY = toParsed ? toParsed.y : fromY

    let kind: MapActionOverlay['kind'] = 'other'
    if (code === 'move_unit' || code === 'trade_route' || code === 'spy_travel') {
      kind = 'move'
    } else if (code === 'melee_attack' || code === 'ranged_attack' || code === 'air_attack' || code === 'city_ranged_attack') {
      kind = 'attack'
    } else if (code === 'found_city') {
      kind = 'found_city'
    } else if (code === 'set_production' && paramX != null && paramY != null) {
      kind = 'place'
    } else if (code === 'purchase_plot' || code === 'swap_tile' || code === 'manage_citizen') {
      kind = 'place'
    } else if (
      code === 'build_improvement' ||
      code === 'repair_improvement' ||
      code === 'remove_feature' ||
      code === 'harvest_resource'
    ) {
      kind = 'build'
    } else {
      return
    }

    overlays.push({
      id: act.step_id || `act-${idx}`,
      kind,
      fromX,
      fromY,
      toX,
      toY,
      label: act.action_label || code,
      unitName: act.unit_name || `单位 #${act.unit_id}`,
      status: act.execution_status,
      reason: act.reason || '',
    })
  })

  return overlays
}

/**
 * Builds a synthetic coordinate projection for older turns recorded before `map_json` existed.
 */
function buildSyntheticSnapshot(turn: MatchTurn): StrategicMapSnapshot {
  const players: StrategicMapPlayer[] = [
    { id: 0, kind: 'me', relation: 'me', name: '我方', primary_color: '#C6FF3D' },
    { id: 63, kind: 'barbarian', relation: 'barbarian', name: '敌对单位', primary_color: '#F85149' },
  ]

  const tilesMap = new Map<string, StrategicMapTile>()
  const ensureTile = (x: number, y: number, v = 2, ow?: number) => {
    const k = tileKey(x, y)
    const cur = tilesMap.get(k)
    if (!cur) {
      tilesMap.set(k, { x, y, v, t: 'unk', ow })
    } else {
      if (v > cur.v) cur.v = v
      if (ow !== undefined && cur.ow === undefined) cur.ow = ow
    }
  }

  const cities: StrategicMapCity[] = []
  for (const c of turn.cities_json || []) {
    if (typeof c.x === 'number' && typeof c.y === 'number') {
      cities.push({
        owner: 0,
        id: c.id,
        name: c.name,
        x: c.x,
        y: c.y,
        population: c.population,
        is_capital: c.is_capital,
        defense: c.defense,
        hp_pct: 100,
        walls_pct: 0,
      })
      ensureTile(c.x, c.y, 2, 0)
      for (const n of getHexNeighbors(c.x, c.y, 0, false)) {
        ensureTile(n.x, n.y, 2, 0)
      }
      // Ring 2 faint context
      for (const n1 of getHexNeighbors(c.x, c.y, 0, false)) {
        for (const n2 of getHexNeighbors(n1.x, n1.y, 0, false)) {
          ensureTile(n2.x, n2.y, 1)
        }
      }
    }
  }

  const units: StrategicMapUnit[] = []
  for (const u of turn.units_json || []) {
    if (typeof u.x === 'number' && typeof u.y === 'number') {
      units.push({
        owner: 0,
        id: u.id,
        type: u.type,
        type_name: u.type,
        name: u.name,
        x: u.x,
        y: u.y,
        hp: u.hp,
        moves: u.mp,
        formation: u.category || 'combat',
      })
      ensureTile(u.x, u.y, 2)
      for (const n of getHexNeighbors(u.x, u.y, 0, false)) {
        ensureTile(n.x, n.y, 1)
      }
    }
  }

  let hostileAutoId = 900001
  for (const h of turn.factions_json?.hostile || []) {
    for (const spotted of h.units_spotted || []) {
      const pos = parseCoordPair(spotted)
      if (pos) {
        const label = spotted.replace(/\s*\([^)]*\)\s*/, '').trim() || '敌方单位'
        units.push({
          owner: 63,
          id: hostileAutoId++,
          type: label,
          type_name: label,
          name: label,
          x: pos.x,
          y: pos.y,
          hp: 100,
          moves: 0,
          formation: 'combat',
        })
        ensureTile(pos.x, pos.y, 2)
      }
    }
  }

  for (const nw of turn.resources_json?.wonders?.natural || []) {
    if (typeof nw.x === 'number' && typeof nw.y === 'number') {
      ensureTile(nw.x, nw.y, 2)
      const tile = tilesMap.get(tileKey(nw.x, nw.y))!
      tile.f = `nw:${nw.code}`
      tile.nw_name = nw.name
    }
  }

  // Ensure action target coordinates have synthetic tiles too
  for (const act of turn.unit_final_actions_json || []) {
    const p = (act.parameters || {}) as Record<string, unknown>
    if (typeof p.x === 'number' && typeof p.y === 'number') {
      ensureTile(p.x, p.y, 1)
    }
  }

  const tiles = Array.from(tilesMap.values())
  const maxX = tiles.reduce((m, t) => Math.max(m, t.x), 40)
  const maxY = tiles.reduce((m, t) => Math.max(m, t.y), 30)

  return {
    width: maxX + 10,
    height: maxY + 10,
    wrap_x: false,
    player: 0,
    synthetic: true,
    players,
    tiles,
    cities,
    units,
  }
}

function computeUnwrapThreshold(tiles: StrategicMapTile[], width: number, wrapX: boolean): number {
  if (!wrapX || width <= 8 || tiles.length === 0) return 0
  const xs = Array.from(new Set(tiles.map((t) => t.x))).sort((a, b) => a - b)
  if (xs.length <= 1) return 0
  // Find largest circular gap between occupied columns
  let bestGap = xs[0] + width - xs[xs.length - 1]
  let bestStart = 0 // gap crosses seam -> no unwrap needed
  for (let i = 1; i < xs.length; i++) {
    const gap = xs[i] - xs[i - 1]
    if (gap > bestGap) {
      bestGap = gap
      bestStart = xs[i]
    }
  }
  // Only unwrap if gap is strictly inside [0, width) and tiles actually touch near both edges
  if (bestStart > 0 && xs[0] <= 4 && xs[xs.length - 1] >= width - 5) {
    return bestStart
  }
  return 0
}

export function prepareStrategicMap(turn: MatchTurn): PreparedStrategicMap {
  const raw = turn.map_json as StrategicMapSnapshot | undefined
  const hasRealMap = Boolean(raw && Array.isArray(raw.tiles) && raw.tiles.length > 0)
  const snapshot: StrategicMapSnapshot = hasRealMap ? raw! : buildSyntheticSnapshot(turn)
  const isSynthetic = !hasRealMap || Boolean(snapshot.synthetic)

  const unwrapThreshold = computeUnwrapThreshold(snapshot.tiles, snapshot.width, snapshot.wrap_x)

  const tileByKey = new Map<string, StrategicMapTile>()
  let visibleCount = 0
  let minWx = Infinity
  let maxWx = -Infinity
  let minWy = Infinity
  let maxWy = -Infinity

  for (const tile of snapshot.tiles) {
    tileByKey.set(tileKey(tile.x, tile.y), tile)
    if (tile.v >= 2) visibleCount++
    const { wx, wy } = hexToWorld(tile.x, tile.y, BASE_HEX_RADIUS, unwrapThreshold, snapshot.width)
    if (wx < minWx) minWx = wx
    if (wx > maxWx) maxWx = wx
    if (wy < minWy) minWy = wy
    if (wy > maxWy) maxWy = wy
  }

  const playerById = new Map<number, StrategicMapPlayer>()
  for (const p of snapshot.players || []) {
    playerById.set(p.id, p)
  }

  const citiesByKey = new Map<string, StrategicMapCity[]>()
  const cityPosById = new Map<number, { x: number; y: number }>()
  for (const c of snapshot.cities || []) {
    const k = tileKey(c.x, c.y)
    const arr = citiesByKey.get(k) || []
    arr.push(c)
    citiesByKey.set(k, arr)
    if (c.owner === snapshot.player) cityPosById.set(c.id, { x: c.x, y: c.y })
  }

  const unitsByKey = new Map<string, StrategicMapUnit[]>()
  const unitPosById = new Map<number, { x: number; y: number }>()
  for (const u of snapshot.units || []) {
    const k = tileKey(u.x, u.y)
    const arr = unitsByKey.get(k) || []
    arr.push(u)
    unitsByKey.set(k, arr)
    if (u.owner === snapshot.player) unitPosById.set(u.id, { x: u.x, y: u.y })
  }
  // Also index turn.units_json as fallback for action arrow origin lookup
  for (const u of turn.units_json || []) {
    if (!unitPosById.has(u.id)) unitPosById.set(u.id, { x: u.x, y: u.y })
  }
  for (const c of turn.cities_json || []) {
    if (typeof c.x === 'number' && typeof c.y === 'number' && !cityPosById.has(c.id)) {
      cityPosById.set(c.id, { x: c.x, y: c.y })
    }
  }

  const actions = extractActions(turn, unitPosById, cityPosById)

  // Compute own empire focal center (prefer capital -> own cities -> own units -> revealed center)
  const ownCities = (snapshot.cities || []).filter((c) => c.owner === snapshot.player)
  const capital = ownCities.find((c) => c.is_capital)
  const ownUnits = (snapshot.units || []).filter((u) => u.owner === snapshot.player)

  let ownCenterWx = Number.isFinite(minWx) ? (minWx + maxWx) / 2 : 0
  let ownCenterWy = Number.isFinite(minWy) ? (minWy + maxWy) / 2 : 0
  if (capital) {
    const p = hexToWorld(capital.x, capital.y, BASE_HEX_RADIUS, unwrapThreshold, snapshot.width)
    ownCenterWx = p.wx
    ownCenterWy = p.wy
  } else if (ownCities.length > 0) {
    let sx = 0
    let sy = 0
    for (const c of ownCities) {
      const p = hexToWorld(c.x, c.y, BASE_HEX_RADIUS, unwrapThreshold, snapshot.width)
      sx += p.wx
      sy += p.wy
    }
    ownCenterWx = sx / ownCities.length
    ownCenterWy = sy / ownCities.length
  } else if (ownUnits.length > 0) {
    let sx = 0
    let sy = 0
    for (const u of ownUnits) {
      const p = hexToWorld(u.x, u.y, BASE_HEX_RADIUS, unwrapThreshold, snapshot.width)
      sx += p.wx
      sy += p.wy
    }
    ownCenterWx = sx / ownUnits.length
    ownCenterWy = sy / ownUnits.length
  }

  if (!Number.isFinite(minWx)) {
    minWx = -120
    maxWx = 120
    minWy = -120
    maxWy = 120
  }

  return {
    snapshot,
    isSynthetic,
    tileByKey,
    playerById,
    citiesByKey,
    unitsByKey,
    actions,
    unwrapThreshold,
    minWx,
    maxWx,
    minWy,
    maxWy,
    ownCenterWx,
    ownCenterWy,
    visibleCount,
  }
}

// ============================================================================
// Canvas 2D Civ 6 Strategic View Renderer
// ============================================================================

function traceHex(ctx: CanvasRenderingContext2D, verts: Array<[number, number]>) {
  ctx.beginPath()
  ctx.moveTo(verts[0][0], verts[0][1])
  for (let i = 1; i < 6; i++) {
    ctx.lineTo(verts[i][0], verts[i][1])
  }
  ctx.closePath()
}

function drawHillsGlyph(ctx: CanvasRenderingContext2D, cx: number, cy: number, R: number) {
  ctx.save()
  ctx.strokeStyle = 'rgba(20, 26, 22, 0.42)'
  ctx.fillStyle = 'rgba(255, 255, 255, 0.09)'
  ctx.lineWidth = Math.max(1, R * 0.05)

  // Left mound
  ctx.beginPath()
  ctx.arc(cx - R * 0.24, cy + R * 0.14, R * 0.28, Math.PI * 1.05, Math.PI * 1.95)
  ctx.fill()
  ctx.stroke()

  // Right mound
  ctx.beginPath()
  ctx.arc(cx + R * 0.2, cy + R * 0.2, R * 0.26, Math.PI * 1.05, Math.PI * 1.95)
  ctx.fill()
  ctx.stroke()
  ctx.restore()
}

function drawMountainGlyph(ctx: CanvasRenderingContext2D, cx: number, cy: number, R: number) {
  ctx.save()
  // Back smaller peak
  ctx.beginPath()
  ctx.moveTo(cx - R * 0.52, cy + R * 0.34)
  ctx.lineTo(cx - R * 0.18, cy - R * 0.24)
  ctx.lineTo(cx + R * 0.12, cy + R * 0.34)
  ctx.closePath()
  ctx.fillStyle = '#3B4249'
  ctx.fill()

  // Main central peak
  ctx.beginPath()
  ctx.moveTo(cx - R * 0.34, cy + R * 0.38)
  ctx.lineTo(cx + R * 0.08, cy - R * 0.46)
  ctx.lineTo(cx + R * 0.52, cy + R * 0.38)
  ctx.closePath()
  ctx.fillStyle = '#4E5861'
  ctx.fill()
  ctx.strokeStyle = 'rgba(15, 20, 26, 0.65)'
  ctx.lineWidth = 1
  ctx.stroke()

  // Snow cap
  ctx.beginPath()
  ctx.moveTo(cx + R * 0.08, cy - R * 0.46)
  ctx.lineTo(cx - R * 0.08, cy - R * 0.14)
  ctx.lineTo(cx + R * 0.04, cy - R * 0.18)
  ctx.lineTo(cx + R * 0.12, cy - R * 0.12)
  ctx.lineTo(cx + R * 0.24, cy - R * 0.15)
  ctx.closePath()
  ctx.fillStyle = '#E6EEF5'
  ctx.fill()
  ctx.restore()
}

function drawFeatureGlyph(ctx: CanvasRenderingContext2D, cx: number, cy: number, R: number, feat: string) {
  ctx.save()
  if (feat === 'for') {
    // Stylized pine trees
    const trees = [
      { dx: -0.26, dy: 0.02, s: 0.26 },
      { dx: 0.24, dy: 0.06, s: 0.25 },
      { dx: 0.0, dy: -0.14, s: 0.3 },
    ]
    for (const tr of trees) {
      const tx = cx + tr.dx * R
      const ty = cy + tr.dy * R
      const s = tr.s * R
      ctx.beginPath()
      ctx.moveTo(tx, ty - s)
      ctx.lineTo(tx - s * 0.72, ty + s * 0.65)
      ctx.lineTo(tx + s * 0.72, ty + s * 0.65)
      ctx.closePath()
      ctx.fillStyle = '#1E4627'
      ctx.fill()
      ctx.strokeStyle = '#387043'
      ctx.lineWidth = 0.8
      ctx.stroke()
    }
  } else if (feat === 'jun') {
    // Lush rainforest canopy domes
    const domes = [
      { dx: -0.24, dy: 0.08, r: 0.22, c: '#19542F' },
      { dx: 0.22, dy: 0.1, r: 0.21, c: '#1E6137' },
      { dx: 0.0, dy: -0.12, r: 0.24, c: '#23703F' },
    ]
    for (const d of domes) {
      ctx.beginPath()
      ctx.arc(cx + d.dx * R, cy + d.dy * R, d.r * R, 0, Math.PI * 2)
      ctx.fillStyle = d.c
      ctx.fill()
      ctx.strokeStyle = 'rgba(104, 211, 145, 0.32)'
      ctx.lineWidth = 0.9
      ctx.stroke()
    }
  } else if (feat === 'mar') {
    // Marsh water streaks + reeds
    ctx.strokeStyle = '#38B2AC'
    ctx.lineWidth = 1.4
    for (const dy of [-0.12, 0.05, 0.2]) {
      ctx.beginPath()
      ctx.moveTo(cx - R * 0.35, cy + dy * R)
      ctx.lineTo(cx + R * 0.35, cy + dy * R)
      ctx.stroke()
    }
  } else if (feat === 'fp') {
    // Floodplains fertile shimmer bands
    ctx.strokeStyle = 'rgba(134, 239, 172, 0.35)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(cx - R * 0.4, cy - R * 0.06)
    ctx.quadraticCurveTo(cx, cy - R * 0.2, cx + R * 0.4, cy - R * 0.04)
    ctx.moveTo(cx - R * 0.32, cy + R * 0.14)
    ctx.quadraticCurveTo(cx, cy + R * 0.02, cx + R * 0.34, cy + R * 0.16)
    ctx.stroke()
  } else if (feat === 'oas') {
    ctx.beginPath()
    ctx.ellipse(cx, cy + R * 0.04, R * 0.32, R * 0.2, 0, 0, Math.PI * 2)
    ctx.fillStyle = '#22B8CF'
    ctx.fill()
    ctx.strokeStyle = '#40C057'
    ctx.lineWidth = 1.6
    ctx.stroke()
  } else if (feat === 'ree') {
    ctx.strokeStyle = '#38D9A9'
    ctx.lineWidth = 1.3
    ctx.beginPath()
    ctx.arc(cx, cy, R * 0.32, 0.2, Math.PI * 1.4)
    ctx.stroke()
  } else if (feat === 'ice') {
    ctx.fillStyle = 'rgba(226, 241, 252, 0.72)'
    ctx.beginPath()
    ctx.moveTo(cx - R * 0.38, cy + R * 0.12)
    ctx.lineTo(cx - R * 0.12, cy - R * 0.32)
    ctx.lineTo(cx + R * 0.36, cy - R * 0.1)
    ctx.lineTo(cx + R * 0.18, cy + R * 0.32)
    ctx.closePath()
    ctx.fill()
  } else if (feat === 'vol') {
    ctx.beginPath()
    ctx.moveTo(cx - R * 0.42, cy + R * 0.36)
    ctx.lineTo(cx - R * 0.12, cy - R * 0.34)
    ctx.lineTo(cx + R * 0.12, cy - R * 0.34)
    ctx.lineTo(cx + R * 0.42, cy + R * 0.36)
    ctx.closePath()
    ctx.fillStyle = '#3B2C2A'
    ctx.fill()
    ctx.beginPath()
    ctx.arc(cx, cy - R * 0.32, R * 0.13, 0, Math.PI * 2)
    ctx.fillStyle = '#F97316'
    ctx.fill()
  } else if (feat === 'geo') {
    ctx.beginPath()
    ctx.arc(cx, cy, R * 0.24, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(79, 209, 197, 0.55)'
    ctx.fill()
    ctx.strokeStyle = '#99F6E4'
    ctx.lineWidth = 1.2
    ctx.stroke()
  } else if (feat.startsWith('nw:')) {
    // Natural wonder radiant star emblem
    ctx.beginPath()
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4 - Math.PI / 2
      const rad = i % 2 === 0 ? R * 0.44 : R * 0.18
      const px = cx + Math.cos(a) * rad
      const py = cy + Math.sin(a) * rad
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
    ctx.fillStyle = 'rgba(250, 204, 21, 0.85)'
    ctx.fill()
    ctx.strokeStyle = '#FEF08A'
    ctx.lineWidth = 1.2
    ctx.stroke()
  }
  ctx.restore()
}

function getDistrictStyle(code: string): { color: string; short: string } {
  if (code.includes('CAMPUS')) return { color: '#38BDF8', short: '学' }
  if (code.includes('HOLY')) return { color: '#F8FAFC', short: '圣' }
  if (code.includes('ENCAMPMENT')) return { color: '#F87171', short: '军' }
  if (code.includes('COMMERCIAL')) return { color: '#FACC15', short: '商' }
  if (code.includes('HARBOR')) return { color: '#22D3EE', short: '港' }
  if (code.includes('INDUSTRIAL')) return { color: '#FB923C', short: '工' }
  if (code.includes('THEATER')) return { color: '#C084FC', short: '剧' }
  if (code.includes('ENTERTAINMENT') || code.includes('WATER_ENTERTAINMENT')) return { color: '#F472B6', short: '娱' }
  if (code.includes('AQUEDUCT') || code.includes('DAM') || code.includes('CANAL')) return { color: '#60A5FA', short: '水' }
  if (code.includes('GOVERNMENT') || code.includes('DIPLOMATIC')) return { color: '#A78BFA', short: '政' }
  if (code.includes('SPACEPORT')) return { color: '#E2E8F0', short: '航' }
  if (code.includes('PRESERVE')) return { color: '#4ADE80', short: '保' }
  return { color: '#94A3B8', short: '区' }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  dashed: boolean,
  scale: number
) {
  const dx = x2 - x1
  const dy = y2 - y1
  const dist = Math.hypot(dx, dy)
  if (dist < 2) return
  const ux = dx / dist
  const uy = dy / dist
  // Trim start & end slightly so arrowheads don't cover center icons
  const trimStart = Math.min(dist * 0.25, 10 / scale)
  const trimEnd = Math.min(dist * 0.25, 11 / scale)
  const sx = x1 + ux * trimStart
  const sy = y1 + uy * trimStart
  const ex = x2 - ux * trimEnd
  const ey = y2 - uy * trimEnd

  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = Math.max(2, 2.6 / scale)
  ctx.lineCap = 'round'
  if (dashed) ctx.setLineDash([6 / scale, 4 / scale])

  ctx.beginPath()
  ctx.moveTo(sx, sy)
  ctx.lineTo(ex, ey)
  ctx.stroke()

  ctx.setLineDash([])
  const headLen = Math.max(6, 9 / scale)
  const angle = Math.atan2(ey - sy, ex - sx)
  ctx.beginPath()
  ctx.moveTo(ex, ey)
  ctx.lineTo(ex - headLen * Math.cos(angle - Math.PI / 6), ey - headLen * Math.sin(angle - Math.PI / 6))
  ctx.lineTo(ex - headLen * Math.cos(angle + Math.PI / 6), ey - headLen * Math.sin(angle + Math.PI / 6))
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

export interface RenderViewport {
  width: number
  height: number
  offsetX: number
  offsetY: number
  zoom: number
}

export function renderStrategicMapCanvas(
  ctx: CanvasRenderingContext2D,
  prepared: PreparedStrategicMap,
  viewport: RenderViewport,
  layers: MapLayerOptions,
  hoveredHex: { x: number; y: number } | null,
  selectedHex: { x: number; y: number } | null
) {
  const { width, height, offsetX, offsetY, zoom } = viewport
  const { snapshot, tileByKey, playerById, unwrapThreshold } = prepared
  const R = BASE_HEX_RADIUS

  // 1. Dark cartographic shroud backdrop
  ctx.fillStyle = '#090D12'
  ctx.fillRect(0, 0, width, height)

  // Subtle decorative background grid lines (screen space)
  ctx.save()
  ctx.strokeStyle = 'rgba(31, 40, 51, 0.35)'
  ctx.lineWidth = 1
  const bgStep = 48
  for (let gx = ((offsetX % bgStep) + bgStep) % bgStep; gx < width; gx += bgStep) {
    ctx.beginPath()
    ctx.moveTo(gx, 0)
    ctx.lineTo(gx, height)
    ctx.stroke()
  }
  for (let gy = ((offsetY % bgStep) + bgStep) % bgStep; gy < height; gy += bgStep) {
    ctx.beginPath()
    ctx.moveTo(0, gy)
    ctx.lineTo(width, gy)
    ctx.stroke()
  }
  ctx.restore()

  ctx.save()
  ctx.translate(offsetX, offsetY)
  ctx.scale(zoom, zoom)

  // Compute visible world bounds for fast viewport culling
  const pad = R * 3
  const viewMinWx = -offsetX / zoom - pad
  const viewMaxWx = (width - offsetX) / zoom + pad
  const viewMinWy = -offsetY / zoom - pad
  const viewMaxWy = (height - offsetY) / zoom + pad

  const visibleTiles: Array<{
    tile: StrategicMapTile
    wx: number
    wy: number
    verts: Array<[number, number]>
  }> = []

  for (const tile of snapshot.tiles) {
    const { wx, wy } = hexToWorld(tile.x, tile.y, R, unwrapThreshold, snapshot.width)
    if (wx < viewMinWx || wx > viewMaxWx || wy < viewMinWy || wy > viewMaxWy) continue
    visibleTiles.push({ tile, wx, wy, verts: hexVertices(wx, wy, R) })
  }

  // 2. Terrain Fill + Topography + Features + Territory Tint + Fog of War
  for (const item of visibleTiles) {
    const { tile, wx, wy, verts } = item
    const meta = TERRAIN_META[tile.t] || TERRAIN_META.unk

    traceHex(ctx, verts)
    ctx.fillStyle = meta.fill
    ctx.fill()

    // Synthetic tile dashed outline
    if (tile.t === 'unk') {
      ctx.strokeStyle = 'rgba(139, 152, 168, 0.25)'
      ctx.lineWidth = 0.9
      ctx.stroke()
    }

    if (meta.hills) drawHillsGlyph(ctx, wx, wy, R)
    if (meta.mountain) drawMountainGlyph(ctx, wx, wy, R)
    if (tile.f) drawFeatureGlyph(ctx, wx, wy, R, tile.f)

    // Subtle territory wash
    if (tile.ow !== undefined && tile.ow >= 0) {
      const ownerColor = getPlayerColor(playerById.get(tile.ow), tile.ow, snapshot.player)
      traceHex(ctx, verts)
      ctx.fillStyle = ownerColor
      ctx.globalAlpha = 0.14
      ctx.fill()
      ctx.globalAlpha = 1
    }

    // Fog of War overlay (explored but not currently visible)
    if (tile.v === 1) {
      traceHex(ctx, verts)
      ctx.fillStyle = 'rgba(7, 11, 16, 0.48)'
      ctx.fill()
    }

    // Hex grid lines
    if (layers.grid) {
      traceHex(ctx, verts)
      ctx.strokeStyle = tile.v === 1 ? 'rgba(11, 15, 20, 0.42)' : 'rgba(11, 15, 20, 0.34)'
      ctx.lineWidth = Math.max(0.6, 0.9 / zoom)
      ctx.stroke()
    }
  }

  // 3. Roads connecting adjacent roaded tiles
  ctx.save()
  ctx.strokeStyle = 'rgba(214, 179, 126, 0.68)'
  ctx.lineWidth = Math.max(1.8, 2.4 / zoom)
  ctx.lineCap = 'round'
  for (const { tile, wx, wy } of visibleTiles) {
    if (tile.rd === undefined || tile.rd < 0) continue
    const neighbors = getHexNeighbors(tile.x, tile.y, snapshot.width, snapshot.wrap_x)
    for (const n of neighbors) {
      if (n.edgeIdx > 2) continue // Draw each road pair once (NE, E, SE)
      const nt = tileByKey.get(tileKey(n.x, n.y))
      if (nt && nt.rd !== undefined && nt.rd >= 0) {
        const np = hexToWorld(nt.x, nt.y, R, unwrapThreshold, snapshot.width)
        if (Math.hypot(np.wx - wx, np.wy - wy) < R * 2.5) {
          ctx.beginPath()
          ctx.moveTo(wx, wy)
          ctx.lineTo(np.wx, np.wy)
          ctx.stroke()
        }
      }
    }
  }
  ctx.restore()

  // 4. Rivers (thick crisp blue segments along E=1, SE=2, SW=4 edges)
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const { tile, verts } of visibleTiles) {
    const rv = tile.rv || 0
    if (rv === 0) continue
    const edges: Array<[number, number]> = []
    if (rv & 1) edges.push([1, 2]) // East edge (IsWOfRiver)
    if (rv & 2) edges.push([2, 3]) // South-East edge (IsNWOfRiver)
    if (rv & 4) edges.push([3, 4]) // South-West edge (IsNEOfRiver)
    for (const [a, b] of edges) {
      // Dark bank halo
      ctx.strokeStyle = 'rgba(11, 28, 46, 0.85)'
      ctx.lineWidth = Math.max(4.5, 5.2 / Math.sqrt(zoom))
      ctx.beginPath()
      ctx.moveTo(verts[a][0], verts[a][1])
      ctx.lineTo(verts[b][0], verts[b][1])
      ctx.stroke()

      // Bright river water
      ctx.strokeStyle = '#38BDF8'
      ctx.lineWidth = Math.max(2.6, 3.1 / Math.sqrt(zoom))
      ctx.beginPath()
      ctx.moveTo(verts[a][0], verts[a][1])
      ctx.lineTo(verts[b][0], verts[b][1])
      ctx.stroke()
    }
  }
  ctx.restore()

  // 5. Cultural Borders (inset along edges where neighbor has different owner)
  ctx.save()
  ctx.lineCap = 'round'
  for (const { tile, wx, wy, verts } of visibleTiles) {
    if (tile.ow === undefined || tile.ow < 0) continue
    const borderColor = getPlayerColor(playerById.get(tile.ow), tile.ow, snapshot.player)
    const neighbors = getHexNeighbors(tile.x, tile.y, snapshot.width, snapshot.wrap_x)
    const inset = 0.88
    ctx.strokeStyle = borderColor
    ctx.lineWidth = Math.max(2.2, 2.8 / Math.sqrt(zoom))
    for (const n of neighbors) {
      const nt = tileByKey.get(tileKey(n.x, n.y))
      if (!nt || nt.ow !== tile.ow) {
        const vA = verts[n.edgeIdx]
        const vB = verts[(n.edgeIdx + 1) % 6]
        const ax = wx + (vA[0] - wx) * inset
        const ay = wy + (vA[1] - wy) * inset
        const bx = wx + (vB[0] - wx) * inset
        const by = wy + (vB[1] - wy) * inset
        ctx.beginPath()
        ctx.moveTo(ax, ay)
        ctx.lineTo(bx, by)
        ctx.stroke()
      }
    }
  }
  ctx.restore()

  // 6. Districts, World Wonders, Improvements, Tribal Villages & Barbarian Camps
  for (const { tile, wx, wy } of visibleTiles) {
    // Non-city-center districts
    if (tile.di && tile.di !== 'DISTRICT_CITY_CENTER') {
      const ds = getDistrictStyle(tile.di)
      ctx.save()
      ctx.beginPath()
      ctx.arc(wx, wy - R * 0.08, R * 0.34, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(11, 15, 20, 0.86)'
      ctx.fill()
      ctx.strokeStyle = ds.color
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.fillStyle = ds.color
      ctx.font = `700 ${Math.round(R * 0.34)}px "PingFang SC", "Microsoft YaHei", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(ds.short, wx, wy - R * 0.06)
      ctx.restore()
    }

    // World Wonder
    if (tile.wo) {
      ctx.save()
      ctx.beginPath()
      ctx.moveTo(wx, wy - R * 0.42)
      ctx.lineTo(wx + R * 0.36, wy)
      ctx.lineTo(wx, wy + R * 0.36)
      ctx.lineTo(wx - R * 0.36, wy)
      ctx.closePath()
      ctx.fillStyle = 'rgba(250, 204, 21, 0.25)'
      ctx.fill()
      ctx.strokeStyle = '#FACC15'
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.fillStyle = '#FEF08A'
      ctx.font = `700 ${Math.round(R * 0.32)}px "PingFang SC", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('奇', wx, wy)
      ctx.restore()
    }

    // Special improvements: Goody Hut & Barbarian Camp
    if (tile.im === 'IMPROVEMENT_GOODY_HUT') {
      ctx.save()
      ctx.beginPath()
      ctx.arc(wx, wy, R * 0.34, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255, 181, 71, 0.25)'
      ctx.fill()
      ctx.strokeStyle = '#FFB547'
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.fillStyle = '#FFE082'
      ctx.font = `700 ${Math.round(R * 0.34)}px "PingFang SC", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('村', wx, wy + 1)
      ctx.restore()
    } else if (tile.im === 'IMPROVEMENT_BARBARIAN_CAMP') {
      ctx.save()
      ctx.beginPath()
      ctx.arc(wx, wy, R * 0.36, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(248, 81, 73, 0.28)'
      ctx.fill()
      ctx.strokeStyle = '#F85149'
      ctx.lineWidth = 2.2
      ctx.stroke()
      ctx.fillStyle = '#FECACA'
      ctx.font = `700 ${Math.round(R * 0.34)}px "PingFang SC", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('蛮', wx, wy + 1)
      ctx.restore()
    } else if (tile.im && zoom >= 0.65) {
      // Standard improvement small badge bottom-left
      ctx.save()
      const ix = wx - R * 0.42
      const iy = wy + R * 0.32
      ctx.beginPath()
      ctx.arc(ix, iy, R * 0.16, 0, Math.PI * 2)
      ctx.fillStyle = tile.ip ? '#991B1B' : 'rgba(17, 22, 29, 0.85)'
      ctx.fill()
      ctx.strokeStyle = tile.ip ? '#F87171' : '#8B98A8'
      ctx.lineWidth = 1.1
      ctx.stroke()
      ctx.fillStyle = tile.ip ? '#FCA5A5' : '#E6EDF3'
      ctx.font = `600 ${Math.round(R * 0.19)}px "PingFang SC", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const shortIm = (tile.im_name || '改').slice(0, 1)
      ctx.fillText(tile.ip ? '毁' : shortIm, ix, iy + 0.5)
      ctx.restore()
    }
  }

  // 7. Resources badges (top-right of hex)
  if (layers.resources) {
    for (const { tile, wx, wy } of visibleTiles) {
      if (!tile.rs) continue
      const rx = wx + R * 0.36
      const ry = wy - R * 0.32
      const badgeR = R * 0.24
      const ringColor =
        tile.rc === 'S' ? '#F87171' : tile.rc === 'L' ? '#C084FC' : '#FACC15'
      const bgFill =
        tile.rc === 'S' ? '#451A1A' : tile.rc === 'L' ? '#36194A' : '#3B3214'

      ctx.save()
      ctx.beginPath()
      ctx.arc(rx, ry, badgeR, 0, Math.PI * 2)
      ctx.fillStyle = bgFill
      ctx.fill()
      ctx.strokeStyle = ringColor
      ctx.lineWidth = 1.4
      ctx.stroke()

      if (zoom >= 0.55) {
        const ch = (tile.rs_name || tile.rs.replace('RESOURCE_', '')).slice(0, 1)
        ctx.fillStyle = '#F8FAFC'
        ctx.font = `700 ${Math.round(R * 0.24)}px "PingFang SC", "Microsoft YaHei", sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(ch, rx, ry + 0.5)
      }
      ctx.restore()
    }
  }

  // 8. Tile Yields (bottom edge of hex)
  if (layers.yields && zoom >= 0.72) {
    const yieldColors = ['#4ADE80', '#FB923C', '#FACC15', '#38BDF8', '#C084FC', '#E2E8F0']
    for (const { tile, wx, wy } of visibleTiles) {
      if (!tile.ylds || tile.ylds.length < 6) continue
      const active: Array<{ val: number; color: string }> = []
      for (let i = 0; i < 6; i++) {
        if (tile.ylds[i] > 0) active.push({ val: tile.ylds[i], color: yieldColors[i] })
      }
      if (active.length === 0) continue
      const itemW = R * 0.3
      const startX = wx - ((active.length - 1) * itemW) / 2
      const yPos = wy + R * 0.52

      ctx.save()
      ctx.font = `700 ${Math.round(R * 0.23)}px "JetBrains Mono", monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      active.forEach((item, idx) => {
        const px = startX + idx * itemW
        ctx.beginPath()
        ctx.arc(px, yPos, R * 0.145, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(9, 13, 18, 0.88)'
        ctx.fill()
        ctx.strokeStyle = item.color
        ctx.lineWidth = 0.9
        ctx.stroke()
        ctx.fillStyle = item.color
        ctx.fillText(String(item.val), px, yPos + 0.5)
      })
      ctx.restore()
    }
  }

  // 9. Optional Hex Coordinates
  if (layers.coords && zoom >= 0.85) {
    ctx.save()
    ctx.font = `500 ${Math.round(R * 0.22)}px "JetBrains Mono", monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = 'rgba(230, 237, 243, 0.55)'
    for (const { tile, wx, wy } of visibleTiles) {
      ctx.fillText(`${tile.x},${tile.y}`, wx, wy + R * 0.24)
    }
    ctx.restore()
  }

  // 10. Settler candidate sites subtle diamond marker
  if (layers.actions && snapshot.settler_sites && snapshot.settler_sites.length > 0) {
    ctx.save()
    for (const site of snapshot.settler_sites.slice(0, 6)) {
      const { wx, wy } = hexToWorld(site.x, site.y, R, unwrapThreshold, snapshot.width)
      ctx.beginPath()
      ctx.arc(wx, wy, R * 0.45, 0, Math.PI * 2)
      ctx.strokeStyle = site.fresh_water ? 'rgba(56, 189, 248, 0.7)' : 'rgba(198, 255, 61, 0.55)'
      ctx.setLineDash([4, 3])
      ctx.lineWidth = 1.6
      ctx.stroke()
    }
    ctx.setLineDash([])
    ctx.restore()
  }

  // 11. Planned / Executed Action Overlays
  if (layers.actions && prepared.actions.length > 0) {
    for (const act of prepared.actions) {
      const from = hexToWorld(act.fromX, act.fromY, R, unwrapThreshold, snapshot.width)
      const to = hexToWorld(act.toX, act.toY, R, unwrapThreshold, snapshot.width)
      const isConfirmed = act.status === 'confirmed' || act.status === 'executed'
      const isBlocked = act.status === 'blocked' || act.status === 'failed'

      if (act.kind === 'move' && (act.fromX !== act.toX || act.fromY !== act.toY)) {
        const col = isBlocked ? '#FFB547' : isConfirmed ? '#C6FF3D' : '#38BDF8'
        drawArrow(ctx, from.wx, from.wy, to.wx, to.wy, col, !isConfirmed, zoom)
      } else if (act.kind === 'attack') {
        drawArrow(ctx, from.wx, from.wy, to.wx, to.wy, '#F85149', !isConfirmed, zoom)
        // Crosshair on target
        ctx.save()
        ctx.strokeStyle = '#F85149'
        ctx.lineWidth = Math.max(1.5, 2 / zoom)
        ctx.beginPath()
        ctx.arc(to.wx, to.wy, R * 0.46, 0, Math.PI * 2)
        ctx.stroke()
        ctx.restore()
      } else if (act.kind === 'found_city' || act.kind === 'place' || act.kind === 'build') {
        ctx.save()
        ctx.strokeStyle = act.kind === 'found_city' ? '#C6FF3D' : '#38BDF8'
        ctx.lineWidth = Math.max(2, 2.4 / zoom)
        ctx.setLineDash([5 / zoom, 3 / zoom])
        ctx.beginPath()
        ctx.arc(to.wx, to.wy, R * 0.55, 0, Math.PI * 2)
        ctx.stroke()
        ctx.restore()
      }
    }
  }

  // 12. Units (Civ 6 Strategic View Medallions, stacked cleanly if >1 on same hex)
  for (const [, tileUnits] of prepared.unitsByKey) {
    const first = tileUnits[0]
    const base = hexToWorld(first.x, first.y, R, unwrapThreshold, snapshot.width)
    if (base.wx < viewMinWx || base.wx > viewMaxWx || base.wy < viewMinWy || base.wy > viewMaxWy) {
      continue
    }

    tileUnits.forEach((u, idx) => {
      const spread = tileUnits.length > 1 ? (idx - (tileUnits.length - 1) / 2) * (R * 0.52) : 0
      const ux = base.wx + spread
      const uy = base.wy - R * 0.04
      const ownerPlayer = playerById.get(u.owner)
      const isOwn = u.owner === snapshot.player
      const isHostile =
        ownerPlayer?.kind === 'barbarian' ||
        ownerPlayer?.relation === 'war' ||
        u.owner === 63
      const accent = isOwn ? '#C6FF3D' : isHostile ? '#F85149' : getPlayerColor(ownerPlayer, u.owner, snapshot.player)
      const isCivilian = u.formation === 'civilian' || /开拓者|建造者|商人|伟人/.test(u.type_name || u.name)

      const badgeR = R * 0.36
      ctx.save()

      // Drop shadow
      ctx.shadowColor = 'rgba(0, 0, 0, 0.7)'
      ctx.shadowBlur = 5

      if (isCivilian) {
        // Diamond badge for civilian units
        ctx.beginPath()
        ctx.moveTo(ux, uy - badgeR * 1.12)
        ctx.lineTo(ux + badgeR * 1.12, uy)
        ctx.lineTo(ux, uy + badgeR * 1.12)
        ctx.lineTo(ux - badgeR * 1.12, uy)
        ctx.closePath()
      } else if (isHostile) {
        // Pointed shield for hostile units
        ctx.beginPath()
        ctx.moveTo(ux - badgeR, uy - badgeR * 0.85)
        ctx.lineTo(ux + badgeR, uy - badgeR * 0.85)
        ctx.lineTo(ux + badgeR, uy + badgeR * 0.2)
        ctx.lineTo(ux, uy + badgeR * 1.15)
        ctx.lineTo(ux - badgeR, uy + badgeR * 0.2)
        ctx.closePath()
      } else {
        // Circle medallion for military / support
        ctx.beginPath()
        ctx.arc(ux, uy, badgeR, 0, Math.PI * 2)
      }

      ctx.fillStyle = isOwn ? '#132018' : isHostile ? '#2A1114' : '#131C27'
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.strokeStyle = accent
      ctx.lineWidth = isOwn && u.moves > 0 ? 2.4 : 1.7
      ctx.stroke()

      // Unit short 1-char label inside medallion
      const shortName = (u.type_name || u.name || '?').replace(/^第\s*\d+\s*/, '').slice(0, 1)
      ctx.fillStyle = isOwn ? '#ECFCCB' : isHostile ? '#FEE2E2' : '#E6EDF3'
      ctx.font = `700 ${Math.round(R * 0.34)}px "PingFang SC", "Microsoft YaHei", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(shortName, ux, uy + 0.5)

      // Active MP dot on own units with moves remaining
      if (isOwn && u.moves > 0) {
        ctx.beginPath()
        ctx.arc(ux + badgeR * 0.78, uy - badgeR * 0.72, R * 0.12, 0, Math.PI * 2)
        ctx.fillStyle = '#C6FF3D'
        ctx.fill()
        ctx.strokeStyle = '#0B0F14'
        ctx.lineWidth = 1.2
        ctx.stroke()
      }

      // HP bar if damaged
      if (u.hp < 100) {
        const bw = R * 0.74
        const bh = 3.2
        const bx = ux - bw / 2
        const by = uy + badgeR + 2.5
        ctx.fillStyle = '#0B0F14'
        ctx.fillRect(bx, by, bw, bh)
        ctx.fillStyle = u.hp < 40 ? '#F85149' : u.hp < 70 ? '#FFB547' : '#4ADE80'
        ctx.fillRect(bx, by, bw * Math.max(0, Math.min(1, u.hp / 100)), bh)
      }

      ctx.restore()
    })
  }

  // 13. City Banners (Civ 6 floating nameplates)
  if (layers.labels) {
    for (const c of snapshot.cities || []) {
      const pos = hexToWorld(c.x, c.y, R, unwrapThreshold, snapshot.width)
      if (pos.wx < viewMinWx || pos.wx > viewMaxWx || pos.wy < viewMinWy || pos.wy > viewMaxWy) {
        continue
      }

      const ownerPlayer = playerById.get(c.owner)
      const accent = getPlayerColor(ownerPlayer, c.owner, snapshot.player)
      const isOwn = c.owner === snapshot.player

      ctx.save()
      // City center fortress marker on hex
      ctx.beginPath()
      ctx.arc(pos.wx, pos.wy, R * 0.24, 0, Math.PI * 2)
      ctx.fillStyle = accent
      ctx.fill()
      ctx.strokeStyle = '#0B0F14'
      ctx.lineWidth = 2
      ctx.stroke()

      // Banner geometry (keep readable across zoom levels)
      const fontSize = Math.max(10.5, Math.min(13, 11.5 / Math.sqrt(zoom)))
      const labelText = `${c.is_capital ? '★ ' : ''}${c.name}`
      ctx.font = `700 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`
      const textW = ctx.measureText(labelText).width
      const popBadgeW = fontSize * 1.65
      const defText = c.defense > 0 ? ` ${c.defense}` : ''
      const defW = defText ? ctx.measureText(defText).width + 6 : 0
      const bannerH = fontSize * 1.75
      const bannerW = popBadgeW + textW + defW + 14
      const bx = pos.wx - bannerW / 2
      const by = pos.wy - R * 0.98 - bannerH * 0.45

      ctx.shadowColor = 'rgba(0,0,0,0.75)'
      ctx.shadowBlur = 8
      drawRoundedRect(ctx, bx, by, bannerW, bannerH, bannerH / 2)
      ctx.fillStyle = isOwn ? 'rgba(13, 21, 18, 0.94)' : 'rgba(15, 21, 29, 0.94)'
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.strokeStyle = accent
      ctx.lineWidth = isOwn ? 1.8 : 1.4
      ctx.stroke()

      // Population circle on left of banner
      const popCx = bx + bannerH / 2
      const popCy = by + bannerH / 2
      ctx.beginPath()
      ctx.arc(popCx, popCy, bannerH * 0.38, 0, Math.PI * 2)
      ctx.fillStyle = accent
      ctx.fill()
      ctx.fillStyle = '#0B0F14'
      ctx.font = `800 ${fontSize * 0.88}px "JetBrains Mono", monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(c.population), popCx, popCy + 0.5)

      // City Name
      ctx.fillStyle = '#F1F5F9'
      ctx.font = `700 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(labelText, bx + popBadgeW + 3, popCy + 0.5)

      // Defense number
      if (defText) {
        ctx.fillStyle = '#94A3B8'
        ctx.font = `600 ${fontSize * 0.85}px "JetBrains Mono", monospace`
        ctx.fillText(defText, bx + popBadgeW + textW + 5, popCy + 0.5)
      }

      // Damaged city HP bar
      if (c.hp_pct < 100) {
        const hpY = by + bannerH + 2
        ctx.fillStyle = '#0B0F14'
        ctx.fillRect(bx + 6, hpY, bannerW - 12, 3)
        ctx.fillStyle = c.hp_pct < 45 ? '#F85149' : '#FFB547'
        ctx.fillRect(bx + 6, hpY, ((bannerW - 12) * Math.max(0, c.hp_pct)) / 100, 3)
      }

      ctx.restore()
    }
  }

  // 14. Hovered & Selected Hex Focus Rings
  if (hoveredHex) {
    const pos = hexToWorld(hoveredHex.x, hoveredHex.y, R, unwrapThreshold, snapshot.width)
    const verts = hexVertices(pos.wx, pos.wy, R)
    ctx.save()
    traceHex(ctx, verts)
    ctx.fillStyle = 'rgba(198, 255, 61, 0.14)'
    ctx.fill()
    ctx.strokeStyle = 'rgba(198, 255, 61, 0.78)'
    ctx.lineWidth = Math.max(1.8, 2.2 / zoom)
    ctx.stroke()
    ctx.restore()
  }

  if (selectedHex) {
    const pos = hexToWorld(selectedHex.x, selectedHex.y, R, unwrapThreshold, snapshot.width)
    const verts = hexVertices(pos.wx, pos.wy, R)
    ctx.save()
    traceHex(ctx, verts)
    ctx.strokeStyle = '#C6FF3D'
    ctx.lineWidth = Math.max(2.6, 3.2 / zoom)
    ctx.shadowColor = 'rgba(198, 255, 61, 0.65)'
    ctx.shadowBlur = 10
    ctx.stroke()
    ctx.restore()
  }

  ctx.restore()
}
