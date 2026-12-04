// Route external link clicks to the OS: in the Tauri desktop/Android shell, open
// in the system browser (a webview cannot open a real external browser and
// `target=_blank` is unreliable there); in the plain browser, let the default
// `target="_blank"` behavior (new tab) proceed untouched.
//
// Installed once from main.tsx. Uses a capturing click listener so it works for
// every link (Markdown, support page, admin, etc.) without per-link wiring.

function isTauriShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(href)
}

export function installExternalLinkHandler(): void {
  if (typeof document === 'undefined') return
  document.addEventListener(
    'click',
    (e) => {
      // Respect modifiers (let the user open in-app / copy link etc.).
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return
      }
      const el = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!el) return
      const href = el.getAttribute('href') ?? ''
      // In-page anchors / relative app links: leave to the app's own routing.
      if (!isExternalHref(href)) return
      // Web: `target="_blank"` already opens a new tab — nothing to do.
      if (!isTauriShell()) return
      e.preventDefault()
      // Tauri: open in the system browser via the opener plugin's command.
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('plugin:opener|open_url', { url: href }))
        .catch(() => {
          // Last-resort fallback: open a new window/tab if the plugin is absent.
          try {
            window.open(href, '_blank', 'noopener,noreferrer')
          } catch {
            /* ignore */
          }
        })
    },
    true,
  )
}