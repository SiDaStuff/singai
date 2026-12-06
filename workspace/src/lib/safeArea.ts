// Android / Tauri safe-area fallback.
//
// `env(safe-area-inset-*)` is NOT supported in the Android System WebView (it
// returns 0 — see scripts/sync-android-theme.py), so on edge-to-edge Android
// builds the top of the UI (the mobile menu bar, the open sidebar, fixed
// overlays) can slide under the status bar even though the CSS declares
// `--safe-top: env(safe-area-inset-top, 0px)`.
//
// This module measures the REAL top/bottom inset from the VisualViewport
// (offsetTop = the gap between the layout viewport top and the visual viewport
// top, which is exactly the status-bar height when the page is not scrolled)
// and publishes it as `--safe-top` / `--safe-bottom` on <html>. Every surface
// that already consumes those variables (`#root` padding, `.safe-overlay`,
// and any element using `pt-[var(--safe-top)]` / `pb-[var(--safe-bottom)]`)
// then clears the bars correctly.
//
// On non-Android platforms this is a no-op (env() already reports real values
// or the insets are 0).

export function installSafeAreaInsets(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const ua = (navigator.userAgent || '').toLowerCase()
  const p = (navigator.platform || '').toLowerCase()
  if (!ua.includes('android') && !p.includes('android')) return

  const root = document.documentElement

  const apply = () => {
    const vv = window.visualViewport
    if (!vv) return
    // offsetTop: when the page is at the top, this equals the status-bar inset.
    const top = Math.round(vv.offsetTop || 0)
    // Bottom gesture/nav bar: remaining viewport height below the visual area.
    const bottom = Math.round(
      Math.max(0, (window.innerHeight || 0) - ((vv.height || 0) + (vv.offsetTop || 0))),
    )
    const clamp = (n: number) => Math.max(0, Math.min(128, n))
    if (clamp(top) > 0) root.style.setProperty('--safe-top', `${clamp(top)}px`)
    if (clamp(bottom) > 0) root.style.setProperty('--safe-bottom', `${clamp(bottom)}px`)
  }

  // Measure immediately and whenever the layout/visual viewport changes
  // (orientation change, keyboard show/hide, browser chrome show/hide).
  apply()
  window.visualViewport?.addEventListener('resize', apply)
  window.visualViewport?.addEventListener('scroll', apply)
  window.addEventListener('resize', apply)
}