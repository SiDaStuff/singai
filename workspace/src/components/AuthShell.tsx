import { AppLink } from './AppLink'
import { useState, type FormEvent, type ReactNode } from 'react'
import { useTheme } from '../lib/theme'
import { useToast } from '../lib/toast'
import { errorMessage } from '../lib/mutation'
import { SingAIMark, Wordmark } from './SingAILogo'

function Brand() {
  return (
    <div className="flex items-center gap-3">
      <SingAIMark size={40} variant="idle" />
      <Wordmark subtitle="by Sing Developments" />
    </div>
  )
}

export function ThemeToggle({ className = '' }: { className?: string }) {
  const { theme, toggle } = useTheme()
  return (
    <button
      onClick={toggle}
      className={`rounded-lg p-2 text-ink-500 hover:bg-surface-2 ${className}`}
      title="Toggle theme"
    >
      {theme === 'dark' ? (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
      ) : (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg>
      )}
    </button>
  )
}

export function AuthShell({ title, subtitle, children, footer }: { title: string; subtitle: string; children: ReactNode; footer: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col bg-surface-0">
      <header className="flex items-center justify-between px-6 py-4">
        <Brand />
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-center justify-center px-4 py-10">
        <div className="w-full max-w-sm">
          <h1 className="text-2xl font-semibold text-ink-900">{title}</h1>
          <p className="mt-1 text-sm text-ink-500">{subtitle}</p>
          <div className="mt-6">{children}</div>
          <div className="mt-5 text-center text-sm text-ink-500">{footer}</div>
        </div>
      </main>
      <footer className="px-6 py-4 text-center text-xs text-ink-400">
        <div>Sing AI · One assistant. Many capabilities. · by Sing Developments</div>
        <div className="mt-1 flex items-center justify-center gap-3">
          <AppLink href="/terms" className="opacity-80 hover:text-ink-300 hover:underline">Terms</AppLink>
          <AppLink href="/privacy" className="opacity-80 hover:text-ink-300 hover:underline">Privacy</AppLink>
        </div>
      </footer>
    </div>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-ink-700">{label}</span>
      {children}
    </label>
  )
}

export const inputClass =
  'w-full rounded-xl border border-surface-3 bg-surface-1 px-3.5 py-2.5 text-[0.95rem] text-ink-900 outline-none transition-colors focus:border-brand-400'

export function useSubmit(cb: () => Promise<void>, opts?: { successMessage?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const toast = useToast()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await cb()
      if (opts?.successMessage) toast.success(opts.successMessage)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, submit }
}
