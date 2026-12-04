import { useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { setDevMode, notifyDevMode, useDevMode } from '../lib/devMode'
import { useChatUi, setChatUi, type ChatUiPreferences } from '../lib/chatUi'
import { LocalStoragePane } from './LocalStoragePane'
import { UsageSection } from './UsageSection'
import { PERSONALITY_OPTIONS } from '../lib/personalities'

/** Common languages for the "assistant always replies in this language" setting.
 *  The value is a short BCP-47-ish tag the backend stores + injects into the
 *  prompt. */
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

// Chat appearance toggles offered in Settings (key of ChatUiPreferences).
const CHAT_UI_OPTIONS: { key: keyof ChatUiPreferences; label: string; hint: string }[] = [
  { key: 'showTimestamps', label: 'Message timestamps', hint: 'Show when each message was sent.' },
  { key: 'compactMode', label: 'Compact messages', hint: 'Tighter spacing between messages.' },
  { key: 'showAvatar', label: 'Assistant avatar', hint: 'Show the Sing AI mark next to responses.' },
  { key: 'autoOpenThinking', label: 'Auto-open latest thinking', hint: 'Expand the newest thinking block automatically.' },
]

export function SettingsModal({
  onClose,
  onLocalDataCleared,
}: {
  onClose: () => void
  /** Called after the local storage pane finished clearing all local data, so
   *  live views (chat list, open conversation) update immediately instead of
   *  waiting for a reload. */
  onLocalDataCleared?: () => void | Promise<void>
}) {
  const { user, updateUsername, updateProfile } = useAuth()
  const { theme, toggle } = useTheme()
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
  // Reactive dev-mode + chat UI prefs: the toggle UI updates in place, so the
  // settings no longer need a close/reopen to reflect a change.
  const devMode = useDevMode()
  const chatUi = useChatUi()
  // True when the mousedown that started the current click began OUTSIDE the
  // dialog. Only then does a click on the backdrop close it — pressing inside
  // the dialog and dragging out (text selection, slider drag, …) must not.
  const backdropPress = useRef(false)

  async function handleUsernameSubmit(e: React.FormEvent) {
    e.preventDefault()
    const value = username.trim()
    if (!value) {
      setUsernameError('Username is required')
      return
    }
    if (value.length > 32) {
      setUsernameError('Username must be 32 characters or fewer')
      return
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) {
      setUsernameError('Username may only contain letters, numbers, underscores, hyphens, and dots')
      return
    }
    setUsernameBusy(true)
    setUsernameError(null)
    setUsernameSaved(false)
    try {
      await updateUsername(value)
      setUsernameSaved(true)
    } catch (err) {
      setUsernameError(err instanceof Error ? err.message : 'Unable to change username')
    } finally {
      setUsernameBusy(false)
    }
  }

  async function handleNameSubmit(e: React.FormEvent) {
    e.preventDefault()
    const value = name.trim()
    if (!value) {
      setNameError('Name is required')
      return
    }
    if (value.length > 64) {
      setNameError('Name must be 64 characters or fewer')
      return
    }
    setNameBusy(true)
    setNameError(null)
    setNameSaved(false)
    try {
      await updateProfile({ name: value })
      setNameSaved(true)
    } catch (err) {
      setNameError(err instanceof Error ? err.message : 'Unable to change name')
    } finally {
      setNameBusy(false)
    }
  }

  async function savePreference(patch: {
    personality?: string
    personalization_enabled?: boolean
    preferred_language?: string
  }) {
    setPrefsBusy(true)
    setPrefsError(null)
    try {
      await updateProfile(patch)
    } catch (err) {
      setPrefsError(err instanceof Error ? err.message : 'Unable to save preference')
    } finally {
      setPrefsBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => {
        backdropPress.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPress.current && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink-900">Settings</h2>
          <button onClick={onClose} className="rounded-lg p-1.5 text-ink-400 hover:bg-surface-2">
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 space-y-5 text-sm">
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">Account</div>
            <div className="mt-1 text-ink-900">{user?.email}</div>

            <form onSubmit={handleNameSubmit} className="mt-3 space-y-2">
              <label className="block text-xs text-ink-400" htmlFor="settings-name">
                Name (how the assistant addresses you)
              </label>
              <div className="flex gap-2">
                <input
                  id="settings-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={64}
                  placeholder="Your name"
                  className="flex-1 rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                />
                <button
                  type="submit"
                  disabled={nameBusy}
                  className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
                >
                  {nameBusy ? 'Saving…' : 'Save'}
                </button>
              </div>
              {nameSaved && (
                <div className="text-xs text-emerald-600 dark:text-emerald-400">Name updated.</div>
              )}
              {nameError && <div className="text-xs text-red-600 dark:text-red-400">{nameError}</div>}
            </form>

            <form onSubmit={handleUsernameSubmit} className="mt-3 space-y-2">
              <label className="block text-xs text-ink-400" htmlFor="settings-username">
                Username (unique handle)
              </label>
              <div className="flex gap-2">
                <input
                  id="settings-username"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  maxLength={32}
                  placeholder="Username"
                  className="flex-1 rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                />
                <button
                  type="submit"
                  disabled={usernameBusy}
                  className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
                >
                  {usernameBusy ? 'Saving…' : 'Change'}
                </button>
              </div>
              {usernameSaved && (
                <div className="text-xs text-emerald-600 dark:text-emerald-400">
                  Username updated.
                </div>
              )}
              {usernameError && (
                <div className="text-xs text-red-600 dark:text-red-400">{usernameError}</div>
              )}
            </form>

            <div className="mt-2 text-xs text-ink-400">
              Role: <span className="capitalize">{user?.role}</span> ·{' '}
              {user?.email_verified ? 'Email verified' : 'Email not verified'}
            </div>
          </div>

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">
              Agent personality
            </div>
            <div className="mt-2 space-y-1">
              {PERSONALITY_OPTIONS.map((o) => (
                <label
                  key={o.value}
                  className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-2"
                >
                  <input
                    type="radio"
                    name="personality"
                    className="mt-1"
                    checked={(user?.personality ?? 'balanced') === o.value}
                    disabled={prefsBusy}
                    onChange={() => void savePreference({ personality: o.value })}
                  />
                  <span>
                    <span className="text-ink-900">{o.label}</span>
                    <span className="block text-[11px] text-ink-400">{o.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">
              Language
            </div>
            <div className="mt-1 text-[11px] text-ink-400">
              The assistant always replies in this language and never switches.
            </div>
            <select
              value={user?.preferred_language ?? 'en'}
              disabled={prefsBusy}
              onChange={(e) => void savePreference({ preferred_language: e.target.value })}
              className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
            >
              {LANGUAGE_OPTIONS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-start justify-between gap-3">
            <div>
              <span className="text-ink-700">Personalization</span>
              <div className="text-[11px] text-ink-400">
                Let the assistant use your name and saved memory. Off means it never sees either.
              </div>
            </div>
            <button
              onClick={() =>
                void savePreference({ personalization_enabled: !user?.personalization_enabled })
              }
              disabled={prefsBusy}
              aria-pressed={!!user?.personalization_enabled}
              className={`shrink-0 rounded-lg border px-3 py-1.5 text-ink-700 hover:bg-surface-2 disabled:opacity-60 ${
                user?.personalization_enabled ? 'border-brand-500 text-brand-600' : 'border-surface-3'
              }`}
            >
              {user?.personalization_enabled ? 'On' : 'Off'}
            </button>
          </div>
          {prefsError && <div className="text-xs text-red-600 dark:text-red-400">{prefsError}</div>}

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">
              Credits &amp; usage
            </div>
            <div className="mt-2">
              <UsageSection />
            </div>
          </div>

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">
              Chat appearance
            </div>
            <div className="mt-2 space-y-1">
              {CHAT_UI_OPTIONS.map((o) => (
                <label
                  key={o.key}
                  className="flex cursor-pointer items-start justify-between gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-2"
                >
                  <span>
                    <span className="text-ink-700">{o.label}</span>
                    <span className="block text-[11px] text-ink-400">{o.hint}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    checked={chatUi[o.key]}
                    onChange={(e) => setChatUi({ [o.key]: e.target.checked } as Partial<ChatUiPreferences>)}
                  />
                </label>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-ink-700">Appearance</span>
            <button
              onClick={toggle}
              className="rounded-lg border border-surface-3 px-3 py-1.5 text-ink-700 hover:bg-surface-2"
            >
              {theme === 'dark' ? 'Dark' : 'Light'}
            </button>
          </div>

          <div className="flex items-center justify-between">
            <div>
              <span className="text-ink-700">Developer mode</span>
              <div className="text-[11px] text-ink-400">
                Show per-response debug stats (latency, tokens/s, why it ended).
              </div>
            </div>
            <button
              onClick={() => {
                setDevMode(!devMode)
                notifyDevMode()
              }}
              aria-pressed={devMode}
              className={`rounded-lg border px-3 py-1.5 text-ink-700 hover:bg-surface-2 ${devMode ? 'border-brand-500 text-brand-600' : 'border-surface-3'}`}
            >
              {devMode ? 'On' : 'Off'}
            </button>
          </div>

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">
              Local storage
            </div>
            <div className="mt-2">
              <LocalStoragePane
                accountId={user?.id != null ? String(user.id) : ''}
                onClearAll={onLocalDataCleared}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
