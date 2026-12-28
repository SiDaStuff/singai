import { navigate } from '../lib/navigation'
import { Check, ShieldCheck } from 'lucide-react'
import { readAssistantSetup } from '../lib/assistantSetup'
import { useAuth } from '../lib/auth'
import { SingAIMark } from './SingAILogo'

export function AccountDonePage() {
  const { user } = useAuth()
  const setup = readAssistantSetup()
  const assistantName = setup.name.trim() || 'Sing'
  const displayName = user?.name?.trim() || user?.email?.split('@')[0] || 'there'

  return (
    <div className="flex min-h-full items-center justify-center bg-surface-0 px-4 py-8">
      <main className="w-full max-w-lg rounded-3xl border border-surface-3 bg-surface-1 p-7 shadow-xl sm:p-9">
        <div className="flex items-center gap-3">
          <SingAIMark size={36} variant="idle" />
          <span className="font-semibold text-ink-900">Sing AI</span>
        </div>
        <div className="setup-celebrate mt-8 flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-600">
          <Check size={30} />
        </div>
        <h1 className="mt-5 text-2xl font-semibold text-ink-900">You’re all set, {displayName} — {assistantName} is ready.</h1>
        <ul className="mt-6 space-y-3 rounded-2xl border border-surface-3 bg-surface-0 p-5 text-sm">
          <li className="flex gap-2 text-ink-700"><ShieldCheck size={17} className="mt-0.5 shrink-0 text-brand-600" /> Your chats live on this device</li>
          <li className="flex gap-2 text-ink-700"><ShieldCheck size={17} className="mt-0.5 shrink-0 text-brand-600" /> You can review saved memories in Settings</li>
          <li className="flex gap-2 text-ink-700"><ShieldCheck size={17} className="mt-0.5 shrink-0 text-brand-600" /> You control your data</li>
        </ul>
        <button
          type="button"
          onClick={() => { navigate('/chat') }}
          className="mt-7 w-full rounded-xl bg-brand-600 px-4 py-3 text-sm font-semibold text-white hover:bg-brand-500"
        >
          Open Sing AI
        </button>
      </main>
    </div>
  )
}
