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

function preferredSystem(): ResolvedTheme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** Resolve the stored mode to an actual theme, following the OS when "system". */
function resolveMode(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? preferredSystem() : mode
}

function initialMode(): ThemeMode {
  if (typeof window === 'undefined') return 'system'
  const stored = window.localStorage.getItem(STORAGE_KEY)
  if (stored === 'light' || stored === 'dark' || stored === 'system') return stored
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
  useEffect(() => apply(resolved), [resolved])

  // Follow the OS preference while in "system" mode.
  useEffect(() => {
    if (mode !== 'system') return
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const handler = () => setResolved(mq.matches ? 'dark' : 'light')
    handler()
    mq.addEventListener?.('change', handler)
    return () => mq.removeEventListener?.('change', handler)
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