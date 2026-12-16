import { ChevronLeft, Sparkles } from 'lucide-react'
import { readAssistantSetup } from '../lib/assistantSetup'
import { SingAIMark } from './SingAILogo'

export function SaveAssistantPage() {
  const setup = readAssistantSetup()
  const name = setup.name.trim() || 'Sing'

  return (
    <div className="flex min-h-full items-center justify-center bg-surface-0 px-4 py-8">
      <main className="w-full max-w-lg rounded-3xl border border-surface-3 bg-surface-1 p-7 shadow-xl sm:p-9">
        <div className="flex items-center gap-3">
          <SingAIMark size={36} variant="idle" />
          <span className="font-semibold text-ink-900">Sing AI</span>
        </div>
        <div className="mt-8 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-600/10 text-brand-600">
          <Sparkles size={24} />
        </div>
        <h1 className="mt-5 text-2xl font-semibold text-ink-900">Save your assistant.</h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-600">
          You’ve built {name} and it’s working. Right now your chats and settings live only in this browser — create an account to secure your identity, and export a backup any time from Settings.
        </p>
        <div className="mt-6 rounded-2xl border border-surface-3 bg-surface-0 p-4">
          <div className="h-2 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={100} aria-label="Setup complete — one optional step left">
            <div className="h-full rounded-full bg-brand-600" style={{ width: '100%', transition: 'width 400ms ease-out' }} />
          </div>
          <p className="mt-2 text-xs font-medium text-ink-500">Setup complete — one optional step left.</p>
        </div>
        <div className="mt-7 flex flex-col gap-3">
          <button
            type="button"
            onClick={() => { window.location.hash = '#/register' }}
            className="w-full rounded-xl bg-brand-600 px-4 py-3 text-sm font-semibold text-white hover:bg-brand-500"
          >
            Create account
          </button>
          <a href="#/login" className="w-full rounded-xl border border-surface-3 px-4 py-3 text-center text-sm font-semibold text-ink-700 hover:bg-surface-2">Sign in to an existing account</a>
          <button
            type="button"
            onClick={() => { window.location.hash = '#/chat' }}
            className="inline-flex items-center justify-center gap-1 rounded-xl px-4 py-2.5 text-sm text-ink-500 hover:bg-surface-2"
          >
            <ChevronLeft size={15} /> Maybe later
          </button>
        </div>
      </main>
    </div>
  )
}
