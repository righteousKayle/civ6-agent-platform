import { CheckCircle2, TriangleAlert } from 'lucide-react'

export interface ToastMessage {
  id: number
  text: string
  tone?: 'lime' | 'amber'
}

interface ToastProps {
  toast: ToastMessage | null
}

export function Toast({ toast }: ToastProps) {
  if (!toast) return null
  const isAmber = toast.tone === 'amber'
  return (
    <div
      role="status"
      className={`fixed bottom-20 right-4 z-50 flex max-w-[340px] items-center gap-2.5 rounded-[10px] border border-line-strong bg-raised px-3.5 py-3 shadow-[0_8px_24px_rgba(0,0,0,0.45)] md:bottom-6 md:right-6 animate-toast-in border-l-[3px] ${
        isAmber ? 'border-l-amber' : 'border-l-lime'
      }`}
    >
      {isAmber ? (
        <TriangleAlert className="h-4 w-4 shrink-0 text-amber" strokeWidth={1.75} />
      ) : (
        <CheckCircle2 className="h-4 w-4 shrink-0 text-lime" strokeWidth={1.75} />
      )}
      <span className="text-[13px] text-text">{toast.text}</span>
    </div>
  )
}
