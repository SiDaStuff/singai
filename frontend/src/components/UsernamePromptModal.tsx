import { useState } from 'react'
import { useAuth } from '../lib/auth'

/**
 * Modal that requires the user to choose a username. Shown whenever the
 * authenticated user has no username yet (pre-username accounts). It blocks
 * interaction until a valid, unique username is chosen.
 */
export function UsernamePromptModal({
  title = 'Choose your username',
  message = 'Your account needs a username. Pick one to continue.',
  submitLabel = 'Save username',
}: {
  title?: string
  message?: string
  submitLabel?: string
}) {
  const { updateUsername } = useAuth()
  const [username, setUsername] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const name = username.trim()
    if (!name) {
      setError('Username is required')
      return
    }
    if (name.length > 32) {
      setError('Username must be 32 characters or fewer')
      return
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      setError('Username may only contain letters, numbers, underscores, hyphens, and dots')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await updateUsername(name)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to set username'
      setError(message)
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Set username"
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold text-ink-900">{title}</div>
        <p className="mt-1 text-sm leading-relaxed text-ink-700">{message}</p>
        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <input
            type="text"
            required
            autoFocus
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            maxLength={32}
            placeholder="e.g. alice"
            className="w-full rounded-xl border border-surface-3 bg-surface-0 px-3 py-2 text-sm text-ink-900 outline-none focus:border-brand-500"
          />
          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
              {error}
            </div>
          )}
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
          >
            {busy ? 'Saving…' : submitLabel}
          </button>
        </form>
      </div>
    </div>
  )
}