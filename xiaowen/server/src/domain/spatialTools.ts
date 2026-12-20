import type { LiveInspectResult, LiveMapSnapshot } from '../bridge/mcpClient.js'
import {
  mergeTurnContextUsage,
  usageToTurnContext,
  type LlmChatMessage,
  type LlmToolCall,
  type LlmToolDefinition,
  type streamLocalChatCompletion,
  type TurnContextUsage,
} from '../agent/llmClient.js'
import { hexDistance } from '../learning/policy.js'
import { compassDirection, normalizeX } from './explorationContext.js'
import {
  checkUnitPath,
  findMapTiles,
  previewCitySite,
  queryMapRegion,
  spatialTileKey,
  type MapTileFilterKind,
} from './spatialBase.js'

export interface SpatialToolUnit {
  id: number
  x: number
  y: number
  mp: number
  max_mp?: number
  type: string
  raw_type?: string
  category?: string
}

export interface SpatialToolContext {
  rawMap: LiveMapSnapshot
  inspect?: LiveInspectResult | null
  units: SpatialToolUnit[]
}

export interface SpatialToolExecutionRecord {
  name: string
  args: Record<string, unknown>
  result: Record<string, unknown>
  summary: string
}

/**
 * General-purpose read-only spatial query tools available to both turn planning
 * and interactive Q&A, for ANY unit and ANY map coordinate.
 */
export const SPATIAL_TOOL_DEFINITIONS: LlmToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'check_unit_path',
      description:
        '检查任意己方单位能否通行并到达目标坐标 (x, y)，按文明VI真实地形（丘陵/树林/雨林/道路/河流/山脉/水域/边境）计算是否可达、实际绕障步数、预计到达回合数(path_turns, 1=本回合到达)、第一脚坐标，以及目标格与整条路径距最近可见敌军的距离(target_min_hostile_dist / path_min_hostile_dist)。',
      parameters: {
        type: 'object',
        properties: {
          unit_id: { type: 'integer', description: '己方单位 ID' },
          x: { type: 'integer', description: '目标地块 X 坐标' },
          y: { type: 'integer', description: '目标地块 Y 坐标' },
        },
        required: ['unit_id', 'x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_tile_area',
      description:
        '查询地图上任意坐标 (x, y) 周围半径 radius (1-4) 格内的已揭露地块详情（地形、地貌、六维产出 [粮,产,金,科,文,信]、资源、改良、区域、奇观、淡水、河流、归属、可通行性与相邻黑雾数 fog）以及未探索黑雾格数 unrevealed_count。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: '中心 X 坐标' },
          y: { type: 'integer', description: '中心 Y 坐标' },
          radius: { type: 'integer', description: '查询半径（1 到 4，默认 2）', minimum: 1, maximum: 4 },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_map_tiles',
      description:
        '按客观条件检索全图已揭露地块（无主观评分，按几何距离排序）：支持 kind="fog_boundary"(陆地迷雾边界) | "resource"(资源格) | "high_yield"(高产出/科文信加成格) | "choppable"(可砍树/清雨林/沼泽或可收获加成资源格) | "poi"(部落村庄/蛮族哨站) | "wonder"(自然/世界奇观)，可指定中心坐标与最大距离、是否仅己方或未占领。',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['fog_boundary', 'resource', 'high_yield', 'choppable', 'poi', 'wonder'],
          },
          near_x: { type: 'integer', description: '可选：按距此 X 的六角格距离排序/过滤' },
          near_y: { type: 'integer', description: '可选：按距此 Y 的六角格距离排序/过滤' },
          max_dist: { type: 'integer', description: '可选：最大六角格距离（需配合 near_x/near_y）', minimum: 1, maximum: 30 },
          owned_only: { type: 'boolean', description: '可选：仅查己方领土地块' },
          unowned_only: { type: 'boolean', description: '可选：仅查无主地块' },
          limit: { type: 'integer', description: '可选：最多返回格数（默认 20，上限 40）', minimum: 1, maximum: 40 },
        },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_tile_distance',
      description:
        '精确计算地图上两格 (from_x, from_y) 到 (to_x, to_y) 的六角格距离与大致方位（E/NE/NW/W/SW/SE），避免手工估算六角格坐标出错。',
      parameters: {
        type: 'object',
        properties: {
          from_x: { type: 'integer' },
          from_y: { type: 'integer' },
          to_x: { type: 'integer' },
          to_y: { type: 'integer' },
        },
        required: ['from_x', 'from_y', 'to_x', 'to_y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'preview_city_site',
      description:
        '评估任意坐标 (x, y) 作为潜在城市中心的客观条件：淡水、沿海、1 环六维产出总和、2 环额外科/文/信产出、周边资源及距现有已知城市的最小六角格距离（是否满足 >=4 格城距）。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: '候选城心 X 坐标' },
          y: { type: 'integer', description: '候选城心 Y 坐标' },
        },
        required: ['x', 'y'],
      },
    },
  },
]

const VALID_FILTER_KINDS = new Set<MapTileFilterKind>([
  'fog_boundary',
  'resource',
  'high_yield',
  'choppable',
  'poi',
  'wonder',
])

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function intArg(args: Record<string, unknown>, key: string): number | null {
  if (args[key] === undefined || args[key] === null || args[key] === '') return null
  const val = Number(args[key])
  return Number.isInteger(val) ? val : null
}

export function executeSpatialToolCall(
  call: LlmToolCall,
  ctx: SpatialToolContext,
): SpatialToolExecutionRecord {
  const name = call.function.name
  const args = parseArgs(call.function.arguments)
  const { rawMap, inspect, units } = ctx
  const wrapWidth = rawMap.wrap_x ? rawMap.width : undefined

  const normCoord = (x: number, y: number): { x: number; y: number } | null => {
    if (y < 0 || y >= rawMap.height) return null
    const nx = rawMap.width > 0 ? normalizeX(x, rawMap.width, Boolean(rawMap.wrap_x)) : x
    if (!rawMap.wrap_x && (nx < 0 || nx >= rawMap.width)) return null
    return { x: nx, y }
  }

  if (name === 'check_unit_path') {
    const unitId = intArg(args, 'unit_id')
    const rx = intArg(args, 'x')
    const ry = intArg(args, 'y')
    if (unitId === null || rx === null || ry === null) {
      const result = { error: '参数无效：需要整数 unit_id、x、y' }
      return { name, args, result, summary: `${name}(参数无效)` }
    }
    const unit = units.find((u) => u.id === unitId)
    if (!unit) {
      const result = { error: `未找到己方单位 ${unitId}` }
      return { name, args, result, summary: `${name}(#${unitId} 未找到)` }
    }
    const target = normCoord(rx, ry)
    if (!target) {
      const result = { reachable: false, reason: `目标坐标 (${rx},${ry}) 超出地图边界` }
      return { name, args, result, summary: `${name}(#${unitId} -> (${rx},${ry}): 越界)` }
    }
    const hostiles = inspect?.visible_hostiles || []
    const estimate = checkUnitPath(rawMap, unit, target.x, target.y, 12, hostiles)
    const hexDist = hexDistance(unit, target, wrapWidth)
    const region = queryMapRegion(rawMap, target.x, target.y, 1)
    const targetTile = region[spatialTileKey(target.x, target.y)] ?? null
    const result: Record<string, unknown> = {
      unit_id: unitId,
      from: spatialTileKey(unit.x, unit.y),
      to: spatialTileKey(target.x, target.y),
      hex_distance: hexDist,
      ...estimate,
      ...(targetTile ? { target_tile: targetTile } : { target_revealed: false }),
    }
    const threatTag =
      estimate.path_min_hostile_dist !== undefined
        ? `, 沿途最近敌距=${estimate.path_min_hostile_dist}`
        : ''
    const summary = estimate.reachable
      ? `${name}(#${unitId} -> (${target.x},${target.y}): 可达 ${estimate.path_steps}步/${estimate.path_turns}回合, 首步 ${estimate.first_step ?? '-'}${threatTag})`
      : `${name}(#${unitId} -> (${target.x},${target.y}): 不可达: ${estimate.reason ?? '受阻'})`
    return { name, args, result, summary }
  }

  if (name === 'inspect_tile_area') {
    const rx = intArg(args, 'x')
    const ry = intArg(args, 'y')
    const radiusRaw = intArg(args, 'radius')
    const radius = radiusRaw !== null ? Math.max(1, Math.min(4, radiusRaw)) : 2
    if (rx === null || ry === null) {
      const result = { error: '参数无效：需要整数 x、y' }
      return { name, args, result, summary: `${name}(参数无效)` }
    }
    const center = normCoord(rx, ry)
    if (!center) {
      const result = { error: `坐标 (${rx},${ry}) 超出地图边界` }
      return { name, args, result, summary: `${name}((${rx},${ry}) 越界)` }
    }
    const tiles = queryMapRegion(rawMap, center.x, center.y, radius)
    const seenArea = new Set<string>([spatialTileKey(center.x, center.y)])
    let frontier: Array<{ x: number; y: number }> = [center]
    for (let d = 1; d <= radius; d++) {
      const next: Array<{ x: number; y: number }> = []
      for (const cur of frontier) {
        const isOdd = (cur.y & 1) !== 0
        const offsets = isOdd
          ? [[1, 0], [1, 1], [0, 1], [-1, 0], [0, -1], [1, -1]]
          : [[1, 0], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1]]
        for (const [dx, dy] of offsets) {
          const nb = normCoord(cur.x + dx, cur.y + dy)
          if (!nb) continue
          const nk = spatialTileKey(nb.x, nb.y)
          if (seenArea.has(nk)) continue
          seenArea.add(nk)
          if (d < radius) next.push(nb)
        }
      }
      frontier = next
    }
    const revealedCount = Object.keys(tiles).length
    const result = {
      center: spatialTileKey(center.x, center.y),
      radius,
      revealed_count: revealedCount,
      unrevealed_count: Math.max(0, seenArea.size - revealedCount),
      tiles,
    }
    return {
      name,
      args,
      result,
      summary: `${name}((${center.x},${center.y}) r=${radius}: 已开${revealedCount}/黑雾${result.unrevealed_count})`,
    }
  }

  if (name === 'find_map_tiles') {
    const kind = String(args.kind || '') as MapTileFilterKind
    if (!VALID_FILTER_KINDS.has(kind)) {
      const result = { error: '参数无效：kind 必须为 fog_boundary/resource/high_yield/choppable/poi/wonder' }
      return { name, args, result, summary: `${name}(参数无效)` }
    }
    const nx = intArg(args, 'near_x')
    const ny = intArg(args, 'near_y')
    const maxDist = intArg(args, 'max_dist')
    const limit = intArg(args, 'limit')
    const anchor = nx !== null && ny !== null ? normCoord(nx, ny) : null
    const found = findMapTiles(rawMap, {
      kind,
      ...(anchor ? { near_x: anchor.x, near_y: anchor.y } : {}),
      ...(maxDist !== null ? { max_dist: maxDist } : {}),
      owned_only: args.owned_only === true,
      unowned_only: args.unowned_only === true,
      ...(limit !== null ? { limit } : {}),
    })
    return {
      name,
      args,
      result: found,
      summary: `${name}(${kind}${anchor ? ` near (${anchor.x},${anchor.y})` : ''}: 命中 ${found.order.length}/${found.total_matched} 格)`,
    }
  }

  if (name === 'check_tile_distance') {
    const fx = intArg(args, 'from_x')
    const fy = intArg(args, 'from_y')
    const tx = intArg(args, 'to_x')
    const ty = intArg(args, 'to_y')
    if (fx === null || fy === null || tx === null || ty === null) {
      const result = { error: '参数无效：需要整数 from_x、from_y、to_x、to_y' }
      return { name, args, result, summary: `${name}(参数无效)` }
    }
    const from = normCoord(fx, fy)
    const to = normCoord(tx, ty)
    if (!from || !to) {
      const result = { error: '坐标超出地图边界' }
      return { name, args, result, summary: `${name}(越界)` }
    }
    const distance = hexDistance(from, to, wrapWidth)
    const direction = distance === 0 ? 'HERE' : compassDirection(from, to, wrapWidth)
    const result = {
      from: spatialTileKey(from.x, from.y),
      to: spatialTileKey(to.x, to.y),
      hex_distance: distance,
      direction,
    }
    return {
      name,
      args,
      result,
      summary: `${name}((${from.x},${from.y})->(${to.x},${to.y}): ${distance}格 ${direction})`,
    }
  }

  if (name === 'preview_city_site') {
    const rx = intArg(args, 'x')
    const ry = intArg(args, 'y')
    if (rx === null || ry === null) {
      const result = { error: '参数无效：需要整数 x、y' }
      return { name, args, result, summary: `${name}(参数无效)` }
    }
    const target = normCoord(rx, ry)
    if (!target) {
      const result = { error: `坐标 (${rx},${ry}) 超出地图边界` }
      return { name, args, result, summary: `${name}((${rx},${ry}) 越界)` }
    }
    const preview = previewCitySite(rawMap, target.x, target.y)
    if (!preview) {
      const result = { revealed: false, error: `目标坐标 (${target.x},${target.y}) 尚未揭露` }
      return { name, args, result, summary: `${name}((${target.x},${target.y}): 未揭露)` }
    }
    const knownCities: Array<{ x: number; y: number }> = [
      ...(rawMap.cities || []).map((c) => ({ x: c.x, y: c.y })),
      ...Object.values(inspect?.cities || {})
        .filter((c) => typeof c.x === 'number' && typeof c.y === 'number')
        .map((c) => ({ x: c.x as number, y: c.y as number })),
    ]
    let minCityDist: number | null = null
    for (const c of knownCities) {
      const d = hexDistance(target, c, wrapWidth)
      if (minCityDist === null || d < minCityDist) minCityDist = d
    }
    const result: Record<string, unknown> = {
      ...preview,
      min_distance_to_existing_city: minCityDist,
      meets_city_spacing: minCityDist === null || minCityDist >= 4,
    }
    return {
      name,
      args,
      result,
      summary: `${name}((${target.x},${target.y}): r1=${JSON.stringify(preview.ring1_yields)}, 最小城距=${minCityDist ?? '-'})`,
    }
  }

  return {
    name,
    args,
    result: { error: `未知工具: ${name}` },
    summary: `${name}(未知工具)`,
  }
}

export const SPATIAL_TOOL_PROMPT_NOTE =
  '可用通用只读空间工具（按需调用，不确定任意单位通行/绕障回合数/沿途敌军威胁、六角格距离、全图特定类型地块、tile_base 外区域详情或候选城心收益时直接查询，不要靠猜；信息足够时无需调用。如需查询，请尽量在同一轮内一次性并行批量调用所需工具，最多 5 轮，拿到足够结果后直接输出最终 JSON）：check_unit_path、inspect_tile_area、find_map_tiles、check_tile_distance、preview_city_site。'

/**
 * Reusable bounded tool-calling loop shared by both turn planning and interactive Q&A.
 */
export async function runCompletionWithSpatialTools(params: {
  runCompletion: typeof streamLocalChatCompletion
  messages: LlmChatMessage[]
  completionArgs: Omit<Parameters<typeof streamLocalChatCompletion>[0], 'messages' | 'tools' | 'toolChoice'>
  spatialContext?: SpatialToolContext | null
  maxToolRounds?: number
  maxCallsPerRound?: number
  finalNudge?: string
}): Promise<{
  response: Awaited<ReturnType<typeof streamLocalChatCompletion>>
  records: SpatialToolExecutionRecord[]
  totalElapsedMs: number
  contextUsage?: TurnContextUsage
}> {
  const {
    runCompletion,
    messages,
    completionArgs,
    spatialContext,
    maxToolRounds = 5,
    maxCallsPerRound = 24,
    finalNudge = '空间工具查询已完成。请勿再调用工具，直接结合以上工具结果输出最终回复。',
  } = params
  const enableTools = Boolean(spatialContext?.rawMap?.tiles?.length)
  const records: SpatialToolExecutionRecord[] = []
  let totalElapsedMs = 0
  let contextUsage: TurnContextUsage | undefined

  const callOnce = (useTools: boolean, toolChoice: 'auto' | 'none') =>
    runCompletion({
      ...completionArgs,
      messages,
      ...(useTools ? { tools: SPATIAL_TOOL_DEFINITIONS, toolChoice } : {}),
    })

  let toolsActive = enableTools
  let response: Awaited<ReturnType<typeof streamLocalChatCompletion>>
  try {
    response = await callOnce(toolsActive, 'auto')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (toolsActive && /HTTP 400|tool|function/i.test(msg)) {
      toolsActive = false
      response = await callOnce(false, 'none')
    } else {
      throw err
    }
  }
  totalElapsedMs += response.elapsed_ms
  contextUsage = mergeTurnContextUsage(contextUsage, usageToTurnContext(response.usage))

  let round = 0
  while (
    toolsActive &&
    spatialContext &&
    round < maxToolRounds &&
    Array.isArray(response.tool_calls) &&
    response.tool_calls.length > 0 &&
    !response.truncated &&
    !response.incomplete_stream &&
    !response.runaway_output
  ) {
    round++
    const callsToRun = response.tool_calls.slice(0, maxCallsPerRound)
    messages.push({
      role: 'assistant',
      content: response.content || '',
      tool_calls: callsToRun,
    })
    for (const tc of callsToRun) {
      const rec = executeSpatialToolCall(tc, spatialContext)
      records.push(rec)
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: JSON.stringify(rec.result),
      })
    }
    const forceFinal = round >= maxToolRounds
    if (forceFinal) {
      messages.push({ role: 'user', content: finalNudge })
    }
    // On the final round, omit `tools` completely so local OpenAI-compatible servers
    // cannot emit another tool_call with empty content.
    response = await callOnce(!forceFinal, forceFinal ? 'none' : 'auto')
    totalElapsedMs += response.elapsed_ms
    contextUsage = mergeTurnContextUsage(contextUsage, usageToTurnContext(response.usage))
  }

  return { response, records, totalElapsedMs, contextUsage }
}
