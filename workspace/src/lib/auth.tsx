import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { authApi, type User } from './api'

type AuthState = {
  user: User | null
  loading: boolean
  login: (email: string, password: string) => Promise<User>
  register: (username: string, email: string, password: string) => Promise<User>
  updateUsername: (username: string) => Promise<User>
  updateProfile: (patch: {
    name?: string
    personality?: string
    personalization_enabled?: boolean
  }) => Promise<User>
  completeOnboarding: (personality: string, personalizationEnabled: boolean) => Promise<User>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    try {
      const u = await authApi.me()
      setUser(u)
    } catch {
      setUser(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const login = useCallback(async (email: string, password: string) => {
    const u = await authApi.login(email, password)
    setUser(u)
    return u
  }, [])

  const register = useCallback(async (username: string, email: string, password: string) => {
    const u = await authApi.register(username, email, password)
    setUser(u)
    return u
  }, [])

  const updateUsername = useCallback(async (username: string) => {
    const u = await authApi.updateUsername(username)
    setUser(u)
    return u
  }, [])

  const updateProfile = useCallback(
    async (patch: { name?: string; personality?: string; personalization_enabled?: boolean }) => {
      const u = await authApi.updateProfile(patch)
      setUser(u)
      return u
    },
    [],
  )

  const completeOnboarding = useCallback(
    async (personality: string, personalizationEnabled: boolean) => {
      const u = await authApi.completeOnboarding(personality, personalizationEnabled)
      setUser(u)
      return u
    },
    [],
  )

  const logout = useCallback(async () => {
    try {
      await authApi.logout()
    } finally {
      setUser(null)
    }
  }, [])

  const value = useMemo(
    () => ({
      user,
      loading,
      login,
      register,
      updateUsername,
      updateProfile,
      completeOnboarding,
      logout,
      refresh,
    }),
    [
      user,
      loading,
      login,
      register,
      updateUsername,
      updateProfile,
      completeOnboarding,
      logout,
      refresh,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}