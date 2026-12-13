import { useRef, useState, type ChangeEvent } from 'react'
import { flushSync } from 'react-dom'
import { Download, Upload } from 'lucide-react'
import { request } from '../api'

type TransferFile = {
  version: 1
  kind: 'strategies' | 'lessons'
  items: { id: string; title: string; category?: string; ruleset?: string }[]
}
type TransferMode = 'import' | 'export'

export function LibraryTransfer({
  kind,
  onImported,
  notify,
}: {
  kind: TransferFile['kind']
  onImported: () => Promise<void>
  notify: (message: string, tone?: 'lime' | 'amber') => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<{ mode: TransferMode; file: TransferFile } | null>(null)
  const [transferError, setTransferError] = useState('')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const path = '/api/library/' + kind
  const label = kind === 'strategies' ? '策略' : '经验'
  const button = 'inline-flex items-center gap-2 rounded-[10px] border border-line px-3 py-2 text-[13px] text-text hover:bg-raised disabled:opacity-50'
  const action = preview?.mode === 'import' ? '导入' : '导出'

  async function prepare(mode: TransferMode, readFile: () => Promise<TransferFile>) {
    setBusy(true)
    try {
      const file = await readFile()
      if (file?.version !== 1 || file.kind !== kind || !Array.isArray(file.items)) {
        throw new Error('文件类型或版本不匹配，请选择从当前库导出的 JSON 文件')
      }
      if (!file.items.every((item) => item && typeof item.id === 'string' && typeof item.title === 'string')) {
        throw new Error('文件中的条目缺少 ID 或标题')
      }
      flushSync(() => {
        setTransferError('')
        setSelected(new Set())
        setPreview({ mode, file })
      })
      dialog.current?.showModal()
    } catch (error) {
      notify(error instanceof SyntaxError ? '文件不是有效的 JSON' : error instanceof Error ? error.message : '读取条目失败', 'amber')
    } finally {
      setBusy(false)
    }
  }

  function chooseImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (file) void prepare('import', async () => JSON.parse(await file.text()))
  }

  async function transferSelected() {
    if (!preview || !selected.size || busy) return
    const file = { ...preview.file, items: preview.file.items.filter((_, index) => selected.has(index)) }
    setBusy(true)
    setTransferError('')
    try {
      if (preview.mode === 'export') {
        const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `xiaowen-${kind}.json`
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        dialog.current?.close()
      } else {
        const result = await request<{ imported: number; skipped: number }>(path + '/import', {
          method: 'POST',
          body: JSON.stringify(file),
        })
        dialog.current?.close()
        notify(`已导入 ${result.imported} 条${label}，跳过 ${result.skipped} 条重复记录`)
        await onImported()
      }
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : `${action}失败`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap gap-2">
      <input ref={input} type="file" accept=".json,application/json" hidden onChange={chooseImportFile} />
      <button type="button" className={button} disabled={busy} onClick={() => input.current?.click()}>
        <Upload className="h-4 w-4" />
        导入{label}
      </button>
      <button type="button" className={button} disabled={busy} onClick={() => void prepare('export', () => request<TransferFile>(path + '/export'))}>
        <Download className="h-4 w-4" />
        导出{label}
      </button>
      <dialog
        ref={dialog}
        aria-label={`选择要${action}的${label}`}
        className="m-auto w-[min(36rem,calc(100%-2rem))] rounded-2xl border border-line bg-panel p-5 text-text backdrop:bg-black/60"
        onCancel={(event) => { if (busy) event.preventDefault() }}
        onClose={() => setPreview(null)}
      >
        {preview && (
          <div className="space-y-4">
            <h3 className="font-display text-[17px] font-semibold">选择要{action}的{label}</h3>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={button} disabled={busy || selected.size === preview.file.items.length} onClick={() => setSelected(new Set(preview.file.items.keys()))}>全选</button>
              <button type="button" className={button} disabled={busy || selected.size === 0} onClick={() => setSelected(new Set())}>清空选择</button>
              <span className="text-sm text-muted">已选 {selected.size} / {preview.file.items.length} 条</span>
            </div>
            <div className="max-h-[45vh] space-y-1 overflow-y-auto">
              {preview.file.items.length === 0 && <p className="text-sm text-muted">没有可{action}的{label}</p>}
              {preview.file.items.map((item, index) => (
                <label key={index} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-raised">
                  <input
                    type="checkbox"
                    className="accent-lime"
                    checked={selected.has(index)}
                    disabled={busy}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked
                      setSelected((previous) => {
                        const next = new Set(previous)
                        if (checked) next.add(index)
                        else next.delete(index)
                        return next
                      })
                    }}
                  />
                  <span className="min-w-0 break-words text-sm">
                    {item.title}
                    <span className="block text-xs text-muted">{item.id}</span>
                  </span>
                </label>
              ))}
            </div>
            {transferError && <p role="alert" className="text-sm text-amber">{transferError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={button} disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
              <button type="button" className={button + ' border-lime/50 text-lime'} disabled={busy || !selected.size} onClick={transferSelected}>
                {busy ? `正在${action}…` : `${action}所选`}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  )
}
