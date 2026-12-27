export interface Point {
  x: number
  y: number
}

export function niceFloatTicks(min: number, max: number, count = 4): number[] {
  const safeMin = Number.isFinite(min) ? Math.min(0, min) : 0
  const safeMax = Number.isFinite(max) && max > safeMin ? max : safeMin + 1
  const range = safeMax - safeMin
  const roughStep = range / Math.max(1, count - 1)
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const residual = roughStep / magnitude
  let step: number
  if (residual <= 1) step = 1 * magnitude
  else if (residual <= 2) step = 2 * magnitude
  else if (residual <= 2.5) step = 2.5 * magnitude
  else if (residual <= 5) step = 5 * magnitude
  else step = 10 * magnitude

  const decimals = Math.max(0, Math.min(4, -Math.floor(Math.log10(step)) + 1))
  const ticks: number[] = []
  const top = Math.ceil(safeMax / step) * step
  for (let v = safeMin; v <= top + step * 0.001; v += step) {
    ticks.push(Number(v.toFixed(decimals)))
    if (ticks.length >= 6) break
  }
  return ticks
}

/**
 * Fritsch-Carlson monotone cubic spline SVG path builder.
 */
export function buildMonotonePath(points: Point[]): string {
  if (points.length === 0) return ''
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  if (points.length === 2) {
    return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)} L ${points[1].x.toFixed(2)} ${points[1].y.toFixed(2)}`
  }

  const n = points.length
  const dx: number[] = []
  const dy: number[] = []
  const slopes: number[] = []

  for (let i = 0; i < n - 1; i++) {
    const dxi = Math.max(1e-6, points[i + 1].x - points[i].x)
    const dyi = points[i + 1].y - points[i].y
    dx.push(dxi)
    dy.push(dyi)
    slopes.push(dyi / dxi)
  }

  const tangents: number[] = new Array(n).fill(0)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0
    } else {
      const common = dx[i - 1] + dx[i]
      tangents[i] =
        (3 * common) / ((common + dx[i]) / slopes[i - 1] + (common + dx[i - 1]) / slopes[i])
    }
  }

  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3
    const p1x = points[i].x + h
    const p1y = points[i].y + tangents[i] * h
    const p2x = points[i + 1].x - h
    const p2y = points[i + 1].y - tangents[i + 1] * h
    d += ` C ${p1x.toFixed(2)} ${p1y.toFixed(2)}, ${p2x.toFixed(2)} ${p2y.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`
  }
  return d
}

export function buildAreaPath(points: Point[], baselineY: number): string {
  if (points.length === 0) return ''
  const line = buildMonotonePath(points)
  const last = points[points.length - 1]
  const first = points[0]
  return `${line} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
}
