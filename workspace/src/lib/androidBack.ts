// Android hardware-back support for overlays (modals, panels, lightbox).
//
// Tauri's Android webview maps the hardware/gesture Back to `history.back()`.
// To make Back close the topmost overlay instead of leaving the app, each open
// overlay registers a handler. A single `popstate` listener closes the topmost
// registered handler; when no overlay is open, Back does the default (navigate /
// exit) — which is correct for a hash-routed SPA.
//
// Usage in a component:
//   useEffect(() => {
//     if (!open) return
//     return registerBackHandler(() => setOpen(false))
//   }, [open])

type BackHandler = () => void

const stack: BackHandler[] = []
let installed = false

function ensureInstalled() {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('popstate', () => {
    // If an overlay is open, Back closes it (and we re-arm the history entry so
    // the app itself does not navigate away). If nothing is open, let the browser
    // handle Back normally.
    const top = stack[stack.length - 1]
    if (top) {
      top()
      // Re-arm: put the entry back so the NEXT Back also lands here rather than
      // navigating away while the overlay is still mounted.
      try {
        window.history.pushState({ __singBack: true }, '')
      } catch {
        /* ignore */
      }
    }
  })
}

/**
 * Register a back handler for an open overlay. Returns an unregister function to
 * call when the overlay closes. The handler runs on hardware Back while it is the
 * topmost overlay.
 */
export function registerBackHandler(handler: BackHandler): () => void {
  if (typeof window === 'undefined') return () => {}
  ensureInstalled()
  stack.push(handler)
  // Push a history entry so the next Back is captured as a popstate we handle.
  try {
    window.history.pushState({ __singBack: true }, '')
  } catch {
    /* history may be restricted; handler still runs via any popstate */
  }
  return () => {
    const i = stack.lastIndexOf(handler)
    if (i >= 0) stack.splice(i, 1)
  }
}

/** True when an overlay currently owns Back. */
export function hasBackHandler(): boolean {
  return stack.length > 0
}
