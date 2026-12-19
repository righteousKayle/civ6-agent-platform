import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Compass,
  Crosshair,
  Expand,
  Eye,
  LocateFixed,
  Map as MapIcon,
  Minimize2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Swords,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import type { MatchTurn, StrategicMapTile } from '../../types'
import {
  BASE_HEX_RADIUS,
  FEATURE_LABEL,
  TERRAIN_META,
  getPlayerColor,
  hexToWorld,
  prepareStrategicMap,
  renderStrategicMapCanvas,
  tileKey,
  worldToHex,
  type MapLayerOptions,
  type PreparedStrategicMap,
} from '../../lib/strategicMap'

export interface MapFocusRequest {
  x: number
  y: number
  seq: number
}

interface StrategicMapPanelProps {
  turn: MatchTurn
  isOngoing: boolean
  syncingTurn: boolean
  focusRequest?: MapFocusRequest | null
  onSyncTurn?: () => Promise<void>
  onCollapsedChange?: (collapsed: boolean) => void
}

interface CameraState {
  offsetX: number
  offsetY: number
  zoom: number
}

const DEFAULT_LAYERS: MapLayerOptions = {
  grid: true,
  yields: true,
  resources: true,
  actions: true,
  labels: true,
  coords: false,
}

const YIELD_META = [
  { label: '粮', color: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10' },
  { label: '锤', color: 'text-orange-400 border-orange-500/30 bg-orange-500/10' },
  { label: '金', color: 'text-yellow-400 border-yellow-500/30 bg-yellow-500/10' },
  { label: '科', color: 'text-sky-400 border-sky-500/30 bg-sky-500/10' },
  { label: '文', color: 'text-purple-400 border-purple-500/30 bg-purple-500/10' },
  { label: '信', color: 'text-slate-200 border-slate-400/30 bg-slate-400/10' },
]

function describeTerrain(tile: StrategicMapTile): string {
  const base = TERRAIN_META[tile.t]?.label || tile.t
  if (!tile.f) return base
  if (tile.f.startsWith('nw:')) {
    return `${base} · 自然奇观「${tile.nw_name || tile.f.slice(3)}」`
  }
  const fl = FEATURE_LABEL[tile.f]
  return fl ? `${base} · ${fl}` : base
}

function relationLabel(relation: string | undefined, kind: string | undefined): string {
  if (kind === 'me' || relation === 'me') return '我方'
  if (kind === 'barbarian' || relation === 'barbarian') return '蛮族'
  if (kind === 'free_city') return '自由城市'
  if (relation === 'war') return '交战中'
  if (relation === 'suzerain') return '我方宗主城邦'
  if (relation === 'friend') return '宣布友谊'
  if (kind === 'city_state') return '城邦'
  return '中立文明'
}

export function StrategicMapPanel({
  turn,
  isOngoing,
  syncingTurn,
  focusRequest,
  onSyncTurn,
  onCollapsedChange,
}: StrategicMapPanelProps) {
  const [collapsed, setCollapsedState] = useState(false)
  const setCollapsed = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setCollapsedState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        onCollapsedChange?.(resolved)
        return resolved
      })
    },
    [onCollapsedChange]
  )
  const [fullscreen, setFullscreen] = useState(false)
  const [layers, setLayers] = useState<MapLayerOptions>(DEFAULT_LAYERS)
  const [hoveredHex, setHoveredHex] = useState<{ x: number; y: number } | null>(null)
  const [selectedHex, setSelectedHex] = useState<{ x: number; y: number } | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  })
  const canvasSizeRef = useRef(canvasSize)
  canvasSizeRef.current = canvasSize
  const [camera, setCamera] = useState<CameraState>({ offsetX: 360, offsetY: 210, zoom: 1.0 })
  const cameraRef = useRef(camera)
  cameraRef.current = camera
  const selectedHexRef = useRef(selectedHex)
  selectedHexRef.current = selectedHex

  const dragRef = useRef<{
    active: boolean
    moved: boolean
    startX: number
    startY: number
    origOffsetX: number
    origOffsetY: number
  }>({ active: false, moved: false, startX: 0, startY: 0, origOffsetX: 0, origOffsetY: 0 })

  const prepared: PreparedStrategicMap = useMemo(() => prepareStrategicMap(turn), [turn])

  const computeFitAllCamera = useCallback(
    (w: number, h: number): CameraState => {
      const spanX = Math.max(
        BASE_HEX_RADIUS * 6,
        prepared.maxWx - prepared.minWx + BASE_HEX_RADIUS * 4
      )
      const spanY = Math.max(
        BASE_HEX_RADIUS * 6,
        prepared.maxWy - prepared.minWy + BASE_HEX_RADIUS * 4
      )
      const zoom = Math.max(
        0.28,
        Math.min(2.1, Math.min((w * 0.88) / spanX, (h * 0.86) / spanY))
      )
      const midWx = (prepared.minWx + prepared.maxWx) / 2
      const midWy = (prepared.minWy + prepared.maxWy) / 2
      return {
        zoom,
        offsetX: w / 2 - midWx * zoom,
        offsetY: h / 2 - midWy * zoom,
      }
    },
    [prepared]
  )

  const computeAdaptedCamera = useCallback(
    (
      w: number,
      h: number,
      mode: 'all' | 'empire' | 'focus-or-all',
      prevSize?: { width: number; height: number }
    ): CameraState => {
      if (mode === 'empire') {
        const fitAll = computeFitAllCamera(w, h)
        const targetZoom = Math.max(fitAll.zoom, prepared.isSynthetic ? 1.15 : 1.05)
        return {
          zoom: targetZoom,
          offsetX: w / 2 - prepared.ownCenterWx * targetZoom,
          offsetY: h / 2 - prepared.ownCenterWy * targetZoom,
        }
      }

      const fitAll = computeFitAllCamera(w, h)
      const pinned = selectedHexRef.current
      if (mode === 'focus-or-all' && pinned) {
        const { wx, wy } = hexToWorld(
          pinned.x,
          pinned.y,
          BASE_HEX_RADIUS,
          prepared.unwrapThreshold,
          prepared.snapshot.width
        )
        const scaleRatio =
          prevSize && prevSize.width > 40 && prevSize.height > 40
            ? Math.min(w / prevSize.width, h / prevSize.height)
            : 1
        const scaledZoom = cameraRef.current.zoom * scaleRatio
        const targetZoom = Math.max(
          Math.min(fitAll.zoom * 1.15, 2.2),
          Math.min(2.4, Math.max(fitAll.zoom, scaledZoom))
        )
        return {
          zoom: targetZoom,
          offsetX: w / 2 - wx * targetZoom,
          offsetY: h / 2 - wy * targetZoom,
        }
      }

      return fitAll
    },
    [computeFitAllCamera, prepared]
  )

  const fitToBounds = useCallback(
    (mode: 'all' | 'empire', sizeOverride?: { width: number; height: number }) => {
      const w = sizeOverride?.width ?? canvasSizeRef.current.width
      const h = sizeOverride?.height ?? canvasSizeRef.current.height
      if (w < 40 || h < 40) return
      setCamera(computeAdaptedCamera(w, h, mode))
    },
    [computeAdaptedCamera]
  )

  const focusOnCoord = useCallback(
    (x: number, y: number, pin = true) => {
      const w = canvasSizeRef.current.width
      const h = canvasSizeRef.current.height
      const { wx, wy } = hexToWorld(
        x,
        y,
        BASE_HEX_RADIUS,
        prepared.unwrapThreshold,
        prepared.snapshot.width
      )
      if (w >= 40 && h >= 40) {
        const fitAll = computeFitAllCamera(w, h)
        const nextZoom = Math.max(cameraRef.current.zoom, fitAll.zoom, 1.15)
        setCamera({
          zoom: nextZoom,
          offsetX: w / 2 - wx * nextZoom,
          offsetY: h / 2 - wy * nextZoom,
        })
      }
      if (pin) setSelectedHex({ x, y })
      if (collapsed) setCollapsed(false)
    },
    [collapsed, computeFitAllCamera, prepared.snapshot.width, prepared.unwrapThreshold]
  )

  // Track pending auto-fit mode so fullscreen / minimize / turn switch always waits for real measured dimensions
  const pendingFitRef = useRef<{ mode: 'all' | 'focus-or-all'; expectResize: boolean } | null>({
    mode: 'all',
    expectResize: false,
  })
  const lastTurnKeyRef = useRef<string>('')
  const prevFullscreenRef = useRef<boolean>(fullscreen)

  // Reset selection & queue full-map fit when switching turns or receiving new map tiles
  useEffect(() => {
    const key = `${turn.match_id}:${turn.turn_number}:${prepared.snapshot.tiles.length}`
    if (lastTurnKeyRef.current !== key) {
      lastTurnKeyRef.current = key
      setSelectedHex(null)
      selectedHexRef.current = null
      setHoveredHex(null)
      pendingFitRef.current = { mode: 'all', expectResize: false }
      const curSize = canvasSizeRef.current
      if (!collapsed && curSize.width >= 40 && curSize.height >= 40) {
        pendingFitRef.current = null
        setCamera(computeAdaptedCamera(curSize.width, curSize.height, 'all'))
      }
    }
  }, [collapsed, computeAdaptedCamera, prepared.snapshot.tiles.length, turn.match_id, turn.turn_number])

  // Queue smart zoom + focal adaptation whenever fullscreen toggles
  useLayoutEffect(() => {
    if (prevFullscreenRef.current !== fullscreen) {
      prevFullscreenRef.current = fullscreen
      pendingFitRef.current = { mode: 'focus-or-all', expectResize: true }
    }
  }, [fullscreen])

  // Observe canvas container size and adapt zoom + focal point immediately on any real size change
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el || collapsed) return

    const syncSizeAndCamera = (fromRaf = false) => {
      const rect = el.getBoundingClientRect()
      const newW = Math.round(rect.width)
      const newH = Math.round(rect.height)
      if (newW < 40 || newH < 40) return

      const prev = canvasSizeRef.current
      const sizeChanged = prev.width !== newW || prev.height !== newH
      if (sizeChanged) {
        canvasSizeRef.current = { width: newW, height: newH }
        setCanvasSize({ width: newW, height: newH })
      }

      const pending = pendingFitRef.current
      if (pending) {
        if (pending.expectResize && !sizeChanged && !fromRaf) {
          return
        }
        pendingFitRef.current = null
        setCamera(computeAdaptedCamera(newW, newH, pending.mode, prev))
      } else if (sizeChanged && prev.width >= 40 && prev.height >= 40) {
        // Window or layout resized: preserve world focal point and scale zoom proportionally
        const cur = cameraRef.current
        const centerWx = (prev.width / 2 - cur.offsetX) / cur.zoom
        const centerWy = (prev.height / 2 - cur.offsetY) / cur.zoom
        const ratio = Math.min(newW / prev.width, newH / prev.height)
        const nextZoom = Math.max(0.28, Math.min(2.6, cur.zoom * ratio))
        setCamera({
          zoom: nextZoom,
          offsetX: newW / 2 - centerWx * nextZoom,
          offsetY: newH / 2 - centerWy * nextZoom,
        })
      }
    }

    syncSizeAndCamera(false)
    const rafId = requestAnimationFrame(() => syncSizeAndCamera(true))
    const ro = new ResizeObserver(() => syncSizeAndCamera(false))
    ro.observe(el)
    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
    }
  }, [collapsed, computeAdaptedCamera, fullscreen])

  // Handle external focus requests from ResourcePanel
  const lastFocusSeqRef = useRef<number>(0)
  useEffect(() => {
    if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = focusRequest.seq
    focusOnCoord(focusRequest.x, focusRequest.y, true)
  }, [focusOnCoord, focusRequest])

  // Close fullscreen on Escape
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen])

  // Non-passive wheel zoom listener so page does not scroll while zooming map
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || collapsed) return
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const cur = cameraRef.current
      const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16
      const nextZoom = Math.max(0.28, Math.min(2.6, cur.zoom * factor))
      const ratio = nextZoom / cur.zoom
      setCamera({
        zoom: nextZoom,
        offsetX: mx - (mx - cur.offsetX) * ratio,
        offsetY: my - (my - cur.offsetY) * ratio,
      })
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  }, [collapsed, fullscreen])

  // Render HiDPI canvas whenever camera, layers, hover, selection, or data changes
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || collapsed || canvasSize.width < 40 || canvasSize.height < 40) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const targetW = Math.max(1, Math.round(canvasSize.width * dpr))
    const targetH = Math.max(1, Math.round(canvasSize.height * dpr))
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    renderStrategicMapCanvas(
      ctx,
      prepared,
      {
        width: canvasSize.width,
        height: canvasSize.height,
        offsetX: camera.offsetX,
        offsetY: camera.offsetY,
        zoom: camera.zoom,
      },
      layers,
      hoveredHex,
      selectedHex
    )
  }, [camera, canvasSize, collapsed, hoveredHex, layers, prepared, selectedHex])

  const screenToHexCoord = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current
      if (!canvas) return null
      const rect = canvas.getBoundingClientRect()
      const sx = clientX - rect.left
      const sy = clientY - rect.top
      const cur = cameraRef.current
      const wx = (sx - cur.offsetX) / cur.zoom
      const wy = (sy - cur.offsetY) / cur.zoom
      const hex = worldToHex(
        wx,
        wy,
        BASE_HEX_RADIUS,
        prepared.unwrapThreshold,
        prepared.snapshot.width,
        prepared.snapshot.wrap_x
      )
      return prepared.tileByKey.has(tileKey(hex.x, hex.y)) ? hex : null
    },
    [prepared]
  )

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origOffsetX: cameraRef.current.offsetX,
      origOffsetY: cameraRef.current.offsetY,
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.startX
      const dy = e.clientY - dragRef.current.startY
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragRef.current.moved = true
      setCamera((prev) => ({
        ...prev,
        offsetX: dragRef.current.origOffsetX + dx,
        offsetY: dragRef.current.origOffsetY + dy,
      }))
      return
    }
    const hex = screenToHexCoord(e.clientX, e.clientY)
    setHoveredHex((prev) => {
      if (!prev && !hex) return prev
      if (prev && hex && prev.x === hex.x && prev.y === hex.y) return prev
      return hex
    })
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return
    const wasDrag = dragRef.current.moved
    dragRef.current.active = false
    if (!wasDrag) {
      const hex = screenToHexCoord(e.clientX, e.clientY)
      if (!hex) {
        setSelectedHex(null)
      } else {
        setSelectedHex((prev) =>
          prev && prev.x === hex.x && prev.y === hex.y ? null : hex
        )
      }
    }
  }

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hex = screenToHexCoord(e.clientX, e.clientY)
    if (hex) {
      focusOnCoord(hex.x, hex.y, true)
    }
  }

  const zoomBy = (factor: number) => {
    const cur = cameraRef.current
    const w = canvasSizeRef.current.width
    const h = canvasSizeRef.current.height
    if (w < 40 || h < 40) return
    const nextZoom = Math.max(0.28, Math.min(2.6, cur.zoom * factor))
    const fitAll = computeFitAllCamera(w, h)

    // When zooming out to or past full-map zoom, smoothly recenter focal point on map bounds
    if (factor < 1 && nextZoom <= fitAll.zoom * 1.02) {
      const midWx = (prepared.minWx + prepared.maxWx) / 2
      const midWy = (prepared.minWy + prepared.maxWy) / 2
      setCamera({
        zoom: nextZoom,
        offsetX: w / 2 - midWx * nextZoom,
        offsetY: h / 2 - midWy * nextZoom,
      })
      return
    }

    // Zoom around pinned hex if selected, else viewport center
    const pinned = selectedHexRef.current
    if (pinned) {
      const { wx, wy } = hexToWorld(
        pinned.x,
        pinned.y,
        BASE_HEX_RADIUS,
        prepared.unwrapThreshold,
        prepared.snapshot.width
      )
      setCamera({
        zoom: nextZoom,
        offsetX: w / 2 - wx * nextZoom,
        offsetY: h / 2 - wy * nextZoom,
      })
      return
    }

    const ratio = nextZoom / cur.zoom
    const cx = w / 2
    const cy = h / 2
    setCamera({
      zoom: nextZoom,
      offsetX: cx - (cx - cur.offsetX) * ratio,
      offsetY: cy - (cy - cur.offsetY) * ratio,
    })
  }

  const toggleLayer = (key: keyof MapLayerOptions) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  // Inspector target: pinned hex takes priority, else hovered hex
  const inspectedCoord = selectedHex || hoveredHex
  const inspectedKey = inspectedCoord ? tileKey(inspectedCoord.x, inspectedCoord.y) : null
  const inspectedTile = inspectedKey ? prepared.tileByKey.get(inspectedKey) || null : null
  const inspectedCities = inspectedKey ? prepared.citiesByKey.get(inspectedKey) || [] : []
  const inspectedUnits = inspectedKey ? prepared.unitsByKey.get(inspectedKey) || [] : []
  const inspectedActions = useMemo(() => {
    if (!inspectedCoord) return []
    return prepared.actions.filter(
      (a) =>
        (a.fromX === inspectedCoord.x && a.fromY === inspectedCoord.y) ||
        (a.toX === inspectedCoord.x && a.toY === inspectedCoord.y)
    )
  }, [inspectedCoord, prepared.actions])

  // Points of interest for quick jump list when nothing is selected
  const poiSummary = useMemo(() => {
    const meId = prepared.snapshot.player
    const ownCities = (prepared.snapshot.cities || []).filter((c) => c.owner === meId)
    const foreignCities = (prepared.snapshot.cities || []).filter((c) => c.owner !== meId)
    const ownUnits = (prepared.snapshot.units || []).filter((u) => u.owner === meId)
    const hostileUnits = (prepared.snapshot.units || []).filter((u) => {
      if (u.owner === meId) return false
      const p = prepared.playerById.get(u.owner)
      return u.owner === 63 || p?.kind === 'barbarian' || p?.relation === 'war'
    })
    const specialTiles = prepared.snapshot.tiles.filter(
      (t) =>
        t.im === 'IMPROVEMENT_GOODY_HUT' ||
        t.im === 'IMPROVEMENT_BARBARIAN_CAMP' ||
        (t.f && t.f.startsWith('nw:'))
    )
    return { ownCities, foreignCities, ownUnits, hostileUnits, specialTiles }
  }, [prepared])

  const layerChips: Array<{ key: keyof MapLayerOptions; label: string }> = [
    { key: 'grid', label: '网格' },
    { key: 'yields', label: '产出' },
    { key: 'resources', label: '资源' },
    { key: 'actions', label: '指令' },
    { key: 'labels', label: '地名' },
    { key: 'coords', label: '坐标' },
  ]

  const mapContent = (
    <section
      className={
        fullscreen
          ? 'fixed inset-4 z-50 flex flex-col overflow-hidden rounded-[18px] border border-line-strong bg-panel shadow-[0_24px_64px_rgba(0,0,0,0.85)]'
          : 'overflow-hidden rounded-[16px] border border-line bg-panel'
      }
    >
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <MapIcon className="h-4 w-4 text-lime" strokeWidth={1.8} />
            <h3 className="font-display text-[15px] font-semibold text-text">
              战略视角 · 2D 地图
            </h3>
            <span className="rounded-md bg-raised px-2 py-0.5 font-mono text-[11px] text-lime num">
              T{turn.turn_number}
            </span>
          </div>

          {prepared.isSynthetic ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber/35 bg-[rgba(255,181,71,0.08)] px-2.5 py-0.5 text-[11px] text-amber">
              历史坐标投影（无地形底图）
            </span>
          ) : (
            <span className="font-mono text-[11px] text-muted num">
              已探明 {prepared.snapshot.tiles.length} 格 · 视野 {prepared.visibleCount} 格 ·{' '}
              {prepared.snapshot.width}×{prepared.snapshot.height}
            </span>
          )}

          {prepared.isSynthetic && isOngoing && onSyncTurn && (
            <button
              type="button"
              disabled={syncingTurn}
              onClick={() => void onSyncTurn()}
              className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-lime/40 bg-[rgba(198,255,61,0.08)] px-2.5 text-[11px] font-medium text-lime hover:bg-[rgba(198,255,61,0.16)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${syncingTurn ? 'animate-spin' : ''}`} />
              同步完整地图
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!collapsed && (
            <>
              {/* Layer Toggles */}
              <div className="flex flex-wrap items-center gap-1 rounded-[10px] border border-line bg-ink/80 p-0.5">
                {layerChips.map((chip) => {
                  const active = layers[chip.key]
                  return (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={() => toggleLayer(chip.key)}
                      className={`rounded-[7px] px-2 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? 'bg-raised text-lime'
                          : 'text-faint hover:text-muted'
                      }`}
                    >
                      {chip.label}
                    </button>
                  )
                })}
              </div>

              {/* Camera buttons */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => fitToBounds('empire')}
                  title="居中到我方帝国"
                  className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line bg-raised px-2 text-[11px] text-muted hover:border-line-strong hover:text-text"
                >
                  <LocateFixed className="h-3.5 w-3.5 text-lime" />
                  <span className="hidden sm:inline">帝国</span>
                </button>
                <button
                  type="button"
                  onClick={() => fitToBounds('all')}
                  title="自适应全图已探明区域"
                  className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line bg-raised px-2 text-[11px] text-muted hover:border-line-strong hover:text-text"
                >
                  <Compass className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">全图</span>
                </button>
                <button
                  type="button"
                  onClick={() => zoomBy(1.25)}
                  title="放大"
                  className="flex h-7 w-7 items-center justify-center rounded-[8px] border border-line bg-raised text-muted hover:border-line-strong hover:text-text"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => zoomBy(0.8)}
                  title="缩小"
                  className="flex h-7 w-7 items-center justify-center rounded-[8px] border border-line bg-raised text-muted hover:border-line-strong hover:text-text"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
              </div>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              if (collapsed) setCollapsed(false)
              pendingFitRef.current = { mode: 'focus-or-all', expectResize: true }
              setFullscreen((f) => !f)
            }}
            title={fullscreen ? '退出全屏 / 缩小 (Esc)' : '全屏查看'}
            className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line bg-raised px-2 text-[11px] text-muted hover:border-line-strong hover:text-text"
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Expand className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">{fullscreen ? '缩小' : '全屏'}</span>
          </button>

          {!fullscreen && (
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-line bg-raised px-2 text-[11px] text-muted hover:border-line-strong hover:text-text"
            >
              {collapsed ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  展开
                </>
              ) : (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  收起
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Main Split: Canvas + Tile Inspector */}
      {!collapsed && (
        <div
          className={`grid grid-cols-1 lg:grid-cols-12 ${
            fullscreen ? 'min-h-0 flex-1' : 'h-[360px]'
          }`}
        >
          {/* Left: Interactive 2D Hex Canvas */}
          <div
            ref={containerRef}
            className="relative min-h-[280px] select-none overflow-hidden bg-[#090D12] lg:col-span-9"
          >
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onPointerLeave={() => {
                if (!dragRef.current.active) setHoveredHex(null)
              }}
              onDoubleClick={handleDoubleClick}
              className="block h-full w-full cursor-grab active:cursor-grabbing"
            />

            {/* Bottom-Left Compact Legend + Live Hover Pill */}
            <div className="pointer-events-none absolute left-3 bottom-3 flex flex-col gap-1.5">
              {hoveredHex && (
                <div className="inline-flex w-fit items-center gap-2 rounded-[9px] border border-line-strong bg-ink/90 px-2.5 py-1 font-mono text-[11px] text-text backdrop-blur-sm">
                  <Crosshair className="h-3 w-3 text-lime" />
                  <span>
                    ({hoveredHex.x}, {hoveredHex.y})
                  </span>
                  {prepared.tileByKey.get(tileKey(hoveredHex.x, hoveredHex.y)) && (
                    <span className="text-muted">
                      {describeTerrain(
                        prepared.tileByKey.get(tileKey(hoveredHex.x, hoveredHex.y))!
                      )}
                    </span>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[9px] border border-line/80 bg-ink/80 px-2.5 py-1 text-[10px] text-muted backdrop-blur-sm">
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-lime" />
                  我方
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[#F85149]" />
                  敌对/蛮族
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[#38BDF8]" />
                  河流/移动指令
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full border border-[#F87171] bg-[#451A1A]" />
                  战略
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full border border-[#C084FC] bg-[#36194A]" />
                  奢侈
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full border border-[#FACC15] bg-[#3B3214]" />
                  加成
                </span>
                <span className="text-faint">拖拽平移 · 滚轮缩放 · 点击固定地块</span>
              </div>
            </div>

            {/* Bottom-Right Zoom Indicator */}
            <div className="pointer-events-none absolute right-3 bottom-3 rounded-[8px] border border-line bg-ink/80 px-2 py-0.5 font-mono text-[10px] text-faint num">
              {Math.round(camera.zoom * 100)}%
            </div>
          </div>

          {/* Right: Tile Inspector & Quick Jump */}
          <aside className="flex flex-col overflow-y-auto border-t border-line bg-ink/60 p-3.5 lg:col-span-3 lg:border-t-0 lg:border-l">
            {inspectedTile ? (
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[13px] font-semibold text-lime num">
                        ({inspectedTile.x}, {inspectedTile.y})
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] ${
                          inspectedTile.v >= 2
                            ? 'bg-[rgba(198,255,61,0.12)] text-lime'
                            : 'bg-raised text-muted'
                        }`}
                      >
                        <Eye className="h-2.5 w-2.5" />
                        {inspectedTile.v >= 2 ? '视野内' : '战争迷雾'}
                      </span>
                      {inspectedTile.fw && (
                        <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">
                          淡水
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[12px] font-medium text-text">
                      {describeTerrain(inspectedTile)}
                      {inspectedTile.rv && inspectedTile.rv > 0 ? ' · 临河' : ''}
                    </div>
                  </div>
                  {selectedHex && (
                    <button
                      type="button"
                      onClick={() => setSelectedHex(null)}
                      title="取消固定"
                      className="rounded-md p-1 text-faint hover:bg-raised hover:text-text"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {/* Owner */}
                {inspectedTile.ow !== undefined && inspectedTile.ow >= 0 && (
                  <div className="flex items-center gap-2 rounded-[9px] border border-line bg-panel px-2.5 py-1.5 text-[11px]">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: getPlayerColor(
                          prepared.playerById.get(inspectedTile.ow),
                          inspectedTile.ow,
                          prepared.snapshot.player
                        ),
                      }}
                    />
                    <span className="font-medium text-text">
                      {prepared.playerById.get(inspectedTile.ow)?.name || `势力 #${inspectedTile.ow}`}
                    </span>
                    <span className="ml-auto text-[10px] text-faint">
                      {relationLabel(
                        prepared.playerById.get(inspectedTile.ow)?.relation,
                        prepared.playerById.get(inspectedTile.ow)?.kind
                      )}
                    </span>
                  </div>
                )}

                {/* Yields */}
                {inspectedTile.ylds && inspectedTile.ylds.some((v) => v > 0) && (
                  <div className="flex flex-wrap gap-1">
                    {inspectedTile.ylds.map((val, idx) =>
                      val > 0 ? (
                        <span
                          key={YIELD_META[idx].label}
                          className={`rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold num ${YIELD_META[idx].color}`}
                        >
                          {YIELD_META[idx].label}+{val}
                        </span>
                      ) : null
                    )}
                  </div>
                )}

                {/* Resource / Improvement / District / Wonder */}
                {(inspectedTile.rs || inspectedTile.im || inspectedTile.di || inspectedTile.wo) && (
                  <div className="space-y-1.5 rounded-[10px] border border-line bg-panel/80 p-2.5 text-[11px]">
                    {inspectedTile.rs && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-faint">资源</span>
                        <span className="font-medium text-text">
                          {inspectedTile.rs_name || inspectedTile.rs}{' '}
                          <span className="text-[10px] text-muted">
                            (
                            {inspectedTile.rc === 'S'
                              ? '战略'
                              : inspectedTile.rc === 'L'
                              ? '奢侈'
                              : '加成'}
                            )
                          </span>
                        </span>
                      </div>
                    )}
                    {inspectedTile.im && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-faint">设施/点位</span>
                        <span className={inspectedTile.ip ? 'font-medium text-amber' : 'text-text'}>
                          {inspectedTile.im_name || inspectedTile.im}
                          {inspectedTile.ip ? '（已掠夺）' : ''}
                        </span>
                      </div>
                    )}
                    {inspectedTile.di && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-faint">区域</span>
                        <span className="font-medium text-sky-300">
                          {inspectedTile.di_name || inspectedTile.di}
                        </span>
                      </div>
                    )}
                    {inspectedTile.wo && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-faint">奇观</span>
                        <span className="font-medium text-yellow-300">
                          {inspectedTile.wo_name || inspectedTile.wo}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Cities on tile */}
                {inspectedCities.map((c) => {
                  const p = prepared.playerById.get(c.owner)
                  return (
                    <div
                      key={`${c.owner}-${c.id}`}
                      className="rounded-[10px] border border-line-strong bg-raised/90 p-2.5 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-semibold text-text">
                          {c.is_capital ? '★ ' : ''}
                          {c.name}
                        </span>
                        <span className="font-mono text-[10px] text-lime num">人口 {c.population}</span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10.5px] text-muted">
                        <span>{p?.name || `势力 #${c.owner}`}</span>
                        <span className="font-mono num">
                          城防 {c.defense} · HP {c.hp_pct}%
                        </span>
                      </div>
                    </div>
                  )
                })}

                {/* Units on tile */}
                {inspectedUnits.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      地块单位 ({inspectedUnits.length})
                    </div>
                    {inspectedUnits.map((u) => {
                      const p = prepared.playerById.get(u.owner)
                      const isOwn = u.owner === prepared.snapshot.player
                      const isHostile = u.owner === 63 || p?.kind === 'barbarian' || p?.relation === 'war'
                      return (
                        <div
                          key={`${u.owner}-${u.id}`}
                          className={`rounded-[9px] border p-2 text-[11px] ${
                            isHostile
                              ? 'border-red-500/40 bg-red-500/10'
                              : isOwn
                              ? 'border-lime/35 bg-[rgba(198,255,61,0.06)]'
                              : 'border-line bg-panel'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-text">
                              {u.type_name || u.name}
                            </span>
                            <span className="font-mono text-[10px] text-muted num">
                              HP {u.hp}
                              {isOwn ? ` · MP ${u.moves}` : ''}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-faint">
                            {p?.name || `势力 #${u.owner}`} · ID #{u.id}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Related Actions */}
                {inspectedActions.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      关联本回合指令 ({inspectedActions.length})
                    </div>
                    {inspectedActions.map((a) => (
                      <div
                        key={a.id}
                        className="rounded-[9px] border border-sky-500/30 bg-sky-500/10 p-2 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-1 font-medium text-sky-200">
                          <span className="truncate">{a.unitName}</span>
                          <span className="shrink-0 font-mono text-[10px]">{a.label}</span>
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-muted">
                          ({a.fromX},{a.fromY}) → ({a.toX},{a.toY})
                        </div>
                        {a.reason && (
                          <p className="mt-1 text-[10.5px] leading-snug text-muted line-clamp-2">
                            {a.reason}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              /* Quick Jump Tactical Directory */
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-text">快速定位 · 情报索引</span>
                  <span className="text-[10px] text-faint">点击跳转</span>
                </div>

                {/* Own Cities */}
                {poiSummary.ownCities.length > 0 && (
                  <div>
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      我方城市 ({poiSummary.ownCities.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {poiSummary.ownCities.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => focusOnCoord(c.x, c.y, true)}
                          className="inline-flex items-center gap-1 rounded-[8px] border border-lime/35 bg-[rgba(198,255,61,0.07)] px-2 py-1 text-[11px] font-medium text-text hover:border-lime hover:text-lime"
                        >
                          <span>{c.is_capital ? '★' : '●'}</span>
                          <span>{c.name}</span>
                          <span className="font-mono text-[10px] text-muted">
                            ({c.x},{c.y})
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Own Units */}
                {poiSummary.ownUnits.length > 0 && (
                  <div>
                    <div className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      <Swords className="h-3 w-3 text-lime" />
                      我方单位 ({poiSummary.ownUnits.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {poiSummary.ownUnits.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => focusOnCoord(u.x, u.y, true)}
                          className="inline-flex items-center gap-1 rounded-[8px] border border-line bg-panel px-2 py-1 text-[11px] text-text hover:border-lime/70"
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              u.moves > 0 ? 'bg-lime' : 'bg-faint'
                            }`}
                          />
                          <span>{u.type_name || u.name}</span>
                          <span className="font-mono text-[10px] text-faint">
                            ({u.x},{u.y})
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Hostiles */}
                {poiSummary.hostileUnits.length > 0 && (
                  <div>
                    <div className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.06em] text-amber">
                      <ShieldAlert className="h-3 w-3" />
                      视野内敌军 ({poiSummary.hostileUnits.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {poiSummary.hostileUnits.map((u) => (
                        <button
                          key={`${u.owner}-${u.id}`}
                          type="button"
                          onClick={() => focusOnCoord(u.x, u.y, true)}
                          className="inline-flex items-center gap-1 rounded-[8px] border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-200 hover:border-red-400"
                        >
                          <span>{u.type_name || u.name}</span>
                          <span className="font-mono text-[10px] text-red-300/80">
                            ({u.x},{u.y})
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Revealed Foreign Cities & City-States */}
                {poiSummary.foreignCities.length > 0 && (
                  <div>
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      已探明他国 / 城邦 ({poiSummary.foreignCities.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {poiSummary.foreignCities.map((c) => {
                        const col = getPlayerColor(
                          prepared.playerById.get(c.owner),
                          c.owner,
                          prepared.snapshot.player
                        )
                        return (
                          <button
                            key={`${c.owner}-${c.id}`}
                            type="button"
                            onClick={() => focusOnCoord(c.x, c.y, true)}
                            className="inline-flex items-center gap-1.5 rounded-[8px] border border-line bg-panel px-2 py-1 text-[11px] text-text hover:border-line-strong"
                          >
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: col }}
                            />
                            <span>{c.name}</span>
                            <span className="font-mono text-[10px] text-faint">
                              ({c.x},{c.y})
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Special Tiles: Goody Huts, Barb Camps, Natural Wonders */}
                {poiSummary.specialTiles.length > 0 && (
                  <div>
                    <div className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                      <Sparkles className="h-3 w-3 text-amber" />
                      重要点位 ({poiSummary.specialTiles.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {poiSummary.specialTiles.slice(0, 12).map((t) => {
                        const label =
                          t.f && t.f.startsWith('nw:')
                            ? t.nw_name || '自然奇观'
                            : t.im === 'IMPROVEMENT_GOODY_HUT'
                            ? '部落村庄'
                            : '蛮族哨站'
                        const isCamp = t.im === 'IMPROVEMENT_BARBARIAN_CAMP'
                        return (
                          <button
                            key={tileKey(t.x, t.y)}
                            type="button"
                            onClick={() => focusOnCoord(t.x, t.y, true)}
                            className={`inline-flex items-center gap-1 rounded-[8px] border px-2 py-1 text-[11px] ${
                              isCamp
                                ? 'border-red-500/40 bg-red-500/10 text-red-200 hover:border-red-400'
                                : 'border-amber/35 bg-[rgba(255,181,71,0.08)] text-amber hover:border-amber'
                            }`}
                          >
                            <span>{label}</span>
                            <span className="font-mono text-[10px] opacity-80">
                              ({t.x},{t.y})
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <p className="pt-1 text-[10.5px] leading-relaxed text-faint">
                  悬停任意六边形查看地形产出，点击可固定地块详情；点击下方单位或城市卡片也可直接定位。
                </p>
              </div>
            )}
          </aside>
        </div>
      )}
    </section>
  )

  return (
    <>
      {fullscreen && (
        <div
          className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm"
          onClick={() => {
            pendingFitRef.current = { mode: 'focus-or-all', expectResize: true }
            setFullscreen(false)
          }}
        />
      )}
      {mapContent}
    </>
  )
}
