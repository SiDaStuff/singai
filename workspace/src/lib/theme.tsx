// Workspace theme: follow the SYSTEM preference, always.
//
// The desktop app intentionally has NO manual dark/light toggle: the UI simply
// mirrors `prefers-color-scheme` on every device (desktop, Android, web). A
// `matchMedia` listener re-applies the `.dark` class immediately when the OS
// theme changes, so there is no persisted override and no stale choice.
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'

type Theme = 'light' | 'dark'

const ThemeContext = createContext<{ theme: Theme } | null>(null)

function systemTheme(): Theme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function apply(theme: Theme) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(systemTheme)

  useEffect(() => {
    apply(systemTheme())
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const onChange = (e: MediaQueryListEvent) => setTheme(e.matches ? 'dark' : 'light')
    // Safari <14 uses addListener; matchMedia events cover the rest.
    mq.addEventListener?.('change', onChange)
    mq.addListener?.(onChange as unknown as (e: MediaQueryListEvent) => void)
    return () => {
      mq.removeEventListener?.('change', onChange)
      mq.removeListener?.(onChange as unknown as (e: MediaQueryListEvent) => void)
    }
  }, [])

  useEffect(() => apply(theme), [theme])

  return <ThemeContext.Provider value={{ theme }}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}
