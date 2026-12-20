import { request, clearSessionToken } from './apiCore'
import type { User } from './api'

export const authSessionApi = {
  async me(): Promise<User | null> {
    const result = await request<{ user: User } | undefined>('/auth/session')
    if (!result) clearSessionToken()
    return result?.user ?? null
  },
}
