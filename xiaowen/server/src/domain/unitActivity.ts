/** Civ VI activity hashes (UnitManager.GetActivityType), normalized to unsigned integers. */
const ACTIVITY_STATES: Record<number, string> = {
  1797587246: 'awake',       // ACTIVITY_AWAKE
  1225574625: 'operation_in_progress', // ACTIVITY_OPERATION
  3298213579: 'fortified',   // ACTIVITY_FORTIFY
  38434027: 'sleeping',      // ACTIVITY_SLEEP
  2996729634: 'healing',     // ACTIVITY_HEAL
  3501119073: 'alert',       // ACTIVITY_SENTRY
  444919942: 'alert',        // ACTIVITY_ALERT
  75236491: 'holding',       // ACTIVITY_HOLD
}

export function unitActivityState(activity?: number, autoExplore?: boolean): string {
  if (autoExplore) return 'auto_exploring'
  if (activity === -1) return 'awake'
  return typeof activity === 'number' ? ACTIVITY_STATES[activity >>> 0] ?? 'unknown' : 'unknown'
}

export function unitAwaitingOrder(activity?: number, autoExplore?: boolean): boolean {
  return !autoExplore && (typeof activity !== 'number' || unitActivityState(activity) === 'awake')
}

export function unitHasOngoingOrder(activity?: number, autoExplore?: boolean): boolean {
  const state = unitActivityState(activity, autoExplore)
  return state === 'operation_in_progress' || state === 'auto_exploring'
}

export function unitActivityLabel(activity?: number, autoExplore?: boolean): string | undefined {
  const state = unitActivityState(activity, autoExplore)
  const labels: Record<string, string> = {
    operation_in_progress: '持续指令执行中（如自动寻路）',
    fortified: '驻防中',
    sleeping: '休眠中',
    healing: '休整中',
    alert: '警戒中',
    holding: '原地待命',
    auto_exploring: '自动探索中',
  }
  return labels[state] ?? (state === 'unknown' && typeof activity === 'number' ? '活动中（类型未识别）' : undefined)
}
