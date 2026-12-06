import { useState, type FormEvent, type ReactNode } from 'react'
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

export function AuthShell({ title, subtitle, children, footer }: { title: string; subtitle: string; children: ReactNode; footer: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col bg-surface-0">
      <header className="flex items-center justify-between px-6 py-4">
        <Brand />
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
          <a href="#/terms" className="opacity-80 hover:text-ink-300 hover:underline">Terms</a>
          <a href="#/privacy" className="opacity-80 hover:text-ink-300 hover:underline">Privacy</a>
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
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, submit }
}