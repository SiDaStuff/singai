import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

export type ThemeMode = 'light' | 'dark' | 'system'
type ResolvedTheme = 'light' | 'dark'

const ThemeContext = createContext<{ theme: ResolvedTheme; mode: ThemeMode; setMode: (m: ThemeMode) => void; toggle: () => void } | null>(null)

const STORAGE_KEY = 'sing-ai-theme'
const ACCENT_STORAGE_KEY = 'sing-ai-accent'

function mixHex(color: string, target: number, amount: number): string {
  const value = color.slice(1)
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16))
  return `#${channels.map((channel) => Math.round(channel + (target - channel) * amount).toString(16).padStart(2, '0')).join('')}`
}

export function applyBrandAccent(color: string): void {
  if (!/^#[0-9a-f]{6}$/i.test(color) || typeof document === 'undefined') return
  const root = document.documentElement.style
  root.setProperty('--color-brand-300', mixHex(color, 255, 0.48))
  root.setProperty('--color-brand-400', mixHex(color, 255, 0.28))
  root.setProperty('--color-brand-500', mixHex(color, 255, 0.08))
  root.setProperty('--color-brand-600', color)
  root.setProperty('--color-brand-700', mixHex(color, 0, 0.16))
}

function preferredSystem(): ResolvedTheme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** Resolve the stored mode to an actual theme, following the OS when "system". */
function resolveMode(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? preferredSystem() : mode
}

function initialMode(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored
  } catch {
    /* Storage can be unavailable in a private window or embedded browser. */
  }
  return 'system'
}

function apply(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return
  try {
    document.documentElement.classList.toggle('dark', theme === 'dark')
  } catch {
    /* storage may be unavailable (private mode) */
  }
}

/** Persist the mode choice; follow system changes live without storing a literal. */
function persistMode(mode: ThemeMode) {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    /* private mode */
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(initialMode)
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveMode(initialMode()))

  // Apply on every change.
  useEffect(() => {
    apply(resolved)
    try {
      applyBrandAccent(window.localStorage.getItem(ACCENT_STORAGE_KEY) ?? '#5b3df5')
    } catch {
      applyBrandAccent('#5b3df5')
    }
  }, [resolved])

  // Follow the OS preference while in "system" mode.
  useEffect(() => {
    if (mode !== 'system') return
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const handler = () => setResolved(mq.matches ? 'dark' : 'light')
    handler()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler)
      return () => mq.removeEventListener('change', handler)
    }
    // Older WebViews expose only the legacy listener API. Never subscribe twice.
    mq.addListener?.(handler)
    return () => mq.removeListener?.(handler)
  }, [mode])

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next)
    setResolved(resolveMode(next))
    persistMode(next)
  }, [])

  const toggle = useCallback(() => setMode(resolved === 'dark' ? 'light' : 'dark'), [resolved, setMode])
  const theme = resolved
  const value = useMemo(() => ({ theme, mode, setMode, toggle }), [theme, mode, setMode, toggle])
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}