import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { installExternalLinkHandler } from './lib/externalLinks'
import { installSafeAreaInsets } from './lib/safeArea'

// Open external links in the system browser (desktop/Android) rather than
// navigating the webview.
installExternalLinkHandler()
// Android: env(safe-area-inset-*) returns 0 in the System WebView — measure the
// real status-bar inset from the VisualViewport so the top menu never overlaps
// the clock/battery.
installSafeAreaInsets()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
