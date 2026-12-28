import { AppLink } from './AppLink'
import type { ReactNode } from 'react'
import { SingAIMark } from '../components/SingAILogo'

export function LegalSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-ink-900">{title}</h2>
      {children}
    </section>
  )
}

export function LegalShell({
  title,
  updated,
  children,
}: {
  title: string
  updated: string
  children: ReactNode
}) {
  return (
    <div className="min-h-full bg-surface-0">
      <header className="border-b border-surface-2 px-6 py-4">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <SingAIMark size={26} variant="idle" />
          <div className="flex-1">
            <div className="text-sm font-semibold text-ink-900">Sing AI</div>
            <div className="text-xs text-ink-400">One assistant. Many capabilities.</div>
          </div>
          <AppLink href="/" className="text-sm text-brand-600 hover:underline">
            Back to chat
          </AppLink>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-6 py-8">
        <h1 className="text-2xl font-semibold text-ink-900">{title}</h1>
        <p className="mt-1 text-xs text-ink-400">Last updated: {updated}</p>
        <div className="mt-6 space-y-6 text-sm leading-relaxed text-ink-700">{children}</div>
      </main>
      <footer className="border-t border-surface-2 px-6 py-4 text-center text-xs text-ink-400">
        Sing AI · One assistant. Many capabilities. · by Sing Developments
      </footer>
    </div>
  )
}
