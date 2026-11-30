import { useEffect, useState } from 'react'
import { workspaceApi, type FileChange } from '../lib/workspaceBridge'
import { changesUpdated, editScope, onChangesUpdated, reviewChange } from '../lib/editReview'

export function ChangeDiff({ change }: { change: FileChange }) {
  return <div className="space-y-1 font-mono text-[11px]" aria-label={`Changes in ${change.path}`}>
    <div className="text-ink-500">{change.path} · line {change.start_line} · +{change.added} −{change.removed} · {change.status}</div>
    {change.before && <pre className="max-h-64 overflow-auto whitespace-pre rounded bg-red-500/10 p-2 text-red-700 dark:text-red-300">{change.before.split('\n').map((s, i) => `${change.start_line + i} − ${s}`).join('\n')}</pre>}
    {change.after && <pre className="max-h-64 overflow-auto whitespace-pre rounded bg-emerald-500/10 p-2 text-emerald-700 dark:text-emerald-300">{change.after.split('\n').map((s, i) => `${change.start_line + i} + ${s}`).join('\n')}</pre>}
    {change.preview_truncated && <p>Preview truncated. Undo retains the full original locally.</p>}
  </div>
}

export function EditReviewBar({ accountId, conversationId, streaming }: { accountId: string; conversationId: string | null; streaming: boolean }) {
  const [changes, setChanges] = useState<FileChange[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setChanges([])
    setError('')
    const refresh = () => {
      if (!conversationId || typeof workspaceApi.listChanges !== 'function') return
      void workspaceApi.listChanges(editScope(accountId, conversationId)).then((rows) => { if (live) setChanges(rows) }).catch((e) => { if (live) setError(String(e)) })
    }
    refresh()
    const stop = onChangesUpdated(refresh)
    return () => { live = false; stop() }
  }, [accountId, conversationId])
  const pending = changes.filter((c) => c.status === 'pending')
  if (!changes.length) return error ? <div role="alert" className="px-4 text-xs text-red-600">{error}</div> : null
  const act = async (action: 'keep' | 'revert', one?: FileChange) => {
    setBusy(true); setError('')
    try {
      if (one) await reviewChange(one, action)
      else {
        // Each run is preflighted atomically. Reverse run order protects chains.
        for (const run of [...new Set(pending.map((c) => c.run_id))].reverse()) await workspaceApi.reviewEdits(run, action)
        changesUpdated()
      }
    } catch (e) { setError(String(e)); changesUpdated() }
    finally { setBusy(false) }
  }
  return <section className="shrink-0 border-t border-surface-3 bg-surface-1 text-[12px]" aria-label="Agent edit review">
    <div className="mx-auto max-w-3xl px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="min-w-0 flex-1 text-left text-ink-700">{open ? '▾' : '▸'} Agent changes · {new Set(changes.map((c) => c.path)).size} files · <span className="text-emerald-600">+{changes.reduce((n,c) => n+c.added,0)}</span> <span className="text-red-600">−{changes.reduce((n,c) => n+c.removed,0)}</span> · {pending.length ? `${pending.length} to review` : 'reviewed'}</button>
        <button type="button" disabled={busy || streaming || !pending.length} onClick={() => void act('keep')} className="rounded border border-surface-3 px-2 py-1 disabled:opacity-40">Keep all</button>
        <button type="button" disabled={busy || streaming || !pending.length} onClick={() => void act('revert')} className="rounded border border-surface-3 px-2 py-1 disabled:opacity-40">Revert all</button>
      </div>
      {open && <div className="mt-2 max-h-72 space-y-3 overflow-auto">
        <p className="text-ink-400">File-tool edits, grouped by chat run. Shell-command changes are not tracked. Undo is available until the desktop app closes; newer file changes are never overwritten.</p>
        {changes.map((c) => <div key={c.id} className="rounded border border-surface-3 p-2"><ChangeDiff change={c}/>{c.status === 'pending' && <div className="mt-1 flex gap-3"><button disabled={busy || streaming} onClick={() => void act('keep', c)}>Keep edit</button><button disabled={busy || streaming} onClick={() => void act('revert', c)}>Revert edit</button></div>}</div>)}
      </div>}
      {error && <p role="alert" className="mt-1 text-red-600">{error}</p>}
    </div>
  </section>
}
