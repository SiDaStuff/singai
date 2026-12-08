import { useState } from 'react'
import { Mail, RefreshCw } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { SingAIMark, Wordmark } from './SingAILogo'
import { errorMessage } from '../lib/mutation'

/** Full-screen prompt shown to a logged-in account whose email is not yet
 *  verified (chat/agent features are hard-gated on the backend). Offers to send
 *  a fresh verification link and to re-check once the user has clicked it. */
export function VerifyPrompt() {
  const { user, resendVerification, refresh, logout } = useAuth()
  const { theme, toggle } = useTheme()
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function send() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await resendVerification()
      setSent(true)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-full flex-col bg-surface-0">
      <header className="flex items-center justify-between px-6 py-4">
        <div className="flex items-center gap-3">
          <SingAIMark size={40} variant="idle" />
          <Wordmark subtitle="by Sing Developments" />
        </div>
        <button
          onClick={toggle}
          className="rounded-lg p-2 text-ink-500 hover:bg-surface-2"
          title="Toggle theme"
        >
          {theme === 'dark' ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg>
          )}
        </button>
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-10">
        <div className="w-full max-w-sm">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-600/10 text-brand-600">
            <Mail size={24} />
          </div>
          <h1 className="text-2xl font-semibold text-ink-900">Check your inbox</h1>
          <p className="mt-1 text-sm text-ink-500">
            We sent a verification link to <span className="font-medium text-ink-800">{user?.email}</span>.
            You'll need to confirm your email before using chat and agent features.
          </p>

          <div className="mt-6 space-y-3">
            {error && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
                {error}
              </div>
            )}

            <button
              onClick={() => void send()}
              disabled={busy}
              className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
            >
              {sent ? 'Link sent — check your inbox' : busy ? 'Sending…' : 'Resend verification link'}
            </button>

            <button
              onClick={() => void refresh()}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-surface-3 py-2.5 text-sm font-medium text-ink-700 transition-colors hover:bg-surface-2"
            >
              <RefreshCw size={14} />
              I've verified — continue
            </button>

            <div className="text-center text-xs text-ink-400">
              Not showing up? Check spam, or use the link from the email.
            </div>

            <button
              onClick={() => void logout()}
              className="w-full text-center text-xs text-ink-400 hover:text-ink-600 hover:underline"
            >
              Sign out
            </button>
          </div>
        </div>
      </main>
    </div>
  )
}