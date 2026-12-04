import { useState } from 'react'
import { migrateApi, convApi } from '../lib/api'
import { importMigration, type MigrationResult } from '../lib/migration'
import { SingAIMark } from './SingAILogo'
import { useToast } from '../lib/toast'
import { errorMessage } from '../lib/mutation'

interface MigrationModalProps {
  accountId: string
  onDone: () => void
  onClose: () => void
}

/**
 * Legacy-conversation migration confirm box (Part 2). Imports the user's legacy
 * server conversations into local storage, shows a verification summary, and
 * ONLY deletes server copies after explicit confirmation. Never auto-deletes.
 */
export function MigrationModal({ accountId, onDone, onClose }: MigrationModalProps) {
  const toast = useToast()
  const [state, setState] = useState<{ phase: 'idle' | 'working' | 'done' | 'verified' }>({ phase: 'idle' })
  const [deleting, setDeleting] = useState(false)
  const [result, setResult] = useState<MigrationResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const runImport = async () => {
    setState({ phase: 'working' })
    setError(null)
    try {
      const data = await migrateApi.export()
      if (data.conversations.length === 0) {
        setState({ phase: 'done' })
        return
      }
      const res = await importMigration(accountId, data)
      setResult(res)
      setState({ phase: res.verified ? 'verified' : 'done' })
      onDone()
    } catch (e) {
      setError(errorMessage(e))
      setState({ phase: 'idle' })
    }
  }

  const confirmDeleteServerCopies = async () => {
    if (!result) return
    setDeleting(true)
    setError(null)
    // Delete the server-side originals (explicitly confirmed above).
    let failed = 0
    for (const serverId of Object.keys(result.mapping)) {
      try {
        await convApi.remove(Number(serverId))
      } catch {
        failed += 1
      }
    }
    setDeleting(false)
    setState({ phase: 'done' })
    if (failed > 0) {
      toast.error(`${failed} legacy copies couldn't be removed; you can delete them manually.`)
    } else {
      toast.success('Legacy server conversations removed after confirmation.')
    }
    onClose()
  }

  return (
    <div className="safe-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Migrate conversations">
      <div className="w-full max-w-md rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl">
        <div className="mb-3 flex items-center gap-2">
          <SingAIMark size={22} variant="idle" />
          <h2 className="text-base font-semibold text-ink-900">Move your conversations locally</h2>
        </div>

        {state.phase === 'idle' && (
          <>
            <p className="text-sm text-ink-600">
              We found earlier conversations stored on the server. Move them into this
              device's local storage (they stay private and keep working offline). This is a
              one-time migration; server copies are only removed after you confirm.
            </p>
            {error && <p className="mt-2 text-sm text-red-500">{error}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-ink-500 hover:bg-surface-2">
                Not now
              </button>
              <button
                onClick={() => void runImport()}
                className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500"
              >
                Import conversations
              </button>
            </div>
          </>
        )}

        {state.phase === 'working' && (
          <p className="text-sm text-ink-600">Importing your conversations…</p>
        )}

        {state.phase === 'done' && result === null && (
          <div className="flex flex-col items-center gap-2 py-4 text-center">
            <p className="text-sm text-ink-600">You have no server conversations to migrate.</p>
            <button onClick={onClose} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500">
              Got it
            </button>
          </div>
        )}

        {(state.phase === 'verified' || state.phase === 'done') && result && (
          <div>
            <div className="rounded-xl border border-surface-3 bg-surface-0 p-3 text-sm">
              <div className="flex justify-between"><span className="text-ink-500">Conversations</span><span className="font-medium text-ink-900">{result.conversationCount}</span></div>
              <div className="mt-1 flex justify-between"><span className="text-ink-500">Messages</span><span className="font-medium text-ink-900">{result.messageCount}</span></div>
              <div className="mt-1 flex justify-between">
                <span className="text-ink-500">Verified</span>
                <span className={result.verified ? 'font-medium text-green-600' : 'font-medium text-amber-600'}>
                  {result.verified ? 'All intact' : 'Review'}
                </span>
              </div>
            </div>

            {result.verified ? (
              <>
                <p className="mt-3 text-sm text-ink-600">
                  All your conversations and messages were copied and verified locally.
                  Legacy server copies are still present. Delete them now?
                </p>
                <div className="mt-4 flex justify-end gap-2">
                  <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-ink-500 hover:bg-surface-2">
                    Keep server copies
                  </button>
                  <button
                    onClick={() => void confirmDeleteServerCopies()}
                    className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500"
                  >
                    Remove server copies
                  </button>
                </div>
              </>
            ) : (
              <div className="mt-3 flex justify-end">
                <button onClick={onClose} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500">
                  Close
                </button>
              </div>
            )}
            {deleting && <p className="mt-3 text-sm text-ink-500">Removing server copies…</p>}
            {error && <p className="mt-2 text-sm text-red-500">{error}</p>}
          </div>
        )}
      </div>
    </div>
  )
}