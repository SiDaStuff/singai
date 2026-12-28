import { installHaptics } from './lib/haptics'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

const removeHaptics = installHaptics()
if (import.meta.hot) import.meta.hot.dispose(removeHaptics)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
