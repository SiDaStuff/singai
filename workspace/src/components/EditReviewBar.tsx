import { useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { workspaceApi, type FileChange } from '../lib/workspaceBridge'
import { changesUpdated, editScope, listCommandRuns, onChangesUpdated, reviewChange, type CommandRunRecord } from '../lib/editReview'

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
  const [commands, setCommands] = useState<CommandRunRecord[]>([])
  const [docked, setDocked] = useState(false)
  useEffect(() => {
    const undock = () => setDocked(false)
    window.addEventListener('sing:undock-review-panel', undock)
    return () => window.removeEventListener('sing:undock-review-panel', undock)
  }, [])
  useEffect(() => {
    let live = true
    setChanges([])
    setError('')
    const refresh = () => {
      if (conversationId && typeof workspaceApi.listChanges === 'function') {
        void workspaceApi.listChanges(editScope(accountId, conversationId)).then((rows) => { if (live) setChanges(rows) }).catch((e) => { if (live) setError(String(e)) })
        if (live) setCommands(listCommandRuns(editScope(accountId, conversationId)))
      }
    }
    refresh()
    const stop = onChangesUpdated(refresh)
    return () => { live = false; stop() }
  }, [accountId, conversationId])
  const pending = changes.filter((c) => c.status === 'pending')
  const totalFiles = new Set(changes.map((c) => c.path)).size
  const totalCommands = commands.length
  if (!changes.length && !totalCommands) return error ? <div role="alert" className="px-4 text-xs text-red-600">{error}</div> : null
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
  return <section className={`shrink-0 border-t border-surface-3 bg-surface-1 text-[12px] ${docked ? 'fixed right-2 top-2 z-40 bottom-[9.5rem] flex flex-col overflow-hidden rounded-xl border shadow-2xl' : ''}`} aria-label="Agent edit review" style={docked ? { resize: 'horizontal', minWidth: '20rem', maxWidth: 'min(80vw, 56rem)', width: 'min(34rem, 80vw)' } : undefined}>
    <div className={`mx-auto flex w-full flex-col px-4 py-2 ${docked ? 'h-full max-w-none' : 'max-w-3xl'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="min-w-0 flex-1 text-left text-ink-700">{open ? '▾' : '▸'} Agent run · {totalFiles} changed file{totalFiles === 1 ? '' : 's'} · {totalCommands} command{totalCommands === 1 ? '' : 's'} · <span className="text-emerald-600">+{changes.reduce((n,c) => n+c.added,0)}</span> <span className="text-red-600">−{changes.reduce((n,c) => n+c.removed,0)}</span> · {commands.some((r) => !r.ok) ? <span className="text-red-600">checks failing</span> : totalCommands ? <span className="text-emerald-600">checks passing</span> : null} · {pending.length ? `${pending.length} edits to review` : 'file edits reviewed'}</button>
        <button type="button" onClick={() => { if (!docked) window.dispatchEvent(new Event('sing:undock-workspace-panel')); setDocked((value) => !value) }} aria-label={docked ? 'Dock review below chat' : 'Open review side panel'} title={docked ? 'Dock below chat' : 'Open side panel'} className="rounded p-1 text-ink-400 hover:bg-surface-2 hover:text-ink-700" data-testid="review-dock-toggle"><ExternalLink size={13} /></button>
        <button type="button" disabled={busy || streaming || !pending.length} onClick={() => void act('keep')} className="rounded border border-surface-3 px-2 py-1 disabled:opacity-40">Keep all</button>
        <button type="button" disabled={busy || streaming || !pending.length} onClick={() => void act('revert')} className="rounded border border-surface-3 px-2 py-1 disabled:opacity-40">Revert all</button>
      </div>
      {open && <div className={`mt-2 min-h-0 space-y-3 overflow-auto ${docked ? 'flex-1' : 'max-h-72'}`}>
        <p className="text-ink-400">File-tool edits, grouped by chat run, can be reviewed and reverted here. Shell command output is recorded for inspection, but shell-created file changes are not tracked or revertible in this review panel. Inspect the project diff before keeping command changes. Undo for file-tool edits is available until the desktop app closes; newer file changes are never overwritten.</p>
        {commands.map((run) => <div key={run.id} className="rounded border border-surface-3 bg-surface-2/40 p-2" data-testid="command-run-summary"><div className="flex items-center gap-2"><span className={run.ok ? 'text-emerald-600' : 'text-red-600'}>{run.outcome ?? (run.ok ? 'completed' : 'failed')}</span><span className="text-ink-400">{new Date(run.startedAt).toLocaleTimeString()} · {Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000))}s{run.risk ? ` · ${run.risk} risk` : ''}</span></div><code className="mt-1 block whitespace-pre-wrap break-all font-mono text-ink-700">$ {run.command}</code>{run.exit_code !== undefined && <div className="text-ink-500">Exit code: {run.exit_code ?? 'not available'}</div>}{run.background_pid !== undefined && <div className="text-ink-500">Background process: {run.background_pid}</div>}{run.error && <div className="text-red-600">{run.error}</div>}{run.stdout && <details className="mt-1"><summary className="cursor-pointer text-ink-500">Standard output</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-700">{run.stdout}</pre></details>}{run.stderr && <details className="mt-1"><summary className="cursor-pointer text-ink-500">Standard error</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-700">{run.stderr}</pre></details>}</div>)}
        {changes.map((c) => <div key={c.id} className="rounded border border-surface-3 p-2"><ChangeDiff change={c}/>{c.status === 'pending' && <div className="mt-1 flex gap-3"><button disabled={busy || streaming} onClick={() => void act('keep', c)}>Keep edit</button><button disabled={busy || streaming} onClick={() => void act('revert', c)}>Revert edit</button></div>}</div>)}
      </div>}
      {error && <p role="alert" className="mt-1 text-red-600">{error}</p>}
    </div>
  </section>
}
