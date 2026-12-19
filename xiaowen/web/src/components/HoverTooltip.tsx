import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface HoverTooltipProps {
  trigger: ReactNode
  content: ReactNode | null
  width?: number
  borderClassName?: string
}

/**
 * Portal-rendered tooltip that positions itself using fixed viewport coordinates,
 * avoiding clipping when placed inside `overflow-y-auto` scroll containers.
 */
export function HoverTooltip({
  trigger,
  content,
  width = 260,
  borderClassName = 'border-line-strong',
}: HoverTooltipProps) {
  const triggerRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number; placement: 'top' | 'bottom' }>({
    left: 0,
    top: 0,
    placement: 'top',
  })

  const updatePosition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const margin = 12
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin))
    const showBelow = rect.top < 210
    const top = showBelow ? rect.bottom + 8 : rect.top - 8
    setPos({ left, top, placement: showBelow ? 'bottom' : 'top' })
  }, [width])

  useEffect(() => {
    if (!open) return
    updatePosition()
    const handleScrollOrResize = () => setOpen(false)
    window.addEventListener('scroll', handleScrollOrResize, true)
    window.addEventListener('resize', handleScrollOrResize)
    return () => {
      window.removeEventListener('scroll', handleScrollOrResize, true)
      window.removeEventListener('resize', handleScrollOrResize)
    }
  }, [open, updatePosition])

  return (
    <div
      ref={triggerRef}
      tabIndex={0}
      onMouseEnter={() => {
        if (!content) return
        updatePosition()
        setOpen(true)
      }}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => {
        if (!content) return
        updatePosition()
        setOpen(true)
      }}
      onBlur={() => setOpen(false)}
      className="relative"
    >
      {trigger}
      {open &&
        content &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="tooltip"
            style={{
              position: 'fixed',
              left: `${pos.left}px`,
              top: `${pos.top}px`,
              width: `${width}px`,
              transform: pos.placement === 'top' ? 'translateY(-100%)' : 'none',
            }}
            className={`pointer-events-none z-[70] rounded-[12px] border ${borderClassName} bg-raised p-3 shadow-[0_12px_32px_rgba(0,0,0,0.6)]`}
          >
            {content}
          </div>,
          document.body
        )}
    </div>
  )
}
