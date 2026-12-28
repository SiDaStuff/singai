import { AppLink } from '../components/AppLink'
import { emailToken } from '../lib/navigation'
import { RecoveryNotice } from '../components/RecoveryNotice'
import { useState } from 'react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { authApi } from '../lib/api'
import { CheckCircle2, XCircle } from 'lucide-react'

/** Opened from the emailed reset link (`/reset-password#token=...`). Requires no
 *  session. After a successful reset the backend revokes the user's sessions, so
 *  we point them back to login. */
export function ResetPasswordPage() {
  const token = emailToken()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [done, setDone] = useState(false)
  const { busy, error, submit } = useSubmit(async () => {
    if (password.length < 8) throw new Error('Password must be at least 8 characters')
    if (password !== confirm) throw new Error('Passwords do not match')
    await authApi.resetPassword(token, password)
    setDone(true)
  })

  if (!token) {
    return (
      <AuthShell
        title="Reset your password"
        subtitle="This link is missing a reset token."
        footer={
          <>
            <AppLink href="/login" className="text-brand-600 hover:underline">
              Back to sign in
            </AppLink>
          </>
        }
      >
        <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-ink-800">
          <XCircle size={18} className="mt-0.5 shrink-0 text-amber-600" />
          <div>
            <p className="font-medium text-amber-700">Link not recognized</p>
            <p className="mt-1 text-sm">
              Open the full link from your email, or request a new reset link.
            </p>
          </div>
        </div>
        <AppLink
          href="/forgot-password"
          className="mt-4 block rounded-xl bg-brand-600 py-2.5 text-center font-medium text-white transition-colors hover:bg-brand-500"
        >
          Request a new link
        </AppLink>
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title="Choose a new password"
      subtitle="Enter a new password for your account."
      footer={
        <>
          <AppLink href="/login" className="text-brand-600 hover:underline">
            Back to sign in
          </AppLink>
        </>
      }
    >
      {done ? (
        <div className="space-y-3">
          <div className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-ink-800">
            <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />
            <div>
              <p className="font-medium text-emerald-700">Password changed</p>
              <p className="mt-1 text-sm">
                You can now sign in with your new password. Any other sessions have been signed
                out.
              </p>
            </div>
          </div>
          <AppLink
            href="/login"
            className="block rounded-xl bg-brand-600 py-2.5 text-center font-medium text-white transition-colors hover:bg-brand-500"
          >
            Sign in
          </AppLink>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {error && <RecoveryNotice message={error}><AppLink href="/login">Back to sign in</AppLink><AppLink href="/support">Get help</AppLink></RecoveryNotice>}
          <Field label="New password">
            <input
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass}
              placeholder="At least 8 characters"
            />
          </Field>
          <Field label="Confirm new password">
            <input
              type="password"
              required
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className={inputClass}
              placeholder="Repeat password"
            />
          </Field>
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
          >
            {busy ? 'Updating…' : 'Update password'}
          </button>
        </form>
      )}
    </AuthShell>
  )
}