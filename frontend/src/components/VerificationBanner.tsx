import { AppLink } from './AppLink'
import { useState } from 'react'
import { X } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { errorMessage } from '../lib/mutation'

export function VerificationBanner() {
  const { user, resendVerification } = useAuth()
  const storageKey = `singai:verification-banner-dismissed:${user?.id ?? ''}`
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(storageKey) === '1'
    } catch {
      return false
    }
  })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  if (!user || user.role === 'guest' || user.email_verified || dismissed) return null

  async function resend() {
    if (busy) return
    setBusy(true)
    setMessage(null)
    try {
      await resendVerification()
      setMessage('Link sent')
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function dismiss() {
    try {
      sessionStorage.setItem(storageKey, '1')
    } catch {
      // Dismissal is a convenience; the banner can still be hidden for this render.
    }
    setDismissed(true)
  }

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-brand-500/20 bg-brand-500/5 px-4 py-2 text-xs text-ink-700" role="status">
      <AppLink href="/verify" className="min-w-0 flex-1 truncate font-medium text-brand-700 hover:underline">
        Verify {user.email} to secure your account →
      </AppLink>
      <button type="button" onClick={() => void resend()} disabled={busy} className="shrink-0 rounded-lg px-2 py-1 font-medium text-brand-700 hover:bg-brand-500/10 disabled:opacity-50">
        {message ?? (busy ? 'Sending…' : 'Resend')}
      </button>
      <button type="button" onClick={dismiss} aria-label="Dismiss verification reminder" className="shrink-0 rounded-md p-1 text-ink-400 hover:bg-surface-2">
        <X size={14} />
      </button>
    </div>
  )
}
