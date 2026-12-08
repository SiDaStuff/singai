import { useState } from 'react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { useAuth } from '../lib/auth'

export function LoginPage({ onDone }: { onDone: () => void }) {
  const { login } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const { busy, error, submit } = useSubmit(async () => {
    await login(email, password)
    onDone()
  })

  return (
    <AuthShell
      title="Welcome back"
      subtitle="One assistant. Many capabilities."
      footer={
        <>
          Don't have an account?{' '}
          <a href="#/register" className="text-brand-600 hover:underline">
            Register
          </a>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        {error && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
            {error}
          </div>
        )}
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
          <a href="#/forgot-password" className="text-xs text-brand-600 hover:underline">
            Forgot password?
          </a>
        </div>
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-xl bg-brand-600 py-2.5 font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthShell>
  )
}