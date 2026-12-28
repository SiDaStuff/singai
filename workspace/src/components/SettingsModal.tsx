import { AppLink } from './AppLink'
import { navigate } from '../lib/navigation'
import { useEffect, useRef, useState } from 'react'
import { Bug, Check, ChevronRight, Cpu, Database, Download, Gauge, Palette, Shield, User, X } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { useTheme, type ThemeMode } from '../lib/theme'
import { setDevMode, notifyDevMode, useDevMode } from '../lib/devMode'
import { haptic } from '../lib/haptics'
import { useChatUi, setChatUi, type ChatUiPreferences } from '../lib/chatUi'
import { LocalStoragePane } from './LocalStoragePane'
import { UsageSection } from './UsageSection'
import { SavedMemories } from './SavedMemories'
import { readAssistantSetup, persistAssistantSetup, ACCENT_COLORS, type AssistantSetup } from '../lib/assistantSetup'
import { setSettings } from '../lib/storage/settings'
import { McpSettings } from './McpSettings'
import { isDesktop } from '../lib/workspaceBridge'
import { UpdateDetails, type InstallGuard } from './UpdateBanner'
import { updates, useUpdates } from '../lib/updateCheck'

/** Common languages for the "assistant always replies in this language" setting. */
const LANGUAGE_OPTIONS: { value: string; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Español (Spanish)' },
  { value: 'fr', label: 'Français (French)' },
  { value: 'de', label: 'Deutsch (German)' },
  { value: 'pt', label: 'Português (Portuguese)' },
  { value: 'it', label: 'Italiano (Italian)' },
  { value: 'nl', label: 'Nederlands (Dutch)' },
  { value: 'ru', label: 'Русский (Russian)' },
  { value: 'pl', label: 'Polski (Polish)' },
  { value: 'tr', label: 'Türkçe (Turkish)' },
  { value: 'ar', label: 'العربية (Arabic)' },
  { value: 'hi', label: 'हिन्दी (Hindi)' },
  { value: 'bn', label: 'বাংলা (Bengali)' },
  { value: 'ur', label: 'اردو (Urdu)' },
  { value: 'zh-Hans', label: '中文（简体）(Chinese Simplified)' },
  { value: 'zh-Hant', label: '中文（繁體）(Chinese Traditional)' },
  { value: 'ja', label: '日本語 (Japanese)' },
  { value: 'ko', label: '한국어 (Korean)' },
  { value: 'vi', label: 'Tiếng Việt (Vietnamese)' },
  { value: 'th', label: 'ไทย (Thai)' },
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'he', label: 'עברית (Hebrew)' },
  { value: 'fa', label: 'فارسی (Persian)' },
  { value: 'sw', label: 'Kiswahili (Swahili)' },
]

const THEME_OPTIONS: { value: ThemeMode; label: string; hint: string }[] = [
  { value: 'light', label: 'Light', hint: 'Always light' },
  { value: 'dark', label: 'Dark', hint: 'Always dark' },
  { value: 'system', label: 'Match system', hint: 'Follow your device' },
]

/** Sections for the left nav (full-overlay settings, ChatGPT-style). */
const SECTIONS = [
  { id: 'account', label: 'Profile', icon: User },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'chat', label: 'Chat', icon: Gauge },
  { id: 'assistant', label: 'Assistant', icon: Cpu },
  { id: 'privacy', label: 'Privacy & data', icon: Shield },
  { id: 'usage', label: 'Credits & usage', icon: Database },
  { id: 'updates', label: 'Updates', icon: Download },
  { id: 'developer', label: 'Developer', icon: Bug },
] as const

type SectionId = (typeof SECTIONS)[number]['id']

/** A reusable labeled toggle row for a boolean preference. */
function ToggleRow({ label, hint, checked, disabled, onChange, testId }: {
  label: string, hint?: string, checked: boolean, disabled?: boolean, onChange: (v: boolean) => void, testId?: string
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-surface-2" data-testid={testId}>
      <span className="min-w-0">
        <span className="block text-sm text-ink-800">{label}</span>
        {hint && <span className="block text-xs text-ink-400">{hint}</span>}
      </span>
      <span className="relative shrink-0">
        <input type="checkbox" className="peer sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span className="block h-6 w-11 rounded-full bg-surface-3 transition-colors peer-checked:bg-brand-600 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-brand-400 peer-disabled:opacity-50" />
        <span className="absolute left-1 top-1 block h-4 w-4 rounded-full bg-white shadow transition-transform peer-checked:translate-x-5" />
      </span>
    </label>
  )
}

export function SettingsModal({
  onClose,
  updateGuard,
  openUpdates,
  onLocalDataCleared,
  beforeClear,
  onSaveRequired,
}: {
  onClose: () => void
  updateGuard?: InstallGuard
  openUpdates?: boolean
  beforeClear?: () => void | Promise<void>
  onLocalDataCleared?: () => void | Promise<void>
  onSaveRequired?: () => void
}) {
  const { user, updateUsername, updateProfile } = useAuth()
  const dialog = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialog.current?.querySelector('button')?.focus()
    return () => previous?.focus()
  }, [])
  const { mode, setMode } = useTheme()
  const [section, setSection] = useState<SectionId>(openUpdates && updateGuard ? 'updates' : 'account')
  const sections = updateGuard ? SECTIONS : SECTIONS.filter(s => s.id !== 'updates')

  const [username, setUsername] = useState(user?.username ?? '')
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [usernameBusy, setUsernameBusy] = useState(false)
  const [usernameSaved, setUsernameSaved] = useState(false)

  const [name, setName] = useState(user?.name ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  const [nameBusy, setNameBusy] = useState(false)
  const [nameSaved, setNameSaved] = useState(false)

  const [prefsBusy, setPrefsBusy] = useState(false)
  const [prefsError, setPrefsError] = useState<string | null>(null)
  const [assistantSetup, setAssistantSetup] = useState<AssistantSetup>(readAssistantSetup)
  const [assistantSetupError, setAssistantSetupError] = useState<string | null>(null)
  const [assistantSetupSaved, setAssistantSetupSaved] = useState(false)
  const assistantSettingsQueue = useRef<Promise<void>>(Promise.resolve())

  const devMode = useDevMode()
  const chatUi = useChatUi()

  async function handleUsernameSubmit(e: React.FormEvent) {
    e.preventDefault()
    const value = username.trim()
    if (!value) { setUsernameError('Username is required'); return }
    if (value.length > 32) { setUsernameError('Username must be 32 characters or fewer'); return }
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) { setUsernameError('Username may only contain letters, numbers, underscores, hyphens, and dots'); return }
    setUsernameBusy(true); setUsernameError(null); setUsernameSaved(false)
    try { await updateUsername(value); setUsernameSaved(true) }
    catch (err) { setUsernameError(err instanceof Error ? err.message : 'Unable to change username') }
    finally { setUsernameBusy(false) }
  }

  async function handleNameSubmit(e: React.FormEvent) {
    e.preventDefault()
    const value = name.trim()
    if (!value) { setNameError('Name is required'); return }
    if (value.length > 64) { setNameError('Name must be 64 characters or fewer'); return }
    setNameBusy(true); setNameError(null); setNameSaved(false)
    try { await updateProfile({ name: value }); setNameSaved(true) }
    catch (err) { setNameError(err instanceof Error ? err.message : 'Unable to change name') }
    finally { setNameBusy(false) }
  }

  async function savePreference(patch: { personalization_enabled?: boolean; preferred_language?: string }) {
    setPrefsBusy(true); setPrefsError(null)
    try { await updateProfile(patch) }
    catch (err) { setPrefsError(err instanceof Error ? err.message : 'Unable to save preference') }
    finally { setPrefsBusy(false) }
  }

  function updateAssistantSetup(patch: Partial<AssistantSetup>) {
    const next = { ...assistantSetup, ...patch }
    setAssistantSetup(next)
    setAssistantSetupError(null)
    setAssistantSetupSaved(false)
    try {
      persistAssistantSetup(next)
    } catch (err) {
      setAssistantSetupError(err instanceof Error ? err.message : 'Unable to save assistant settings in this browser.')
      return
    }
    const save = assistantSettingsQueue.current.then(() => setSettings(String(user?.id ?? 'guest'), {
      assistantName: next.name.trim() || 'Sing',
      accentColor: next.accentColor,
    }))
    assistantSettingsQueue.current = save.then(() => undefined, () => undefined)
    void save.then(() => setAssistantSetupSaved(true)).catch((err) => {
      setAssistantSetupError(err instanceof Error ? err.message : 'Unable to save assistant settings.')
    })
  }

  function setUi(patch: Partial<ChatUiPreferences>) { setChatUi(patch) }

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      className="safe-overlay fixed inset-0 z-50 flex flex-col bg-surface-0"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.defaultPrevented) return
        if (event.key === 'Escape') onClose()
        if (event.key !== 'Tab') return
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled, textarea:enabled, select:enabled, [tabindex="0"]')).filter((element) => element.getClientRects().length)
        const first = controls[0]
        const last = controls.at(-1)
        if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus() }
      }}
    >
      {/* Top bar */}
      <header className="flex shrink-0 items-center justify-between border-b border-surface-3 px-4 py-2">
        <div className="flex items-center gap-2 text-base font-semibold text-ink-900">
          <span className="rounded-lg bg-brand-600/10 p-1.5 text-brand-600"><Gauge size={18} /></span>
          Settings
        </div>
        <button onClick={onClose} aria-label="Close settings" className="flex h-10 w-10 items-center justify-center rounded-xl text-ink-400 hover:bg-surface-2" data-testid="settings-close">
          <X size={20} />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        {/* Left nav — desktop only */}
        <nav className="hidden w-60 shrink-0 overflow-y-auto border-r border-surface-3 py-3 pr-2 pl-3 sm:block" aria-label="Settings sections">
          {sections.map((s) => {
            const Icon = s.icon
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setSection(s.id)}
                aria-current={section === s.id ? 'page' : undefined}
                className={`mb-0.5 flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                  section === s.id ? 'bg-brand-600/10 font-medium text-brand-700' : 'text-ink-600 hover:bg-surface-2 hover:text-ink-900'
                }`}
              >
                <Icon size={16} className="shrink-0" />
                <span className="flex-1">{s.label}</span>
                {section === s.id && <ChevronRight size={14} className="shrink-0 text-brand-500" />}
              </button>
            )
          })}
        </nav>

        {/* Mobile section tabs — full-width horizontal scroller above content */}
        <div className="flex shrink-0 overflow-x-auto border-b border-surface-3 bg-surface-1 sm:hidden">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={section === s.id ? 'page' : undefined}
              ref={element => { if (openUpdates && section === s.id) element?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' }) }}
              onClick={() => setSection(s.id)}
              className={`shrink-0 px-3 py-2 text-xs ${section === s.id ? 'border-b-2 border-brand-600 font-medium text-brand-700' : 'text-ink-500'}`}
            >
              {s.label}
            </button>
          ))}
        </div>

        {/* Content */}
        <main className="min-w-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto max-w-2xl px-4 py-6 sm:px-6">
            {section === 'account' && (
              <section className="space-y-6">
                {user?.role === 'guest' ? (
                  <>
                    <SectionHeading title="Your assistant" hint="Your setup and chats are kept in this browser." />
                    <div className="rounded-2xl border border-surface-3 bg-surface-0 p-4">
                      <div className="text-sm font-semibold text-ink-900">{readAssistantSetup().name}</div>
                      <p className="mt-1 text-xs text-ink-500">An account secures your identity; chats stay in this browser.</p>
                      <button
                        type="button"
                        onClick={() => onSaveRequired ? onSaveRequired() : navigate('/save')}
                        className="mt-3 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-500"
                      >
                        Save my assistant
                      </button>
                    </div>
                  </>
                ) : (
                <>
                <SectionHeading title="Profile" hint="How your account appears to the assistant and other people." />
                <div className="space-y-3">
                  <Field label="Email">
                    <div className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-ink-700">{user?.email}</div>
                  </Field>
                  <form onSubmit={handleNameSubmit} className="space-y-2">
                    <Field label="Name (how the assistant addresses you)">
                      <div className="flex gap-2">
                        <input id="settings-name" type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="Your name"
                          className="flex-1 rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-sm text-ink-900 outline-none focus:border-brand-500" />
                        <button type="submit" disabled={nameBusy}
                          className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60">
                          {nameBusy ? 'Saving…' : 'Save'}
                        </button>
                      </div>
                      {nameSaved && <span className="text-xs text-emerald-600 dark:text-emerald-400">Name updated.</span>}
                      {nameError && <span className="text-xs text-red-600 dark:text-red-400">{nameError}</span>}
                    </Field>
                  </form>
                  <form onSubmit={handleUsernameSubmit} className="space-y-2">
                    <Field label="Username (unique handle)">
                      <div className="flex gap-2">
                        <input id="settings-username" type="text" value={username} onChange={(e) => setUsername(e.target.value)} maxLength={32} placeholder="Username" className="flex-1 rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-sm text-ink-900 outline-none focus:border-brand-500" />
                        <button type="submit" disabled={usernameBusy} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60">{usernameBusy ? 'Saving…' : 'Change'}</button>
                      </div>
                      {usernameSaved && <span className="text-xs text-emerald-600 dark:text-emerald-400">Username updated.</span>}
                      {usernameError && <span className="text-xs text-red-600 dark:text-red-400">{usernameError}</span>}
                    </Field>
                  </form>
                  <div className="rounded-lg bg-surface-2/60 px-3 py-2 text-xs text-ink-400">
                    Role: <span className="capitalize text-ink-600">{user?.role}</span> · {user?.email_verified ? 'Email verified' : 'Email not verified'}
                  </div>
                </div>
                </>
                )}
              </section>
            )}

            {section === 'appearance' && (
              <section className="space-y-6">
                <SectionHeading title="Appearance" hint="Theme and how your chat looks." />

                <div>
                  <h4 className="mb-2 text-sm font-semibold text-ink-800">Theme</h4>
                  <div className="grid gap-2 sm:grid-cols-3">
                    {THEME_OPTIONS.map((t) => (
                      <button key={t.value} type="button" onClick={() => setMode(t.value)}
                        className={`flex items-center justify-between rounded-xl border px-3 py-3 text-left transition-colors ${mode === t.value ? 'border-brand-500 bg-brand-600/5' : 'border-surface-3 hover:bg-surface-2'}`}>
                        <span>
                          <span className="block text-sm font-medium text-ink-800">{t.label}</span>
                          <span className="block text-[11px] text-ink-400">{t.hint}</span>
                        </span>
                        {mode === t.value && <Check size={16} className="text-brand-500" />}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="mb-2 text-sm font-semibold text-ink-800">Accent color</h4>
                  <div className="flex gap-3">
                    {ACCENT_COLORS.map((color) => <button key={color.value} type="button" aria-label={color.name + ' accent'} aria-pressed={assistantSetup.accentColor === color.value} onClick={() => updateAssistantSetup({ accentColor: color.value })}
                      className={'flex h-10 w-10 items-center justify-center rounded-full border-2 ' + (assistantSetup.accentColor === color.value ? 'border-ink-900' : 'border-transparent')} style={{ backgroundColor: color.value }}>
                      {assistantSetup.accentColor === color.value && <Check size={18} className="text-white" />}
                    </button>)}
                  </div>
                </div>

                <div>
                  <h4 className="mb-1 text-sm font-semibold text-ink-800">Messages</h4>
                  <div className="divide-y divide-surface-2">
                    <ToggleRow testId="set-larger-text" label="Larger text" hint="Increase message and reply font size." checked={chatUi.largerText} onChange={(v) => setUi({ largerText: v })} />
                    <ToggleRow testId="set-dark-code" label="Dark code blocks" hint="Always give code a dark background." checked={chatUi.darkCodeBlocks} onChange={(v) => setUi({ darkCodeBlocks: v })} />
                    <ToggleRow testId="set-message-sep" label="Message separators" hint="Draw a subtle divider between responses." checked={chatUi.messageSeparators} onChange={(v) => setUi({ messageSeparators: v })} />
                    <ToggleRow testId="set-align-user-right" label="Right-align my messages" hint="Place your messages on the right." checked={chatUi.alignUserRight} onChange={(v) => setUi({ alignUserRight: v })} />
                  </div>
                </div>

                <div>
                  <h4 className="mb-1 text-sm font-semibold text-ink-800">Comfort</h4>
                  <div className="divide-y divide-surface-2">
                    <ToggleRow testId="set-focus" label="Focus view" hint="Hide completed activity and collapse Workspace. Errors and live work remain visible." checked={chatUi.focusMode} onChange={(v) => setUi({ focusMode: v })} />
                    <ToggleRow testId="set-compact" label="Compact messages" hint="Tighter spacing between messages." checked={chatUi.compactMode} onChange={(v) => setUi({ compactMode: v })} />
                    <ToggleRow testId="set-show-avatar" label="Assistant avatar" hint="Show the Sing AI mark next to responses." checked={chatUi.showAvatar} onChange={(v) => setUi({ showAvatar: v })} />
                    <ToggleRow testId="set-haptics" label="Haptic feedback" hint="Feel taps and response alerts on supported devices." checked={chatUi.haptics} onChange={(v) => { setUi({ haptics: v }); if (v) haptic('tap') }} />
                    <ToggleRow testId="set-reduce-motion" label="Reduce motion" hint="Turn off pulses and transitions." checked={chatUi.reduceMotion} onChange={(v) => setUi({ reduceMotion: v })} />
                  </div>
                </div>
              </section>
            )}

            {section === 'chat' && (
              <section className="space-y-6">
                <SectionHeading title="Chat" hint="How typing, sending, and long conversations behave." />
                <div className="divide-y divide-surface-2">
                  <ToggleRow testId="set-timestamps" label="Message timestamps" hint="Show when each message was sent." checked={chatUi.showTimestamps} onChange={(v) => setUi({ showTimestamps: v })} />
                  <ToggleRow testId="set-enter-send" label="Enter to send" hint="Enter sends; Shift+Enter inserts a newline." checked={chatUi.enterToSend} onChange={(v) => setUi({ enterToSend: v })} />
                  <ToggleRow testId="set-typing-indicator" label="Show typing indicator" hint="Display a live indicator while generating." checked={chatUi.showTypingIndicator} onChange={(v) => setUi({ showTypingIndicator: v })} />
                  <ToggleRow testId="set-generation-speed" label="Show generation speed" hint="Show output tokens per second for the last measured model pass, including startup time." checked={chatUi.showGenerationSpeed} onChange={(v) => setUi({ showGenerationSpeed: v })} />
                  <ToggleRow testId="set-auto-thinking" label="Expand live thinking summaries" hint="Show more detail below the current topic while thinking. Finished steps fold automatically." checked={chatUi.autoOpenThinking} onChange={(v) => setUi({ autoOpenThinking: v })} />
                  <ToggleRow testId="set-collapse-long" label="Collapse long responses" hint="Shorten very long replies with a Show more control." checked={chatUi.collapseLongResponses} onChange={(v) => setUi({ collapseLongResponses: v })} />
                  <ToggleRow testId="set-queue-busy" label="Queue while generating" hint="Send to queue a follow-up. Steer stops the current reply and sends your direction first." checked={chatUi.queueWhileBusy} onChange={(v) => setUi({ queueWhileBusy: v })} />
                  <ToggleRow testId="set-continuation-nudges" label="Continue suggestions" hint="Offer unfinished work when you return during morning, lunch, or evening. At most once a day, on this device." checked={chatUi.continuationNudges} onChange={(v) => setUi({ continuationNudges: v })} />
                  <ToggleRow testId="set-open-new" label="Open a new chat on start" hint="Begin with a fresh conversation instead of the last one." checked={chatUi.openNewChatOnStart} onChange={(v) => setUi({ openNewChatOnStart: v })} />
                </div>
              </section>
            )}

            {section === 'assistant' && (
              <section className="space-y-6">
                <SectionHeading title="Assistant" hint="Replies adapt to your question and how you’re feeling." />
                <div className="space-y-4 rounded-2xl border border-surface-3 bg-surface-0 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="text-sm font-medium text-ink-800">Chat setup</h4>
                      <p className="mt-1 text-xs text-ink-500">Change your assistant’s name, appearance and personalization.</p>
                    </div>
                    <AppLink href="/starting?from=settings" onClick={onClose} className="shrink-0 rounded-lg border border-surface-3 px-3 py-2 text-sm hover:bg-surface-2">Open setup</AppLink>
                  </div>
                  {assistantSetupSaved && <p role="status" className="text-xs text-emerald-600">Assistant settings saved.</p>}
                  {assistantSetupError && <p role="alert" className="text-xs text-red-600">{assistantSetupError}</p>}
                </div>

                <div>
                  <h4 className="mb-1 text-sm font-semibold text-ink-800">Language</h4>
                  <p className="mb-2 text-xs text-ink-400">The assistant always replies in this language and never switches.</p>
                  <select value={user?.preferred_language ?? 'en'} disabled={prefsBusy} onChange={(e) => void savePreference({ preferred_language: e.target.value })}
                    className="w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-sm text-ink-900 outline-none focus:border-brand-500">
                    {LANGUAGE_OPTIONS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
                  </select>
                </div>

                {prefsError && <div className="text-xs text-red-600 dark:text-red-400">{prefsError}</div>}
              </section>
            )}

            {section === 'privacy' && (
              <section className="space-y-6">
                <SectionHeading title="Privacy & data" hint="What Sing AI can use, and what stays on this device." />

                <div className="divide-y divide-surface-2">
                  <ToggleRow testId="set-personalization" label="Personalization" hint="Use your name, save useful preferences automatically and include saved memories in future chats. Turn off to pause all three."
                    checked={!!user?.personalization_enabled} disabled={prefsBusy} onChange={(v) => void savePreference({ personalization_enabled: v })} />
                </div>

                {prefsError && <p role="alert" className="text-xs text-red-600">{prefsError}</p>}
                <p className="text-xs leading-relaxed text-ink-500">Auto Fast can use a short excerpt of a completed exchange to name the chat and, when enabled, update memories. These requests count toward usage limits.</p>
                {user && <SavedMemories key={user.id} accountId={String(user.id)} />}
                <div>
                  <h4 className="mb-2 text-sm font-semibold text-ink-800">Local storage</h4>
                  <LocalStoragePane accountId={user?.id != null ? String(user.id) : ''} beforeClear={beforeClear} onClearAll={onLocalDataCleared} onSaveRequired={user?.role === 'guest' ? onSaveRequired : undefined} />
                </div>
              </section>
            )}

            {section === 'usage' && (
              <section className="space-y-6">
                <SectionHeading title="Credits & usage" hint="Your account balance and where it goes." />
                <div className="rounded-xl border border-surface-3 p-4"><UsageSection /></div>
              </section>
            )}

            {section === 'updates' && updateGuard && <UpdateSettings guard={updateGuard} />}

            {section === 'developer' && (
              <section className="space-y-6">
                <SectionHeading title="Developer" hint="Diagnostics and local server connections." />
                <div className="divide-y divide-surface-2">
                  <ToggleRow testId="set-devmode" label="Developer mode" hint="Show per-response debug stats (latency, tokens/s, why it ended)."
                    checked={devMode} onChange={(v) => { setDevMode(v); notifyDevMode() }} />
                </div>
                {isDesktop() && <div className="border-t border-surface-3 pt-4"><McpSettings /></div>}
              </section>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}

function UpdateSettings({ guard }: { guard: InstallGuard }) {
  const state = useUpdates()
  return (
    <section className="space-y-6">
      <SectionHeading title="Updates" hint="Choose how this device receives new versions of Workspace." />
      <UpdateDetails guard={guard} state={state} />
      <div className="divide-y divide-surface-2">
        <ToggleRow label="Automatic updates" checked={state.automatic} disabled={updates.working}
          hint="Check on launch and every 12 hours. Download supported updates in the background and ask before installing."
          onChange={value => updates.configure({ automatic: value })} />
        <label className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
          <span className="min-w-40 flex-1 text-sm text-ink-800">Release channel
            <span className="block text-xs text-ink-500">Beta versions may have bugs. Switching to stable won’t downgrade your installed version.</span>
          </span>
          <select aria-label="Release channel" value={state.channel} disabled={updates.working}
            onChange={event => updates.configure({ channel: event.target.value === 'beta' ? 'beta' : 'stable' })}
            className="rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-sm text-ink-800 disabled:opacity-50">
            <option value="stable">Stable</option><option value="beta">Beta</option>
          </select>
        </label>
      </div>
    </section>
  )
}

function SectionHeading({ title, hint }: { title: string; hint: string }) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-ink-900">{title}</h2>
      <p className="mt-0.5 text-xs text-ink-400">{hint}</p>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium text-ink-500">{label}</span>
      {children}
    </label>
  )
}
