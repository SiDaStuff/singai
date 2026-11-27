import { useEffect, useState } from 'react'
import { AuthProvider, useAuth } from './lib/auth'
import { ThemeProvider } from './lib/theme'
import { ToastProvider } from './lib/toast'
import { ConfirmProvider } from './lib/confirm'
import { LoginPage } from './pages/LoginPage'
import { RegisterPage } from './pages/RegisterPage'
import { ChatPage } from './pages/ChatPage'
import { ChatPageLocal } from './pages/ChatPageLocal'
import { HomePage } from './pages/HomePage'
import { LOCAL_CHAT_ENABLED } from './lib/localFlags'
import { AdminPage } from './pages/AdminPage'
import { TermsPage } from './pages/TermsPage'
import { PrivacyPage } from './pages/PrivacyPage'
import { UsernamePromptModal } from './components/UsernamePromptModal'
import { OnboardingFlow } from './components/OnboardingFlow'

function useHashRoute() {
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const onChange = () => setHash(window.location.hash)
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

function Screens() {
  const { user, loading } = useAuth()
  const hash = useHashRoute()
  const [route, setRoute] = useState('chat')

  // Resolve the route from the hash only after auth is known.
  useEffect(() => {
    if (hash.startsWith('#/admin')) setRoute('admin')
    else if (hash.startsWith('#/register')) setRoute('register')
    else if (hash.startsWith('#/login')) setRoute('login')
    else if (hash.startsWith('#/terms')) setRoute('terms')
    else if (hash.startsWith('#/privacy')) setRoute('privacy')
    else if (hash.startsWith('#/home')) setRoute('home')
    else setRoute('chat')
  }, [hash])

  useEffect(() => {
    if (route === 'register' || route === 'login') {
      window.location.hash = `#/${route}`
    }
  }, [route])

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-surface-0">
        <div className="flex items-center gap-3 text-ink-400">
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
          <span className="text-sm">Loading…</span>
        </div>
      </div>
    )
  }

  // Public pages (about / legal) don't require auth.
  if (route === 'terms') return <TermsPage />
  if (route === 'privacy') return <PrivacyPage />
  if (route === 'home') return <HomePage />

  // Authenticated users on auth pages are sent to chat.
  if (!user) {
    if (route === 'register') return <RegisterPage onDone={() => (window.location.hash = '#/')} />
    return <LoginPage onDone={() => (window.location.hash = '#/')} />
  }

  // Existing accounts created before usernames were introduced may have no
  // username; challenge the user (in a modal) to set one before continuing.
  const needsUsername = !!user && !user.username?.trim()

  // Every account must complete onboarding (terms + privacy, how it works,
  // personality, personalization) before it can use the app.
  if (!user.onboarding_completed) {
    return (
      <>
        {needsUsername && <UsernamePromptModal />}
        <OnboardingFlow />
      </>
    )
  }

  if (route === 'admin') return (
    <>
      {needsUsername && <UsernamePromptModal />}
      <AdminPage />
    </>
  )
  return (
    <>
      {needsUsername && <UsernamePromptModal />}
      {LOCAL_CHAT_ENABLED ? <ChatPageLocal /> : <ChatPage />}
    </>
  )
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <AuthProvider>
            <Screens />
          </AuthProvider>
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>
  )
}