import { useState } from 'react'
import { AuthShell, Field, inputClass, useSubmit } from '../components/AuthShell'
import { useAuth } from '../lib/auth'

export function RegisterPage({ onDone }: { onDone: () => void }) {
  const { register } = useAuth()
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const { busy, error, submit } = useSubmit(async () => {
    const name = username.trim()
    if (!name) {
      throw new Error('Username is required')
    }
    if (name.length > 32) {
      throw new Error('Username must be 32 characters or fewer')
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new Error('Username may only contain letters, numbers, underscores, hyphens, and dots')
    }
    if (password !== confirm) {
      throw new Error('Passwords do not match')
    }
    if (password.length < 8) {
      throw new Error('Password must be at least 8 characters')
    }
    await register(name, email, password)
    onDone()
  })

  return (
    <AuthShell
      title="Create your account"
      subtitle="One assistant. Many capabilities."
      footer={
        <>
          Already have an account?{' '}
          <a href="#/login" className="text-brand-600 hover:underline">
            Sign in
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
        <Field label="Username">
          <input
            type="text"
            required
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className={inputClass}
            placeholder="e.g. alice"
            minLength={1}
            maxLength={32}
          />
        </Field>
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
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputClass}
            placeholder="At least 8 characters"
          />
        </Field>
        <Field label="Confirm password">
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
          {busy ? 'Creating account…' : 'Create account'}
        </button>
        <p className="text-center text-xs text-ink-400">
          You'll finish setup (terms, privacy and preferences) right after creating your account.
        </p>
      </form>
    </AuthShell>
  )
}