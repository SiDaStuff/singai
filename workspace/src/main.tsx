import { installHaptics } from './lib/haptics'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { installExternalLinkHandler } from './lib/externalLinks'
import { installSafeAreaInsets } from './lib/safeArea'
import { canUpdate, updates } from './lib/updateCheck'

// Open external links in the system browser (desktop/Android) rather than
// navigating the webview.
installExternalLinkHandler()
// Android: keep the composer inside the visible keyboard viewport. System-bar
// insets come from native window layout and CSS env(), not viewport offsets.
installSafeAreaInsets()
if (canUpdate) updates.start()

const removeHaptics = installHaptics()
if (import.meta.hot) import.meta.hot.dispose(removeHaptics)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
