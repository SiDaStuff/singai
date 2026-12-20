// Transport, credentials, and desktop session state shared by the API clients.
export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const API_ORIGIN: string = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ??
  (import.meta.env.DEV ? '' : 'https://alpha.singdevelopments.com')
).replace(/\/+$/, '')
export const BASE = `${API_ORIGIN}/api`

let sessionToken: string | null =
  (typeof localStorage !== 'undefined' ? localStorage.getItem('singai:desktop:token') : null) ||
  null

export function adoptSessionToken(token?: string | null): void {
  sessionToken = token || null
  if (typeof localStorage !== 'undefined') {
    if (token) localStorage.setItem('singai:desktop:token', token)
    else localStorage.removeItem('singai:desktop:token')
  }
}

export function clearSessionToken(): void {
  sessionToken = null
  if (typeof localStorage !== 'undefined') localStorage.removeItem('singai:desktop:token')
}

export function authHeaders(): Record<string, string> {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}
}

export function jsonAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`
  return headers
}

export const CREDENTIALS: RequestCredentials =
  (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) ||
  (API_ORIGIN && typeof window !== 'undefined' && API_ORIGIN !== window.location.origin)
    ? 'include'
    : 'same-origin'

let unauthorizedHandler: (() => void) | null = null
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn
}

export function notifyUnauthorized(): void {
  clearSessionToken()
  unauthorizedHandler?.()
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const tokenAuth = authHeaders()
  if (tokenAuth.Authorization) headers.set('Authorization', tokenAuth.Authorization)
  const res = await fetch(`${BASE}${path}`, { ...options, headers, credentials: CREDENTIALS })
  if (!res.ok) {
    let code = 'error'
    let message = `Request failed (${res.status})`
    try {
      const body = await res.json()
      code = body?.error?.code ?? code
      message = body?.error?.message ?? message
    } catch {
      /* non-JSON error body */
    }
    if (res.status === 401) {
      if (sessionToken) clearSessionToken()
      if (
        !path.startsWith('/auth/login') &&
        !path.startsWith('/auth/register') &&
        !path.startsWith('/auth/me')
      ) {
        unauthorizedHandler?.()
      }
    }
    throw new ApiError(res.status, code, message)
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}
