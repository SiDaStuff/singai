import { useEffect, useState } from 'react'
import { listMessageVersions } from '../lib/storage/messages'
import type { MessageVersion } from '../lib/storage/interface'

export function TranscriptHistory({ accountId, conversationId, revision, busy, onRestore }: {
  accountId: string
  conversationId: string
  revision: number
  busy: boolean
  onRestore: (id: string) => Promise<void>
}) {
  const [versions, setVersions] = useState<MessageVersion[]>([])
  const [error, setError] = useState('')
  const [restoring, setRestoring] = useState(false)
  useEffect(() => {
    let cancelled = false
    void listMessageVersions(accountId, conversationId).then((records) => {
      if (!cancelled) { setVersions(records); setError('') }
    }).catch(() => { if (!cancelled) setError('Saved replies could not be loaded. Reopen this conversation to try again.') })
    return () => { cancelled = true }
  }, [accountId, conversationId, revision, busy])
  if (!versions.length && !error) return null
  return (
    <details className="mx-auto w-full max-w-3xl px-4 py-1.5 text-xs text-ink-500" data-testid="transcript-history">
      <summary className="cursor-pointer rounded py-1">Previous replies ({versions.length})</summary>
      <p className="py-2">Restore messages without rerunning tools. Files and completed actions stay as they are. Your current messages will also be saved.</p>
      {error && <p role="alert">{error}</p>}
      <ul className="max-h-36 space-y-1 overflow-y-auto">
        {versions.map((version) => (
          <li key={version.id} className="flex items-center justify-between gap-2">
            <span>{version.label} · {new Date(version.createdAt).toLocaleString()} · {version.messages.length} messages</span>
            <button type="button" disabled={busy || restoring} aria-label={`Restore ${version.label} from ${new Date(version.createdAt).toLocaleString()}`} className="rounded border border-surface-3 px-3 py-1.5 text-ink-700 hover:bg-surface-2 disabled:opacity-50" onClick={() => {
              setRestoring(true)
              void onRestore(version.id).catch(() => setError('Could not restore these messages. Try again.')).finally(() => setRestoring(false))
            }}>Restore</button>
          </li>
        ))}
      </ul>
    </details>
  )
}
