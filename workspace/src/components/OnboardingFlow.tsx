// Onboarding: every account must complete this before it is considered verified.
//
// Four steps, in order:
//   1. Terms of service + privacy policy (must be accepted).
//   2. How the assistant works — local-first chats, what leaves the device.
//   3. Choose an agent personality.
//   4. Choose whether personalization (name + saved memory) is on.
//
// Nothing here is skippable: the account stays un-onboarded until the final step
// succeeds, and the backend records the acceptance timestamps.
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ShieldCheck } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { SingAIMark } from './SingAILogo'
import { PERSONALITY_OPTIONS } from '../lib/personalities'

const STEPS = ['Terms & privacy', 'How it works', 'Personality', 'Personalization'] as const

/** Minimum time a user must spend on EACH onboarding step before advancing. */
export const ONBOARDING_STEP_SECONDS = 7

export function OnboardingFlow() {
  const { user, completeOnboarding } = useAuth()
  const [step, setStep] = useState(0)
  const [accepted, setAccepted] = useState(false)
  const [personality, setPersonality] = useState(user?.personality ?? 'balanced')
  const [personalization, setPersonalization] = useState(user?.personalization_enabled ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Seconds remaining before the current step may be advanced. */
  const [secondsLeft, setSecondsLeft] = useState(ONBOARDING_STEP_SECONDS)
  /** Wall-clock time the current step was entered. A ref so the interval never
   *  needs to be recreated on every tick. */
  const enteredAt = useRef(Date.now())

  // Reset the dwell timer whenever the step changes (including going Back).
  useEffect(() => {
    enteredAt.current = Date.now()
    setSecondsLeft(ONBOARDING_STEP_SECONDS)
    const tick = () => {
      const elapsed = Math.floor((Date.now() - enteredAt.current) / 1000)
      setSecondsLeft(Math.max(0, ONBOARDING_STEP_SECONDS - elapsed))
    }
    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [step])

  const dwellComplete = secondsLeft === 0
  const canAdvance = dwellComplete && (step === 0 ? accepted : true)
  const isLast = step === STEPS.length - 1

  const finish = async () => {
    if (!dwellComplete) return
    setBusy(true)
    setError(null)
    try {
      await completeOnboarding(personality, personalization)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to finish onboarding')
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-full items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-2xl border border-surface-3 bg-surface-1 p-6 shadow-xl">
        <div className="flex items-center gap-2.5">
          <SingAIMark size={28} variant="idle" />
          <div>
            <div className="text-base font-semibold text-ink-900">Welcome to Sing AI</div>
            <div className="text-[11px] text-ink-400">
              Step {step + 1} of {STEPS.length} · {STEPS[step]}
            </div>
          </div>
        </div>

        <div className="mt-4 flex gap-1" aria-hidden>
          {STEPS.map((s, i) => (
            <div
              key={s}
              className={`h-1 flex-1 rounded-full ${i <= step ? 'bg-brand-500' : 'bg-surface-3'}`}
            />
          ))}
        </div>

        <div className="mt-5 min-h-[15rem] text-sm text-ink-700">
          {step === 0 && (
            <div className="space-y-3">
              <p className="font-medium text-ink-900">Before you start</p>
              <p>
                Sing AI is a private assistant. To use it you need to accept our{' '}
                {/* These are IN-APP hash routes: they must NOT carry target="_blank".
                    The Tauri opener plugin's injected script intercepts target=_blank
                    anchors and resolves the hash against the webview origin, opening
                    `http://tauri.localhost/#/terms` in the system browser — a page
                    that cannot load. Plain hash links route inside the app. */}
                <a href="#/terms" className="text-brand-600 hover:underline">
                  Terms of Service
                </a>{' '}
                and{' '}
                <a href="#/privacy" className="text-brand-600 hover:underline">
                  Privacy Policy
                </a>
                .
              </p>
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-surface-3 bg-surface-0 p-3">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>
                  I have read and agree to the Terms of Service and Privacy Policy.
                </span>
              </label>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <p className="font-medium text-ink-900">How Sing AI works</p>
              <ul className="space-y-2">
                <li className="flex gap-2">
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-brand-500" />
                  <span>
                    <strong className="text-ink-900">Your chats live on this device.</strong>{' '}
                    Conversations, messages and images are stored in your browser, not on our
                    servers.
                  </span>
                </li>
                <li className="flex gap-2">
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-brand-500" />
                  <span>
                    <strong className="text-ink-900">Only the current turn is sent.</strong> To
                    generate a reply, the relevant part of the conversation is sent to the model
                    provider for that request. Nothing is stored there.
                  </span>
                </li>
                <li className="flex gap-2">
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-brand-500" />
                  <span>
                    <strong className="text-ink-900">You control your data.</strong> Clearing your
                    browser storage removes your chats permanently.
                  </span>
                </li>
              </ul>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <p className="font-medium text-ink-900">Choose a personality</p>
              <p className="text-[12px] text-ink-400">
                This sets the assistant's tone. You can change it any time in Settings.
              </p>
              <div className="space-y-1">
                {PERSONALITY_OPTIONS.map((o) => (
                  <label
                    key={o.value}
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                      personality === o.value
                        ? 'border-brand-500 bg-brand-500/5'
                        : 'border-surface-3 hover:bg-surface-2'
                    }`}
                  >
                    <input
                      type="radio"
                      name="onboarding-personality"
                      className="mt-1"
                      checked={personality === o.value}
                      onChange={() => setPersonality(o.value)}
                    />
                    <span>
                      <span className="text-ink-900">{o.label}</span>
                      <span className="block text-[11px] text-ink-400">{o.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <p className="font-medium text-ink-900">Personalization</p>
              <p>
                Personalization lets the assistant know your name and use memory you save, so
                replies feel less repetitive.
              </p>
              <div className="space-y-1">
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                    personalization ? 'border-brand-500 bg-brand-500/5' : 'border-surface-3'
                  }`}
                >
                  <input
                    type="radio"
                    name="onboarding-personalization"
                    className="mt-1"
                    checked={personalization}
                    onChange={() => setPersonalization(true)}
                  />
                  <span>
                    <span className="text-ink-900">On</span>
                    <span className="block text-[11px] text-ink-400">
                      The assistant may use your name and saved memory.
                    </span>
                  </span>
                </label>
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                    !personalization ? 'border-brand-500 bg-brand-500/5' : 'border-surface-3'
                  }`}
                >
                  <input
                    type="radio"
                    name="onboarding-personalization"
                    className="mt-1"
                    checked={!personalization}
                    onChange={() => setPersonalization(false)}
                  />
                  <span>
                    <span className="text-ink-900">Off</span>
                    <span className="block text-[11px] text-ink-400">
                      The assistant never sees your name or saved memory.
                    </span>
                  </span>
                </label>
              </div>
            </div>
          )}
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        <div className="mt-5 flex items-center justify-between">
          <button
            onClick={() => setStep((s) => Math.max(0, s - 1))}
            disabled={step === 0 || busy}
            className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-ink-600 hover:bg-surface-2 disabled:opacity-40"
          >
            <ChevronLeft size={15} /> Back
          </button>
          <div className="flex items-center gap-3">
            {!dwellComplete && (
              <span
                role="status"
                aria-live="polite"
                className="text-[11px] text-ink-400"
                data-testid="onboarding-dwell"
              >
                Read for {secondsLeft}s
              </span>
            )}
            {isLast ? (
              <button
                onClick={() => void finish()}
                disabled={busy || !dwellComplete}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-60"
              >
                {busy ? 'Finishing…' : 'Finish setup'} <Check size={15} />
              </button>
            ) : (
              <button
                onClick={() => setStep((s) => s + 1)}
                disabled={!canAdvance}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
              >
                Continue <ChevronRight size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
