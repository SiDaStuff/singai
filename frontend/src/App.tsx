import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { AuthProvider, useAuth } from './lib/auth'
import { ThemeProvider } from './lib/theme'
import { ToastProvider } from './lib/toast'
import { ConfirmProvider } from './lib/confirm'
import { VerifyPrompt } from './components/VerifyPrompt'
import { OnboardingFlow } from './components/OnboardingFlow'

// Load only the selected screen, not admin, onboarding, both chat engines and
// their Markdown/math dependencies before auth can even start.
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })))
const RegisterPage = lazy(() => import('./pages/RegisterPage').then((m) => ({ default: m.RegisterPage })))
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

const SaveAssistantPage = lazy(() => import('./components/SaveAssistantPage').then((m) => ({ default: m.SaveAssistantPage })))
const AccountDonePage = lazy(() => import('./components/AccountDonePage').then((m) => ({ default: m.AccountDonePage })))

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

  // Render the public first-run screen while checking for an existing session.
  // Its start actions stay disabled until auth settles, so a returning user never
  // accidentally starts a guest session while the cookie check is in flight.
  if (loading) {
    if (!user && (route === 'chat' || route === 'starting')) {
      return <OnboardingFlow authLoading />
    }
    return <LoadingScreen />
  }

  // New visitors try the assistant before reaching account creation.
  if (!user) {
    if (route === 'register') return <RegisterPage onDone={() => (window.location.hash = '#/verify')} />
    if (route === 'login') return <LoginPage onDone={() => (window.location.hash = '#/')} />
    if (route === 'starting') return <OnboardingFlow />
    return <HomePage />
  }

  if (user.role === 'guest') {
    if (route === 'starting') return <OnboardingFlow />
    if (route === 'login') return <LoginPage onDone={() => (window.location.hash = '#/')} />
    if (route === 'register') return <RegisterPage onDone={() => (window.location.hash = '#/verify')} />
    if (route === 'save') return <SaveAssistantPage />
    return <ChatPageLocal key={user.id} />
  }

  let signupAnimating = false
  try {
    signupAnimating =
      hash.includes('signup-complete=1') ||
      window.sessionStorage.getItem('singai:signup-complete') === '1'
  } catch {
    // The animation is optional; the route still works if session storage is disabled.
  }
  const isFinishingGuestSignup =
    user.role === 'user' &&
    user.username.startsWith('guest-') &&
    !user.onboarding_completed
  if (isFinishingGuestSignup || (route === 'register' && signupAnimating)) {
    return <RegisterPage onDone={() => (window.location.hash = '#/verify')} />
  }
  if (route === 'register' || route === 'save') return <ChatPageLocal key={user.id} />
  if (route === 'done') return <AccountDonePage />
  if (route === 'verify' && !user.email_verified) return <VerifyPrompt />

  if (route === 'admin') return <AdminPage />
  return <ChatPageLocal key={user.id} />
}

class ScreenBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }

  static getDerivedStateFromError() { return { failed: true } }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main role="alert" className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
        <h1 className="text-xl font-semibold">Sing AI couldn’t display this page</h1>
        <p className="text-sm text-ink-700">Check your connection and reload. Unsaved drafts may be lost.</p>
        <button className="rounded-lg bg-brand-600 px-4 py-2 text-white" onClick={() => window.location.reload()}>Reload page</button>
      </main>
    )
  }
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <AuthProvider>
            <ScreenBoundary>
              <Suspense fallback={<LoadingScreen />}>
                <Screens />
              </Suspense>
            </ScreenBoundary>
          </AuthProvider>
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>
  )
}
