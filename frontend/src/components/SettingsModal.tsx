import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { metaApi, type LimitInfo } from '../lib/api'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { isDevMode, setDevMode, notifyDevMode } from '../lib/devMode'
import { LocalStoragePane } from './LocalStoragePane'

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const { user, updateUsername } = useAuth()
  const { theme, toggle } = useTheme()
  const [limits, setLimits] = useState<LimitInfo | null>(null)
  const [username, setUsername] = useState(user?.username ?? '')
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [usernameBusy, setUsernameBusy] = useState(false)
  const [usernameSaved, setUsernameSaved] = useState(false)

  useEffect(() => {
    void metaApi.limits().then(setLimits).catch(() => setLimits(null))
  }, [])

  async function handleUsernameSubmit(e: React.FormEvent) {
    e.preventDefault()
    const name = username.trim()
    if (!name) {
      setUsernameError('Username is required')
      return
    }
    if (name.length > 32) {
      setUsernameError('Username must be 32 characters or fewer')
      return
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      setUsernameError('Username may only contain letters, numbers, underscores, hyphens, and dots')
      return
    }
    setUsernameBusy(true)
    setUsernameError(null)
    setUsernameSaved(false)
    try {
      await updateUsername(name)
      setUsernameSaved(true)
    } catch (err) {
      setUsernameError(err instanceof Error ? err.message : 'Unable to change username')
    } finally {
      setUsernameBusy(false)
    }
  }

  const pct =
    limits && limits.trial_request_limit > 0
      ? Math.round((limits.trial_requests_used / limits.trial_request_limit) * 100)
      : 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl"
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
            <form onSubmit={handleUsernameSubmit} className="mt-2 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-ink-400">
                <span>
                  Username: <span className="font-medium text-ink-900">{user?.username || '—'}</span>
                </span>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  maxLength={32}
                  placeholder="New username"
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
                <div className="text-xs text-emerald-600 dark:text-emerald-400">Username updated.</div>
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
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">Trial usage</div>
            {limits ? (
              <div className="mt-2">
                <div className="flex justify-between text-ink-700">
                  <span>Total requests</span>
                  <span>
                    {limits.trial_requests_used} / {limits.unlimited ? '∞' : limits.trial_request_limit}
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-3">
                  <div
                    className="h-full rounded-full bg-brand-500"
                    style={{ width: `${limits.unlimited ? 100 : Math.min(100, pct)}%` }}
                  />
                </div>
                {!limits.unlimited && (
                  <div className="mt-2 flex justify-between text-ink-400">
                    <span>Daily</span>
                    <span>
                      {limits.daily_requests_used} / {limits.daily_request_limit}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-ink-400">Unable to load limits.</div>
            )}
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
                setDevMode(!isDevMode())
                notifyDevMode()
              }}
              aria-pressed={isDevMode()}
              className={`rounded-lg border px-3 py-1.5 text-ink-700 hover:bg-surface-2 ${isDevMode() ? 'border-brand-500 text-brand-600' : 'border-surface-3'}`}
            >
              {isDevMode() ? 'On' : 'Off'}
            </button>
          </div>

          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">Local storage</div>
            <div className="mt-2">
              <LocalStoragePane accountId={user?.id != null ? String(user.id) : ''} />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}