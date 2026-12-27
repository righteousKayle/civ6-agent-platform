import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Book, type Health, type State } from './api'
import { AppShell, type NavTab } from './components/AppShell'
import { ConnectivityBanner } from './components/ConnectivityBanner'
import { EvaluationView } from './components/EvaluationView'
import { Toast, type ToastMessage } from './components/Toast'
import { TrainingView } from './components/TrainingView'
import { WorkspaceView, type ActionFn } from './components/WorkspaceView'

const ACTION_TOASTS: Record<string, string> = {
  capture: '已采集当前局面',
  human: '已记录人工选择',
  teach: '教练已完成事前标注',
  submit: '已向实机提交示范动作',
  reconcile: '已刷新原请求核验回执',
  fit: '已启动行为克隆后台训练',
}

export default function App() {
  const [tab, setTab] = useState<NavTab>('workspace')
  const [books, setBooks] = useState<Book[]>([])
  const [book, setBook] = useState('')
  const [state, setState] = useState<State>()
  const [health, setHealth] = useState<Health>()
  const [error, setError] = useState('')
  const [dismissed, setDismissed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [selected, setSelected] = useState('')
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const notify = useCallback((text: string, tone: 'lime' | 'amber' = 'lime') => {
    setToast({ id: Date.now(), text, tone })
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!book) return
    try {
      const next = await api<State>('state?book=' + encodeURIComponent(book))
      setState(next)
      setBooks(next.books)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [book])

  const check = useCallback(async () => {
    setChecking(true)
    try {
      setHealth(await api<Health>('health'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    api<Book[]>('books')
      .then((list) => {
        setBooks(list)
        const initialBook = list.find((b) => !b.synthetic) ?? list[0]
        if (initialBook) setBook(initialBook.name)
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
    void check()
  }, [check])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!state?.job) return
    const timer = window.setInterval(() => void refresh(), 1500)
    return () => window.clearInterval(timer)
  }, [state?.job, refresh])

  const act: ActionFn = async (op, body) => {
    setBusy(true)
    setError('')
    setDismissed(false)
    try {
      const result = await api<any>(op, { book, ...body })
      if (result.qid) setSelected(result.qid)
      await refresh()
      if (ACTION_TOASTS[op]) notify(ACTION_TOASTS[op], 'lime')
      return result
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      notify(msg, 'amber')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const handleSelectBook = (nextBook: string) => {
    setState(undefined)
    setSelected('')
    setBook(nextBook)
    setError('')
    setDismissed(false)
  }

  const handleRefreshAll = () => {
    void refresh()
    void check()
  }

  const activeError = error || (!dismissed && state?.error ? state.error : '')

  return (
    <AppShell
      activeNav={tab}
      onSelectNav={setTab}
      books={state?.books ?? books}
      selectedBook={book}
      onSelectBook={handleSelectBook}
      state={state}
      health={health}
      busy={busy}
      checking={checking}
      onRefresh={handleRefreshAll}
    >
      <ConnectivityBanner
        health={health}
        state={state}
        busy={busy}
        checking={checking}
        error={activeError}
        onDismissError={() => {
          setError('')
          setDismissed(true)
        }}
        onRefresh={handleRefreshAll}
      />

      {!state && !activeError && (
        <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-[128px] animate-pulse rounded-[16px] border border-line bg-panel"
            />
          ))}
        </div>
      )}

      {state && tab === 'workspace' && (
        <WorkspaceView
          key={book}
          state={state}
          health={health}
          selected={selected}
          setSelected={setSelected}
          act={act}
          busy={busy}
        />
      )}

      {state && tab === 'training' && (
        <TrainingView
          key={book}
          state={state}
          busy={busy || Boolean(state.job)}
          train={(steps) => void act('fit', { steps })}
          notify={notify}
        />
      )}

      {state && tab === 'evaluation' && <EvaluationView state={state} />}

      <Toast toast={toast} />
    </AppShell>
  )
}
