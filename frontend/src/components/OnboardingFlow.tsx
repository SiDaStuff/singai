import { useEffect, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ShieldCheck } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { setSettings } from '../lib/storage/settings'
import { readAssistantSetup, persistAssistantSetup, ACCENT_COLORS, USE_CASES, type AssistantSetup } from '../lib/assistantSetup'
import { PERSONALITY_OPTIONS } from '../lib/personalities'
import { RecoveryNotice } from './RecoveryNotice'
import { SingAIMark } from './SingAILogo'

const DEMO_PROMPTS = [
  'What can you do?',
  'Help me plan my day',
  'Explain quantum computing simply',
] as const

const DEMO_ANSWERS: Record<(typeof DEMO_PROMPTS)[number], string> = {
  'What can you do?': 'I can help you think through questions, plan projects, write, and work with code or files. Tell me what you are trying to do and we can take it one step at a time.',
  'Help me plan my day': 'Let’s make a plan that feels doable. Start with your one must-do, then we’ll fit in a couple of focused blocks and leave room for breaks.',
  'Explain quantum computing simply': 'A regular bit is like a switch that is either off or on. A quantum bit can behave like a mix of both until measured, which lets quantum computers approach some problems in a very different way.',
}

const PERSONALITY_REPLIES: Record<string, string> = {
  balanced: 'Let’s make this manageable. Pick the three topics that feel least familiar, then work through them in focused 25-minute blocks with short breaks. I can help you build a plan for tonight.',
  concise: 'Focus on your three weakest topics first. Study in 25-minute blocks, take short breaks, and get enough sleep. Send me the subject and I’ll make a quick plan.',
  friendly: 'You’ve got this — and you don’t have to tackle everything at once. Let’s pick the trickiest topics, make a few short study blocks, and leave time to rest. What subject is the exam?',
  professional: 'Prioritize the topics with the highest exam weight and lowest confidence. Use timed practice questions to identify gaps, review those areas, and protect time for sleep. Which subject are you preparing for?',
  creative: 'Let’s turn the exam into a series of small wins: one topic, one focused sprint, one satisfying checkmark. We’ll save your toughest subject for when your brain is freshest and keep a little energy in reserve.',
}

const PROGRESS = [12, 25, 60, 100]

function useTypingReveal(text: string, active: boolean) {
  const [visible, setVisible] = useState('')
  const [typing, setTyping] = useState(false)

  useEffect(() => {
    setVisible('')
    if (!active || !text) { setTyping(false); return }
    setTyping(true)
    let index = 0
    let timer: number | undefined
    const start = window.setTimeout(() => {
      timer = window.setInterval(() => {
        index = Math.min(text.length, index + Math.max(2, Math.ceil(text.length / 95)))
        setVisible(text.slice(0, index))
        if (index >= text.length) { window.clearInterval(timer); setTyping(false) }
      }, 18)
    }, 220)
    return () => { window.clearTimeout(start); if (timer !== undefined) window.clearInterval(timer) }
  }, [active, text])

  return { visible, typing }
}

function Progress({ value, label }: { value: number; label: string }) {
  return (
    <div className="mt-6">
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-label={label}
        className="h-2 overflow-hidden rounded-full bg-surface-3"
      >
        <div className="h-full rounded-full bg-brand-600" style={{ width: `${value}%`, transition: 'width 400ms ease-out' }} />
      </div>
      <div className="mt-2 text-xs font-medium text-ink-500">{label}</div>
    </div>
  )
}

export function OnboardingFlow({ authLoading = false }: { authLoading?: boolean }) {
  const { createGuestSession, user } = useAuth()
  const [step, setStep] = useState(0)
  const [setup, setSetup] = useState<AssistantSetup>(readAssistantSetup)
  const [prompt, setPrompt] = useState<(typeof DEMO_PROMPTS)[number] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const demo = useTypingReveal(prompt ? DEMO_ANSWERS[prompt] : '', Boolean(prompt))
  const preview = useTypingReveal(PERSONALITY_REPLIES[setup.personality] ?? PERSONALITY_REPLIES.balanced, step === 1)

  function updateSetup(patch: Partial<AssistantSetup>) {
    const next = { ...setup, ...patch }
    setSetup(next)
    setError(null)
    try {
      persistAssistantSetup(next)
    } catch {
      setError('Your browser could not save this setup. Check that browser storage is available and try again.')
    }
  }

  async function startChat(quickStart = false) {
    if (busy || authLoading) return
    setBusy(true)
    setError(null)
    try {
      window.location.hash = '#/starting'
      const guest = await createGuestSession(setup.personality)
      await setSettings(String(guest.id), {
        assistantName: setup.name.trim() || 'Sing',
        assistantPersonality: setup.personality,
        accentColor: setup.accentColor,
        useCase: setup.useCase,
      })
      const assistantName = setup.name.trim() || 'Sing'
      const displayName = user?.name?.trim()
      const welcome = 'Introduce yourself as ' + assistantName + '. This assistant is for ' + setup.useCase.toLowerCase() + ', and your tone should be ' + setup.personality + '. Say hello' + (displayName ? ' to ' + displayName : '') + ' and offer one useful next step. Do not call me Guest.'
      window.location.hash = quickStart ? '#/chat' : '#/chat?prompt=' + encodeURIComponent(welcome) + '&onboarding=1'
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to start your chat')
      setBusy(false)
    }
  }

  const progress = PROGRESS[step]
  const progressLabel =
    step === 1
      ? 'Setup 25% — your assistant is taking shape.'
      : step === 3
        ? 'Setup 100% — you built this.'
        : `Setup ${progress}% — your assistant is taking shape.`

  return (
    <div className="flex min-h-full items-center justify-center bg-surface-0 px-4 py-8">
      <main className="w-full max-w-xl rounded-3xl border border-surface-3 bg-surface-1 p-6 shadow-xl sm:p-8">
        <header className="flex items-center gap-3">
          <SingAIMark size={38} variant="idle" />
          <div>
            <div className="text-base font-semibold text-ink-900">Sing AI</div>
            <div className="text-xs text-ink-400">Your assistant, built your way</div>
          </div>
          <a href="#/login" className="ml-auto rounded-xl border border-surface-3 px-4 py-2 text-sm font-medium text-ink-700 hover:bg-surface-2">Sign in</a>
        </header>

        <Progress value={progress} label={progressLabel} />

        <section className="mt-7">
          {step === 0 && (
            <div>
              <h1 className="text-2xl font-semibold tracking-tight text-ink-900">Meet your new thinking partner.</h1>
              <p className="mt-2 text-sm leading-relaxed text-ink-500">Ask anything, make a plan, or get unstuck. Start with 5 guest credits; no account needed to try it.</p>
              <div className="mt-6 rounded-2xl border border-surface-3 bg-surface-0 p-4">
                <div className="mb-3 text-xs font-semibold uppercase tracking-wide text-ink-400">Try a quick question</div>
                <div className="flex flex-wrap gap-2">
                  {DEMO_PROMPTS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      aria-pressed={prompt === suggestion}
                      onClick={() => setPrompt(suggestion)}
                      className={`rounded-full border px-3 py-2 text-xs transition-colors ${
                        prompt === suggestion
                          ? 'border-brand-500 bg-brand-500/10 text-brand-700'
                          : 'border-surface-3 text-ink-600 hover:border-brand-400'
                      }`}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
                {prompt && (
                  <div className="mt-4 space-y-3">
                    <div className="ml-auto max-w-[88%] rounded-2xl rounded-br-sm bg-brand-600 px-4 py-3 text-sm text-white">{prompt}</div>
                    <div className="max-w-[92%] rounded-2xl rounded-bl-sm bg-surface-2 px-4 py-3 text-sm leading-relaxed text-ink-700" aria-live="polite" data-testid="onboarding-demo-reply">
                      {demo.visible}{demo.typing && <span aria-label="Sing is typing" className="ml-0.5 inline-block h-4 w-1 animate-pulse rounded-full bg-brand-500 align-middle" />}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {step === 1 && (
            <div>
              <h1 className="text-2xl font-semibold text-ink-900">Choose your assistant’s personality</h1>
              <p className="mt-2 text-sm text-ink-500">Here’s how your assistant might respond to: “I have a big exam tomorrow, help!”</p>
              <div className="mt-4 min-h-28 rounded-2xl rounded-bl-sm border border-surface-3 bg-surface-0 p-4 text-sm leading-relaxed text-ink-700" aria-live="polite">
                <div className="mb-2 text-[11px] font-semibold text-ink-400">{setup.name.trim() || 'Sing'} · {PERSONALITY_OPTIONS.find((option) => option.value === setup.personality)?.label ?? 'Balanced'}</div>
                {preview.visible}{preview.typing && <span aria-label="Sing is typing" className="ml-0.5 inline-block h-4 w-1 animate-pulse rounded-full bg-brand-500 align-middle" />}
              </div>
              <div className="mt-4 grid gap-2 sm:grid-cols-2">
                {PERSONALITY_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={setup.personality === option.value}
                    onClick={() => updateSetup({ personality: option.value })}
                    className={`rounded-2xl border p-3 text-left transition-colors ${
                      setup.personality === option.value
                        ? 'border-brand-500 bg-brand-500/5'
                        : 'border-surface-3 hover:border-brand-300'
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="font-medium text-ink-900">{option.label}</span>
                      {option.value === 'balanced' && <span className="rounded-full bg-brand-500/10 px-2 py-0.5 text-[10px] font-medium text-brand-700">Most people choose Balanced</span>}
                    </span>
                    <span className="mt-1 block text-xs text-ink-500">{option.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {step === 2 && (
            <div>
              <h1 className="text-2xl font-semibold text-ink-900">Make it yours</h1>
              <p className="mt-2 text-sm text-ink-500">You’re building your assistant. Start with the details you like — you can change them later.</p>
              <label className="mt-5 block">
                <span className="mb-2 block text-sm font-medium text-ink-700">Assistant name</span>
                <input
                  aria-label="Assistant name"
                  value={setup.name}
                  maxLength={40}
                  onChange={(event) => updateSetup({ name: event.target.value })}
                  className="w-full rounded-xl border border-surface-3 bg-surface-0 px-3.5 py-2.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                />
              </label>
              <fieldset className="mt-5">
                <legend className="mb-2 text-sm font-medium text-ink-700">Accent color</legend>
                <div className="flex gap-3">
                  {ACCENT_COLORS.map((color) => (
                    <button
                      key={color.value}
                      type="button"
                      aria-label={`${color.name} accent`}
                      aria-pressed={setup.accentColor === color.value}
                      onClick={() => updateSetup({ accentColor: color.value })}
                      className={`flex h-10 w-10 items-center justify-center rounded-full border-2 ${setup.accentColor === color.value ? 'border-ink-900' : 'border-transparent'}`}
                      style={{ backgroundColor: color.value }}
                    >
                      {setup.accentColor === color.value && <Check size={18} className="text-white" />}
                    </button>
                  ))}
                </div>
              </fieldset>
              <fieldset className="mt-5">
                <legend className="mb-2 text-sm font-medium text-ink-700">What will you use it for?</legend>
                <div className="flex flex-wrap gap-2">
                  {USE_CASES.map((useCase) => (
                    <button
                      key={useCase}
                      type="button"
                      aria-pressed={setup.useCase === useCase}
                      onClick={() => updateSetup({ useCase })}
                      className={`rounded-full border px-3.5 py-2 text-sm ${
                        setup.useCase === useCase
                          ? 'border-brand-500 bg-brand-500/10 text-brand-700'
                          : 'border-surface-3 text-ink-600 hover:border-brand-400'
                      }`}
                    >
                      {useCase}
                    </button>
                  ))}
                </div>
              </fieldset>
            </div>
          )}

          {step === 3 && (
            <div>
              <div className="setup-celebrate mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-brand-600/10 text-brand-600">
                <Check size={30} />
              </div>
              <h1 className="text-2xl font-semibold text-ink-900">Meet {setup.name.trim() || 'Sing'}</h1>
              <p className="mt-2 text-sm text-ink-500">You built this. Here’s the assistant you’re about to meet.</p>
              <div className="mt-5 space-y-3 rounded-2xl border border-surface-3 bg-surface-0 p-5 text-sm">
                <div className="flex justify-between gap-4"><span className="text-ink-500">Name</span><strong className="text-ink-900">{setup.name.trim() || 'Sing'}</strong></div>
                <div className="flex justify-between gap-4"><span className="text-ink-500">Personality</span><strong className="text-ink-900">{PERSONALITY_OPTIONS.find((option) => option.value === setup.personality)?.label}</strong></div>
                <div className="flex justify-between gap-4"><span className="text-ink-500">Use case</span><strong className="text-ink-900">{setup.useCase}</strong></div>
              </div>
              <p className="mt-4 text-xs leading-relaxed text-ink-500"><ShieldCheck size={14} className="mr-1 inline text-emerald-600" />Chats and settings stay in this browser. Create an account to secure your identity; export a backup any time from Settings.</p>
            </div>
          )}
        </section>

        {step < 3 && (
          <button type="button" disabled={busy || authLoading} onClick={() => void startChat(true)} className="mt-5 w-full rounded-xl border border-surface-3 px-4 py-2.5 text-sm font-medium text-ink-700 hover:bg-surface-2 disabled:opacity-50">
            {authLoading ? 'Checking your session...' : busy ? 'Getting your chat ready...' : 'Start chatting now'}
          </button>
        )}

        {error && <div className="mt-4"><RecoveryNotice message={error} onRetry={() => void startChat()} /></div>}

        <footer className="mt-7 flex items-center justify-between">
          {step > 0 && <button
            type="button"
            onClick={() => setStep((current) => Math.max(0, current - 1))}
            disabled={step === 0 || busy}
            className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-sm text-ink-600 hover:bg-surface-2 disabled:opacity-40"
          >
            <ChevronLeft size={16} /> Back
          </button>}
          {step < 3 ? (
            <button
              type="button"
              onClick={() => setStep((current) => current + 1)}
              disabled={step === 0 && !prompt}
              className="inline-flex items-center gap-2 rounded-xl bg-brand-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-500 disabled:opacity-50"
            >
              {step === 0 ? 'Build your assistant' : 'Continue'} <ChevronRight size={16} />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void startChat()}
              disabled={busy || authLoading}
              className="inline-flex items-center gap-2 rounded-xl bg-brand-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
            >
              {authLoading ? 'Checking your session…' : busy ? 'Getting your chat ready…' : 'Start chatting'} <ChevronRight size={16} />
            </button>
          )}
        </footer>
        {step === 3 && (
          <p className="mt-4 text-center text-xs text-ink-400">An account secures your identity. You can create one any time.</p>
        )}
      </main>
    </div>
  )
}
