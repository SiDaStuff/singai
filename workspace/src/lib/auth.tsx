import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { User } from './api'
import { ApiError, clearSessionToken, setUnauthorizedHandler } from './apiCore'
import { authSessionApi } from './authSession'

type AuthState = {
  user: User | null
  loading: boolean
  login: (email: string, password: string) => Promise<User>
  createGuestSession: (personality: string) => Promise<User>
  register: (email: string, password: string) => Promise<User>
  updateUsername: (username: string) => Promise<User>
  updateProfile: (patch: {
    name?: string
    personality?: string
    personalization_enabled?: boolean
    preferred_language?: string
  }) => Promise<User>
  completeOnboarding: (personality: string, personalizationEnabled: boolean) => Promise<User>
  logout: () => Promise<void>
  refresh: () => Promise<User | null>
  /** Resend the email-verification link for the signed-in account. */
  resendVerification: () => Promise<void>
  /** Mark the signed-in account's email as verified (called after verify-email). */
  markVerified: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

const AUTH_CACHE_KEY = 'singai:auth:user'

function readCachedUser(): User | null {
  try {
    const raw = localStorage.getItem(AUTH_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as User
    return parsed && typeof parsed.id === 'number' ? parsed : null
  } catch {
    return null
  }
}

function writeCachedUser(u: User | null): void {
  try {
    if (u) localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify(u))
    else localStorage.removeItem(AUTH_CACHE_KEY)
  } catch {
    /* ignore storage errors */
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => readCachedUser())
  const [loading, setLoading] = useState<boolean>(() => readCachedUser() === null)
  const currentUser = useRef<User | null>(readCachedUser())

  const commitUser = useCallback((u: User | null) => {
    const previous = currentUser.current
    if (previous && (!u || previous.id !== u.id) && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('singai:auth-owner-changed'))
    }
    currentUser.current = u
    writeCachedUser(u)
    setUser(u)
  }, [])

  const refresh = useCallback(async () => {
    try {
      const u = await authSessionApi.me()
      commitUser(u)
      return u
    } catch (e) {
      // Only clear an authenticated user on a definitive session-expiry (401).
      // A transient network/5xx failure must NOT log the user out — that would
      // drop a perfectly good session because the API blinked.
      const unauthorized = e instanceof ApiError && e.status === 401
      if (unauthorized || readCachedUser() === null) {
        commitUser(null)
      }
      return null
    } finally {
      setLoading(false)
    }
  }, [commitUser])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // When any request gets a definitive 401 mid-session (expired/invalid token),
  // log out cleanly so the UI returns to the login screen instead of showing an
  // auth error on every action. (The api layer already cleared the token.)
  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearSessionToken()
      commitUser(null)
    })
    return () => setUnauthorizedHandler(null)
  }, [commitUser])

  const login = useCallback(async (email: string, password: string) => {
    const u = await (await import('./api')).authApi.login(email, password)
    commitUser(u)
    return u
  }, [commitUser])

  const createGuestSession = useCallback(async (personality: string) => {
    if (user?.role === 'guest') return user
    const u = await (await import('./api')).authApi.createGuest(personality)
    commitUser(u)
    return u
  }, [commitUser, user])

  const register = useCallback(async (email: string, password: string) => {
    if (user && user.role !== 'guest') throw new Error('You already have an account. Sign in to continue.')
    // Direct signup also starts an isolated guest identity, preserving one owner
    // through account creation. No existing profile is silently moved or merged.
    if (!user) commitUser(await (await import('./api')).authApi.createGuest('balanced'))
    const u = await (await import('./api')).authApi.claimGuest(email, password, true)
    commitUser(u)
    return u
  }, [commitUser, user])

  const updateUsername = useCallback(async (username: string) => {
    const u = await (await import('./api')).authApi.updateUsername(username)
    commitUser(u)
    return u
  }, [commitUser])

  const updateProfile = useCallback(
    async (patch: {
      name?: string
      personality?: string
      personalization_enabled?: boolean
      preferred_language?: string
    }) => {
      const u = await (await import('./api')).authApi.updateProfile(patch)
      commitUser(u)
      return u
    },
    [commitUser],
  )

  const completeOnboarding = useCallback(
    async (personality: string, personalizationEnabled: boolean) => {
      const u = await (await import('./api')).authApi.completeOnboarding(personality, personalizationEnabled)
      commitUser(u)
      return u
    },
    [commitUser],
  )

  const logout = useCallback(async () => {
    try {
      await (await import('./api')).authApi.logout()
    } catch {
      // A cross-site logout may already be 401/no session; still clear locally.
    } finally {
      clearSessionToken()
      commitUser(null)
    }
  }, [commitUser])

  const resendVerification = useCallback(async () => {
    // The email lives in the user object; resend to it.
    const email = readCachedUser()?.email
    if (!email) return
    await (await import('./api')).authApi.resendVerification(email)
  }, [])

  const markVerified = useCallback(async () => {
    // Re-pull the user so `email_verified` flips true in the UI.
    await refresh()
  }, [refresh])

  const value = useMemo(
    () => ({
      user,
      loading,
      login,
      createGuestSession,
      register,
      updateUsername,
      updateProfile,
      completeOnboarding,
      logout,
      refresh,
      resendVerification,
      markVerified,
    }),
    [
      user,
      loading,
      login,
      createGuestSession,
      register,
      updateUsername,
      updateProfile,
      completeOnboarding,
      logout,
      refresh,
      resendVerification,
      markVerified,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
