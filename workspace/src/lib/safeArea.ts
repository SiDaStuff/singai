// Android's native window handles system-bar insets (see sync-android-theme.py).
// VisualViewport offsets describe keyboard occlusion, zoom and caret scrolling;
// they cannot measure status-bar or display-cutout insets. Keep the CSS env()
// variables as the safe-area source instead of overriding them with keyboard gaps.
export function installSafeAreaInsets(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const ua = (navigator.userAgent || '').toLowerCase()
  const p = (navigator.platform || '').toLowerCase()
  if (!ua.includes('android') && !p.includes('android')) return

  const root = document.documentElement
  root.dataset.platform = 'android'
  root.style.setProperty('--app-font', 'Roboto, "Noto Sans", system-ui, sans-serif')
  root.style.removeProperty('--safe-top')
  root.style.removeProperty('--safe-bottom')

  // Resize the app to the visible viewport when the IME opens. Never turn that
  // occluded height into safe-area padding, and ignore pinch zoom so zooming
  // does not reflow the application beneath the user's fingers.
  const apply = () => {
    const viewport = window.visualViewport
    if (viewport && Math.abs(viewport.scale - 1) < 0.01) {
      root.style.setProperty('--app-height', `${Math.round(viewport.height)}px`)
    } else {
      root.style.removeProperty('--app-height')
    }
  }
  apply()
  window.visualViewport?.addEventListener('resize', apply)
  window.addEventListener('resize', apply)
}
