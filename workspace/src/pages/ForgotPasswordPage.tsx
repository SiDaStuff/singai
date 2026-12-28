import { AppLink } from '../components/AppLink'
import { RecoveryNotice } from '../components/RecoveryNotice'
import { useState } from 'react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { authApi } from '../lib/api'
import { CheckCircle2 } from 'lucide-react'

/** Allowed through a hash route only (no auth needed). Requests a password-reset
 *  email. Anti-enumeration: the backend always returns success, so we show the
 *  same confirmation regardless of whether the account exists. */
export function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const { busy, error, submit } = useSubmit(async () => {
    await authApi.requestPasswordReset(email)
    setSent(true)
  })

  return (
    <AuthShell
      title="Reset your password"
      subtitle="We'll email you a link to set a new one."
      footer={
        <>
          Remembered it?{' '}
          <AppLink href="/login" className="text-brand-600 hover:underline">
            Back to sign in
          </AppLink>
        </>
      }
    >
      {sent ? (
        <div className="space-y-3">
          <div className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-ink-800">
            <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />
            <div>
              <p className="font-medium text-emerald-700">Check your inbox</p>
              <p className="mt-1 text-sm">
                If an account exists for <span className="font-medium">{email}</span>, you'll
                receive a link to reset your password. The link expires in one hour.
              </p>
            </div>
          </div>
          <AppLink
            href="/login"
            className="block rounded-xl bg-brand-600 py-2.5 text-center font-medium text-white transition-colors hover:bg-brand-500"
          >
            Back to sign in
          </AppLink>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {error && <RecoveryNotice message={error}><AppLink href="/login">Back to sign in</AppLink><AppLink href="/support">Get help</AppLink></RecoveryNotice>}
          <Field label="Email">
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
              placeholder="you@example.com"
            />
          </Field>
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
          >
            {busy ? 'Sending link…' : 'Send reset link'}
          </button>
        </form>
      )}
    </AuthShell>
  )
}