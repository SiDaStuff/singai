import { lazy, Suspense, useEffect, useState } from 'react'
import { AuthProvider, useAuth } from './lib/auth'
import { ThemeProvider } from './lib/theme'
import { ToastProvider } from './lib/toast'
import { ConfirmProvider } from './lib/confirm'
import { LOCAL_CHAT_ENABLED } from './lib/localFlags'
import { VerifyPrompt } from './components/VerifyPrompt'

// Load only the selected screen, not admin, onboarding, both chat engines and
// their Markdown/math dependencies before auth can even start.
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })))
const RegisterPage = lazy(() => import('./pages/RegisterPage').then((m) => ({ default: m.RegisterPage })))
const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })))
const ChatPageLocal = lazy(() => import('./pages/ChatPageLocal').then((m) => ({ default: m.ChatPageLocal })))
const HomePage = lazy(() => import('./pages/HomePage').then((m) => ({ default: m.HomePage })))
const DownloadPage = lazy(() => import('./pages/DownloadPage').then((m) => ({ default: m.DownloadPage })))
const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })))
const TermsPage = lazy(() => import('./pages/TermsPage').then((m) => ({ default: m.TermsPage })))
const PrivacyPage = lazy(() => import('./pages/PrivacyPage').then((m) => ({ default: m.PrivacyPage })))
const SupportPage = lazy(() => import('./pages/SupportPage').then((m) => ({ default: m.SupportPage })))
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage })))
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage').then((m) => ({ default: m.ResetPasswordPage })))
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage').then((m) => ({ default: m.VerifyEmailPage })))
const UsernamePromptModal = lazy(() => import('./components/UsernamePromptModal').then((m) => ({ default: m.UsernamePromptModal })))
const OnboardingFlow = lazy(() => import('./components/OnboardingFlow').then((m) => ({ default: m.OnboardingFlow })))

function LoadingScreen() {
  return <div role="status" className="flex h-full items-center justify-center bg-surface-0 text-sm text-ink-400">Loading…</div>
}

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
  // Derive synchronously: an admin/legal deep link must not briefly mount the
  // chat screen and start restoring a conversation before the route effect runs.
  const route = hash.split('?')[0].split('/')[1] || 'chat'

  if (loading) return <LoadingScreen />

  // Public legal pages don't require auth.
  if (route === 'terms') return <TermsPage />
  if (route === 'privacy') return <PrivacyPage />
  if (route === 'support') return <SupportPage />
  if (route === 'download') return <DownloadPage />
  if (route === 'home') return <HomePage />
  // Password-recovery flows are public: the emailed token authenticates the
  // action, so a signed-out user can still land here and complete it.
  if (route === 'forgot-password') return <ForgotPasswordPage />
  if (route === 'reset-password') return <ResetPasswordPage />
  // Email verification is public too (the token itself is the credential).
  if (route === 'verify-email') return <VerifyEmailPage />

  // Unauthenticated visitors land on the public HomePage by default;
  // explicit #/login and #/register open the auth screens.
  if (!user) {
    if (route === 'register') return <RegisterPage onDone={() => (window.location.hash = '#/')} />
    if (route === 'login') return <LoginPage onDone={() => (window.location.hash = '#/')} />
    return <HomePage />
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

  // Email verification is REQUIRED before chat/agent features (the backend
  // enforces this). Show a friendly verify prompt instead of the chat until the
  // account's email is confirmed. Admins keep their dashboard (they must be able
  // to manage the system even if their own email is unverified).
  if (!user.email_verified && route !== 'admin') {
    return (
      <>
        {needsUsername && <UsernamePromptModal />}
        <VerifyPrompt />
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
            <Suspense fallback={<LoadingScreen />}>
              <Screens />
            </Suspense>
          </AuthProvider>
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>
  )
}