// Workspace theme: follows an explicit choice of Light / Dark / System, defaulting
// to following the device. A `matchMedia` listener re-applies the `.dark` class
// immediately when the OS theme changes while in System mode.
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

function systemTheme(): ResolvedTheme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function resolveMode(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? systemTheme() : mode
}

function initialMode(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored
  } catch {
    /* private mode */
  }
  return 'system'
}

function apply(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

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

  useEffect(() => apply(resolved), [resolved])

  // Follow OS preference while in System mode.
  useEffect(() => {
    if (mode !== 'system') return
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const handler = () => setResolved(mq.matches ? 'dark' : 'light')
    handler()
    const onChange = (e: MediaQueryListEvent) => setResolved(e.matches ? 'dark' : 'light')
    mq.addEventListener?.('change', onChange)
    mq.addListener?.(onChange as unknown as (e: MediaQueryListEvent) => void)
    return () => {
      mq.removeEventListener?.('change', onChange)
      mq.removeListener?.(onChange as unknown as (e: MediaQueryListEvent) => void)
    }
  }, [mode])

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next)
    setResolved(resolveMode(next))
    persistMode(next)
  }, [])

  const toggle = useCallback(() => setMode(resolved === 'dark' ? 'light' : 'dark'), [resolved, setMode])
  const value = useMemo(() => ({ theme: resolved, mode, setMode, toggle }), [resolved, mode, setMode, toggle])
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}