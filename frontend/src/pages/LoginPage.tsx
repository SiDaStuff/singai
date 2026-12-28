import { AppLink } from '../components/AppLink'
import { GoogleMark } from '../components/GoogleMark'
import { RecoveryNotice } from '../components/RecoveryNotice'
import { googleErrorFromUrl } from '../lib/googleErrors'
import { useState } from 'react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { useAuth } from '../lib/auth'
import { startGoogleAuth } from '../lib/googleAuth'


export function LoginPage({ onDone }: { onDone: () => void }) {
  const { login, refresh } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [googleBusy, setGoogleBusy] = useState(false)
  const [googleError, setGoogleError] = useState<string | null>(googleErrorFromUrl)
  const { busy, error, submit } = useSubmit(async () => {
    await login(email, password)
    onDone()
  })
  const signInWithGoogle = async () => {
    setGoogleBusy(true)
    setGoogleError(null)
    try {
      const signedIn = await startGoogleAuth('login', false, 'balanced')
      if (!signedIn) return
      const refreshed = await refresh()
      if (!refreshed || refreshed.id !== signedIn.id) {
        throw new Error('Google sign-in succeeded, but Sing AI could not load your account.')
      }
      onDone()
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : 'Google sign-in could not be completed.')
    } finally {
      setGoogleBusy(false)
    }
  }

  return (
    <AuthShell
      title="Welcome back"
      subtitle="One assistant. Many capabilities."
      footer={
        <>
          Don't have an account?{' '}
          <AppLink href="/register" className="text-brand-600 hover:underline">
            Register
          </AppLink>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        {(error || googleError) && (
          <RecoveryNotice message={googleError || error || undefined}>
            <AppLink href="/support">Get help</AppLink>
          </RecoveryNotice>
        )}
        <button
          type="button"
          disabled={busy || googleBusy}
          onClick={() => { void signInWithGoogle() }}
          className="inline-flex w-full items-center justify-center gap-3 rounded-xl border border-surface-3 bg-surface-0 py-2.5 font-medium text-ink-800 transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <GoogleMark />
          {googleBusy ? 'Connecting to Google…' : 'Continue with Google'}
        </button>
        <div className="flex items-center gap-3 text-xs text-ink-400">
          <span className="h-px flex-1 bg-surface-3" />
          or use email
          <span className="h-px flex-1 bg-surface-3" />
        </div>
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
        <Field label="Password">
          <input
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputClass}
            placeholder="••••••••"
          />
        </Field>
        <div className="text-right">
          <AppLink href="/forgot-password" className="text-xs text-brand-600 hover:underline">
            Forgot password?
          </AppLink>
        </div>
        <button
          type="submit"
          disabled={busy || googleBusy}
          className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthShell>
  )
}