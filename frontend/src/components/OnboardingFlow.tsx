import { AppLink } from './AppLink'
import { navigate, pageUrl } from '../lib/navigation'
import { useState, type FormEvent } from 'react'
import { ArrowLeft, ArrowRight, Monitor, Moon, Sun } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { persistAssistantSetup, readAssistantSetup } from '../lib/assistantSetup'
import { setSettings } from '../lib/storage/settings'
import { SingAIMark } from './SingAILogo'
import { AlpineScene } from './AlpineScene'
import '../pages/welcome.css'

const appearances = [ ['system', Monitor, 'System'], ['light', Sun, 'Light'], ['dark', Moon, 'Dark'] ] as const

export function OnboardingFlow({ authLoading = false }: { authLoading?: boolean }) {
  const { user, createGuestSession, updateProfile, completeOnboarding } = useAuth()
  const { mode, setMode } = useTheme()
  const [appearance, setAppearance] = useState(mode)
  const [setup] = useState(readAssistantSetup)
  const [name, setName] = useState(setup.name)
  const [choice, setPersonalize] = useState<boolean>()
  // An existing account may finish loading after this form first renders.
  const personalize = choice ?? user?.personalization_enabled ?? true
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const needsConsent = user?.role === 'user' && user.onboarding_completed === false
  const params = pageUrl().searchParams
  const fromSettings = params.get('from') === 'settings'
  const destination = params.get('next') === 'verify' ? '/verify' : '/chat'

  async function finish(event: FormEvent) {
    event.preventDefault()
    if (busy || authLoading || (needsConsent && !accepted)) return
    setBusy(true)
    setError('')
    try {
      const account = user ?? await createGuestSession('balanced')
      const next = { ...setup, name: name.trim() || 'Sing' }
      if (needsConsent) await completeOnboarding('balanced', personalize)
      else if (personalize !== (account.personalization_enabled ?? true)) {
        await updateProfile({ personalization_enabled: personalize })
      }
      await setSettings(String(account.id), { assistantName: next.name, accentColor: next.accentColor, theme: appearance })
      persistAssistantSetup(next)
      setMode(appearance)
      navigate(destination)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your setup. Please try again.')
      setBusy(false)
    }
  }

  return (
    <div className="welcome-page">
      <header className="welcome-bar">
        <AppLink className="welcome-logo" href="/"><SingAIMark size={35} />Sing AI</AppLink>
        {!needsConsent && <AppLink className="welcome-link" href={user ? destination : '/home'}><ArrowLeft size={15} />{!user ? 'Back home' : destination === '/verify' ? 'Skip setup' : 'Back to chat'}</AppLink>}
      </header>
      <main className="setup-main">
        <form onSubmit={finish} className="setup-sheet">
          <div className="setup-scene"><AlpineScene /></div>
          <div className="setup-content">
            <h1>{fromSettings ? 'Your chat setup' : 'Welcome to Sing AI'}</h1>
            <p>Start with these settings or change them anytime.</p>
            <fieldset disabled={busy || authLoading}>
              <label htmlFor="assistant-name">Assistant name <span aria-hidden="true">Optional</span></label>
              <input id="assistant-name" type="text" maxLength={36} autoComplete="off" placeholder="Sing" value={name} onChange={(e) => setName(e.target.value)} />
              <div id="appearance-label">Appearance</div>
              <div role="group" aria-labelledby="appearance-label" className="setup-choices">
                {appearances.map(([value, Icon, label]) => <button type="button" key={value} aria-pressed={appearance === value} onClick={() => setAppearance(value)}><Icon size={17} />{label}</button>)}
              </div>
              <label className="setup-personalize">
                <span>Personalization<small>Use your name and remember preferences across chats. You can edit or delete memories in Settings.</small></span>
                <input type="checkbox" role="switch" aria-label="Personalization" checked={personalize} onChange={(e) => setPersonalize(e.target.checked)} />
              </label>
              {needsConsent && <label className="mb-4 flex items-start gap-2 text-xs"><input className="mt-0.5" type="checkbox" checked={accepted} required onChange={e => setAccepted(e.target.checked)} /><span>I agree to the <AppLink href="/terms" className="underline">Terms</AppLink> and <AppLink href="/privacy" className="underline">Privacy Policy</AppLink>.</span></label>}
              {error && <p className="mb-4 text-sm text-red-600 dark:text-red-400" role="alert">{error}</p>}
              <button type="submit" disabled={busy || authLoading || (needsConsent && !accepted)} className="welcome-primary w-full">
                {authLoading ? 'Checking your session…' : busy ? 'Saving…' : fromSettings ? 'Save changes' : destination === '/verify' ? 'Continue' : 'Start chatting'}<ArrowRight size={17} />
              </button>
            </fieldset>
          </div>
        </form>
        {!user && <p className="setup-signin">Already have an account? <AppLink href="/login" className="font-medium underline underline-offset-4">Sign in</AppLink></p>}
      </main>
    </div>
  )
}
