// Overwrite workspace/src/lib/theme.tsx with system-only theming, then strip
// toggle usages from workspace components.
import { writeFileSync, readFileSync } from 'node:fs'

const content = `// Workspace theme: follow the SYSTEM preference, always.
//
// The desktop app intentionally has NO manual dark/light toggle: the UI simply
// mirrors \`prefers-color-scheme\` on every device (desktop, Android, web). A
// \`matchMedia\` listener re-applies the \`.dark\` class immediately when the OS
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
`

writeFileSync('workspace/src/lib/theme.tsx', content, 'utf8')
console.log('theme.tsx written')

// ---- Strip toggle usages (workspace only) ----
const strip = (p, pairs) => {
  let s = readFileSync(p, 'utf8')
  let lf = s.replace(/\r\n/g, '\n')
  let changed = false
  for (const [search, replace] of pairs) {
    if (lf.includes(search)) {
      lf = lf.replace(search, replace)
      changed = true
    } else {
      console.log('MISS in', p, ':', JSON.stringify(search.slice(0, 50)))
    }
  }
  if (changed) writeFileSync(p, lf.replace(/\n/g, '\r\n'))
}

// Sidebar: remove the toggle button entirely; stop importing useTheme.
strip('workspace/src/components/Sidebar.tsx', [
  [
    "  const { theme, toggle } = useTheme()\n",
    "",
  ],
  [
    `          <button
            onClick={toggle}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
`,
    "",
  ],
])
console.log('Sidebar toggle removed')