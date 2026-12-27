import { useEffect, useRef, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

export function useCountUp(target: number, enabled = true, durationMs = 600): number {
  const reduced = useReducedMotion()
  const [value, setValue] = useState(target)
  const prevRef = useRef(target)

  useEffect(() => {
    if (!enabled || reduced || !Number.isFinite(target)) {
      prevRef.current = target
      setValue(target)
      return
    }
    const startVal = prevRef.current
    const diff = target - startVal
    if (Math.abs(diff) < 0.0001) {
      setValue(target)
      return
    }
    const startTime = performance.now()
    let rafId = 0

    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / durationMs)
      const eased = 1 - Math.pow(1 - progress, 3)
      setValue(startVal + diff * eased)
      if (progress < 1) {
        rafId = requestAnimationFrame(tick)
      } else {
        prevRef.current = target
      }
    }

    rafId = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(rafId)
      prevRef.current = target
    }
  }, [target, enabled, durationMs, reduced])

  return value
}
