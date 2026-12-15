import { useEffect, useState } from 'react'
import { AuthShell } from '../components/AuthShell'
import { authApi } from '../lib/api'
import { useAuth } from '../lib/auth'
import { CheckCircle2, XCircle } from 'lucide-react'

type State =
  | { kind: 'working' }
  | { kind: 'error'; message: string }
  | { kind: 'done' }

/** Landing page for the emailed verification link (`#/verify-email?token=...`).
 *  Runs the token through the backend, then refreshes the signed-in profile.
 *  No active session is required; the token itself authenticates the action. */
export function VerifyEmailPage() {
  const token = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('token') ?? ''
  const { user, markVerified } = useAuth()
  const destination = user ? '#/done' : '#/login'
  const [state, setState] = useState<State>({ kind: 'working' })

  useEffect(() => {
    let active = true
    async function run() {
      if (!token) {
        if (active) setState({ kind: 'error', message: 'This link is missing a verification token.' })
        return
      }
      try {
        await authApi.verifyEmail(token)
        if (active) {
          await markVerified()
          setState({ kind: 'done' })
        }
      } catch (e) {
        if (active) setState({ kind: 'error', message: e instanceof Error ? e.message : 'Unable to verify email.' })
      }
    }
    void run()
    return () => { active = false }
    // Run once per token; the page mounts fresh on navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <AuthShell
      title="Verify your email"
      subtitle="Confirm this email belongs to your Sing AI account."
      footer={
        state.kind === 'done' ? (
          <a href={destination} className="text-brand-600 hover:underline">
            {user ? 'Continue to Sing AI' : 'Sign in to continue'}
          </a>
        ) : undefined
      }
    >
      {state.kind === 'working' && (
        <div className="flex items-center justify-center rounded-xl border border-surface-3 bg-surface-1 px-4 py-6 text-sm text-ink-500">
          Verifying your email…
        </div>
      )}

      {state.kind === 'done' && (
        <div className="space-y-3">
          <div className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-ink-800">
            <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />
            <div>
              <p className="font-medium text-emerald-700">Email verified</p>
              <p className="mt-1 text-sm">
                Your email is confirmed. Your account is secure, and your assistant is ready.
              </p>
            </div>
          </div>
          <a
            href={destination}
            className="block rounded-xl bg-brand-600 py-2.5 text-center font-medium text-white transition-colors hover:bg-brand-500"
          >
            {user ? 'Continue to Sing AI' : 'Sign in to continue'}
          </a>
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3">
          <div className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-ink-800">
            <XCircle size={18} className="mt-0.5 shrink-0 text-red-600" />
            <div>
              <p className="font-medium text-red-700">We couldn't verify that link</p>
              <p className="mt-1 text-sm">{state.message}</p>
            </div>
          </div>
          <a
            href="#/login"
            className="block rounded-xl bg-brand-600 py-2.5 text-center font-medium text-white transition-colors hover:bg-brand-500"
          >
            Sign in to request a new link
          </a>
        </div>
      )}
    </AuthShell>
  )
}