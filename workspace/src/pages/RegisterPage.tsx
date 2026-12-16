import { GoogleMark } from '../components/GoogleMark'
import { RecoveryNotice } from '../components/RecoveryNotice'
import { googleErrorFromHash } from '../lib/googleErrors'
import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { useAuth } from '../lib/auth'
import { readAssistantSetup } from '../lib/assistantSetup'
import { startGoogleAuth } from '../lib/googleAuth'


export function RegisterPage({ onDone }: { onDone: () => void }) {
  const { user, register, completeOnboarding, refresh } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const [googleBusy, setGoogleBusy] = useState(false)
  const [googleError, setGoogleError] = useState<string | null>(googleErrorFromHash)
  const [accountCreated, setAccountCreated] = useState(user?.role === 'user')
  const [completed, setCompleted] = useState(false)
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && password.length >= 8 && password.length <= 128 && accepted
  const { busy, error, submit } = useSubmit(async () => {
    if (!accepted) throw new Error('Accept the Terms of Service and Privacy Policy before creating an account with Google or email.')
    if (googleBusy) return
    if (!accountCreated) {
      await register(email.trim(), password)
      setAccountCreated(true)
    }
    const setup = readAssistantSetup()
    try {
      sessionStorage.setItem('singai:signup-complete', '1')
    } catch {
      // The success screen is still reachable without session storage.
    }
    window.location.hash = '#/register?signup-complete=1'
    await completeOnboarding(setup.personality, true)
    setCompleted(true)
    window.setTimeout(() => {
      try {
        sessionStorage.removeItem('singai:signup-complete')
      } catch {
        // Continue even if this browser disables session storage.
      }
      onDone()
    }, 420)
  })
  const signUpWithGoogle = async () => {
    if (busy || googleBusy) return
    if (!accepted) { setGoogleError('Accept the Terms of Service and Privacy Policy before continuing with Google.'); return }
    setGoogleBusy(true)
    setGoogleError(null)
    try {
      const setup = readAssistantSetup()
      const signedIn = await startGoogleAuth('signup', accepted, setup.personality)
      if (!signedIn) return
      const refreshed = await refresh()
      if (!refreshed || refreshed.id !== signedIn.id) {
        throw new Error('Google sign-in succeeded, but Sing AI could not load your account.')
      }
      window.location.hash = '#/done'
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : 'Google sign-in could not be completed.')
    } finally {
      setGoogleBusy(false)
    }
  }

  return (
    <AuthShell
      title="Keep what you made"
      subtitle="Your assistant is ready. Create an account to secure your identity; your setup and chats remain in this browser."
      footer={
        <>
          <button type="button" onClick={() => { window.location.hash = '#/chat' }} className="text-brand-600 hover:underline">
            Maybe later — return to your assistant
          </button>
          <span className="mx-2">·</span>
          <a href="#/login" className="text-brand-600 hover:underline">Already have an account? Sign in</a>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="rounded-xl border border-surface-3 bg-surface-1 p-3">
          <div className="h-2 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={completed ? 100 : 90} aria-label={completed ? 'Setup 100%' : 'Setup 90% — account is the last step'}>
            <div className="h-full rounded-full bg-brand-600" style={{ width: completed ? '100%' : '90%', transition: 'width 400ms ease-out' }} />
          </div>
          <p className="mt-2 text-xs font-medium text-ink-500">{completed ? 'Setup 100% — you built this.' : 'Setup 90% — account is the last step.'}</p>
        </div>
        {(error || googleError) && (
          <RecoveryNotice message={googleError || error || undefined}>
            <a href="#/support">Get help</a>
          </RecoveryNotice>
        )}
        <p id="signup-consent-help" className="text-sm leading-relaxed text-ink-700">To create an account with Google or email, first accept the Terms of Service and Privacy Policy below.</p>
        <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-surface-3 bg-surface-0 p-3 text-xs leading-relaxed text-ink-600">
          <input
            type="checkbox"
            required
            aria-describedby="signup-consent-help"
            checked={accepted}
            onChange={(event) => setAccepted(event.target.checked)}
            className="mt-0.5"
          />
          <span>
            I agree to the{' '}
            <a href="#/terms" className="text-brand-600 hover:underline">Terms of Service</a>
            {' '}and{' '}
            <a href="#/privacy" className="text-brand-600 hover:underline">Privacy Policy</a>.
          </span>
        </label>
        <button
          type="button"
          disabled={busy || googleBusy || !accepted}
          aria-describedby="signup-consent-help"
          onClick={() => { void signUpWithGoogle() }}
          className="inline-flex w-full items-center justify-center gap-3 rounded-xl border border-surface-3 bg-surface-0 py-2.5 font-medium text-ink-800 transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <GoogleMark />
          {googleBusy ? 'Connecting to Google…' : 'Continue with Google'}
        </button>
        {!accepted && <p className="-mt-2 text-center text-xs text-ink-400" data-testid="google-terms-hint">Agree to the Terms to continue.</p>}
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
            onChange={(event) => setEmail(event.target.value)}
            className={inputClass}
            placeholder="you@example.com"
          />
        </Field>
        <Field label="Password">
          <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              required
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className={`${inputClass} pr-12`}
              placeholder="At least 8 characters"
              minLength={8}
              maxLength={128}
            />
            <button
              type="button"
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              aria-pressed={showPassword}
              onClick={() => setShowPassword((value) => !value)}
              className="absolute inset-y-0 right-2 flex w-9 items-center justify-center rounded-lg text-ink-400 hover:bg-surface-2"
            >
              {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          {password.length >= 8 ? (
            <span className="mt-1 block text-xs font-medium text-emerald-600">Good — that works</span>
          ) : password.length > 0 ? (
            <span className="mt-1 block text-xs text-ink-400">Use at least 8 characters</span>
          ) : null}
        </Field>
        <button
          type="submit"
          disabled={busy || googleBusy || !valid} aria-describedby="signup-consent-help"
          className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Creating account…' : 'Create account'}
        </button>
        <p className="text-center text-xs text-ink-400">
          Your chats stay in this browser. Your account is for identity and account security.
        </p>
      </form>
    </AuthShell>
  )
}
