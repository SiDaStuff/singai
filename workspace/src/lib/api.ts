// API client for Sing AI.
//
// Functions here talk to the backend. Session auth is carried by an HttpOnly
// cookie (set by the backend) plus `credentials: 'include'` is not needed for
// same-origin (Vite proxies `/api`). For cross-origin (Cloudflare Pages →
// alpha.singdevelopments.com) the backend's CORS handles credentials and the
// browser sends the cookie automatically for the same-site request.

export interface User {
  id: number
  email: string
  /** Unique handle used for login/mentions. */
  username: string
  /** Human display name, separate from `username` and not unique. */
  name: string
  role: string
  email_verified: boolean
  /** Whether terms/privacy consent and setup preferences have been recorded. */
  onboarding_completed: boolean
  personality: string
  personalization_enabled: boolean
  /** The account's preferred language (short tag, e.g. "en", "es", "ja"). */
  preferred_language: string
}

/** A fetch/stream abort raised deliberately after a terminal `done`/`error`
 *  event (releasing the SSE socket promptly) must not be surfaced as a failure. */
function isTerminalAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError'
}

export interface Conversation {
  id: number
  title: string
  created_at: number
  updated_at: number
}

export interface Message {
  id: number
  conversation_id: number
  role: 'user' | 'assistant' | 'system'
  content: string
  model_id?: number | null
  provider?: string | null
  input_tokens?: number | null
  output_tokens?: number | null
  created_at: number
}

export interface ModelInfo {
  id: number
  /** User-facing name shown in the model selector (e.g. `auto`). */
  display_name: string
  /** The name sent back in `/api/chat/stream` (user-facing, e.g. `auto`). */
  full_id: string
  /** Input modalities the backend reports the model accepts (`text`, `image`, …). */
  input_modalities?: string[]
  /** Whether the model supports tool calling (server-derived from the catalog). */
  supports_tools?: boolean
  /** Model context window (tokens), when known (for context budgeting). */
  context_window?: number | null
  /** Maximum output tokens, when known. */
  max_output_tokens?: number | null
}

export interface LimitInfo {
  /** Server-authoritative microcredits (one credit = 1,000,000). */
  credits_remaining?: number
  guest_starter_credits?: number | null
  max_concurrent_generations: number
  unlimited: boolean
}

export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

// Base for API requests.
//   * Dev: leave `VITE_API_BASE_URL` unset → same-origin `/api` (Vite proxies to :8080).
//   * Prod: `VITE_API_BASE_URL` overrides; if it is unset in a production build
//     we fall back to the real API origin so the deployed site never calls
//     same-origin `/api` (which 404s on Cloudflare Pages — there is no backend
//     there). This mirrors the desktop app's fallback.
//
// Vite only injects `VITE_`-prefixed variables, so this can never leak a
// non-prefixed secret into the client bundle.
const API_ORIGIN: string = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ??
  (import.meta.env.DEV ? '' : 'https://alpha.singdevelopments.com')
).replace(/\/+$/, '')
const BASE = `${API_ORIGIN}/api`

// Desktop/webview shell session token. The backend returns an explicit `token`
// ONLY to a trusted desktop origin (which cannot receive the HttpOnly cookie
// across a cross-site fetch); the browser web app never sees it and stays
// HttpOnly-cookie-only. When present, it is sent as `Authorization: Bearer` on
// every request so the desktop shell stays authenticated across origins.
let sessionToken: string | null =
  (typeof localStorage !== 'undefined' ? localStorage.getItem('singai:desktop:token') : null) ||
  null

/** Adopt a desktop token from a login/register/me response, if the backend sent one. */
export function adoptSessionToken(token?: string | null): void {
  sessionToken = token || null
  if (typeof localStorage !== 'undefined') {
    if (token) localStorage.setItem('singai:desktop:token', token)
    else localStorage.removeItem('singai:desktop:token')
  }
}

/** Drop the desktop token (logout). */
export function clearSessionToken(): void {
  sessionToken = null
  if (typeof localStorage !== 'undefined') localStorage.removeItem('singai:desktop:token')
}

function authHeaders(): Record<string, string> {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}
}

/** JSON + Bearer headers for raw `fetch()` calls that bypass `request()`. */
function jsonAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`
  return headers
}

/** The client's operating system ("windows" | "macos" | "linux"), sent with each
 *  chat request so the model knows the real environment (never assumes Linux). */
export function clientPlatform(): string {
  try {
    const p = typeof navigator !== 'undefined' ? (navigator.platform || '').toLowerCase() : ''
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : ''
    if (p.includes('win') || ua.includes('windows')) return 'windows'
    if (p.includes('mac') || ua.includes('mac os')) return 'macos'
    if (p.includes('linux') || ua.includes('linux')) return 'linux'
    if (p.includes('android') || ua.includes('android')) return 'android'
  } catch {
    /* fall through */
  }
  return 'windows'
}

// The production web app is served from a different origin than the API
// (e.g. singai.singdevelopments.com → alpha.singdevelopments.com). They are
// same-SITE (shared registrable domain), so `credentials: 'include'` lets the
// SameSite=Lax session cookie ride along on the cross-origin XHR; same-origin
// requests behave identically. The backend's CORS must allow-credentials the
// site origin (see SING_ALLOWED_ORIGINS).
const CREDENTIALS: RequestCredentials =
  (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) ||
  (API_ORIGIN && typeof window !== 'undefined' && API_ORIGIN !== window.location.origin)
    ? 'include'
    : 'same-origin'

/** Called when a request gets a definitive 401 (session expired/invalid). The
 *  AuthProvider registers a handler that logs the user out cleanly, so the UI
 *  returns to the login screen instead of erroring on every action. */
let unauthorizedHandler: (() => void) | null = null
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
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
    // A definitive 401 revokes a stale token AND logs the user out cleanly, so the
    // app returns to the login screen instead of 401ing on every action.
    if (res.status === 401) {
      if (sessionToken) clearSessionToken()
      // Don't fire logout for the auth endpoints themselves (bad credentials on
      // login/register, or the normal anonymous-startup 401 on /auth/me).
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
  // A 2xx response may legitimately have an empty body (e.g. mutations returning
  // "200 OK" with no payload). Only parse JSON when there is a body.
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

// ----------------------------------------------------------------------
// Releases / app-download metadata
// ----------------------------------------------------------------------
export type WorkspacePlatform =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'

export interface ArchRelease {
  arch: string
  url: string
  note: string
}

export interface PlatformRelease {
  platform: string
  version: string
  url: string
  label: string
  note: string
  enabled: boolean
  /** Per-architecture links (x64 / arm64 / x86 / …). Empty → use `url`. */
  architectures: ArchRelease[]
}

export interface ReleasesConfig {
  latest_version: string
  notes: string
  platforms: PlatformRelease[]
}

export const releasesApi = {
  /** Public — the website download page and the desktop update check. */
  async get(): Promise<ReleasesConfig> {
    return request('/releases')
  },
}

// ----------------------------------------------------------------------
// Auth
// ----------------------------------------------------------------------
export interface GoogleAuthStart {
  authorization_url: string
  flow_id: string
  poll_secret?: string
  desktop: boolean
}

export interface GoogleAuthPoll {
  status: 'pending' | 'complete'
  user?: User
  token?: string | null
}

export const authApi = {
  async me(): Promise<User> {
    const r = await request<{ user: User; token?: string | null }>('/auth/me')
    // The backend returns `token: null` for /auth/me (it only issues a token at
    // login/register). Adopt it ONLY when present — otherwise we would WIPE the
    // stored desktop Bearer token on every startup/refresh, so the session
    // "expires" after a few seconds and every request then 401s.
    if (r.token) adoptSessionToken(r.token)
    return r.user
  },
  async register(username: string, email: string, password: string): Promise<User> {
    const r = await request<{ user: User; token?: string | null }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, email, password }),
    })
    adoptSessionToken(r.token)
    return r.user
  },
  async createGuest(personality: string): Promise<User> {
    const r = await request<{ user: User; token?: string | null }>('/auth/guest', {
      method: 'POST',
      body: JSON.stringify({ personality }),
    })
    adoptSessionToken(r.token)
    return r.user
  },
  async claimGuest(email: string, password: string, termsAccepted: boolean): Promise<User> {
    const r = await request<{ user: User }>('/auth/claim-guest', {
      method: 'POST',
      body: JSON.stringify({ email, password, terms_accepted: termsAccepted }),
    })
    return r.user
  },
  async login(email: string, password: string): Promise<User> {
    const r = await request<{ user: User; token?: string | null }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    })
    adoptSessionToken(r.token)
    return r.user
  },
  async startGoogle(
    intent: 'signup' | 'login',
    termsAccepted: boolean,
    personality: string,
    personalizationEnabled = true,
  ): Promise<GoogleAuthStart> {
    return request<GoogleAuthStart>('/auth/google/start', {
      method: 'POST',
      body: JSON.stringify({
        intent,
        terms_accepted: termsAccepted,
        personality,
        personalization_enabled: personalizationEnabled,
      }),
    })
  },
  async pollGoogle(flowId: string, pollSecret: string): Promise<GoogleAuthPoll> {
    const result = await request<GoogleAuthPoll>('/auth/google/poll', {
      method: 'POST',
      body: JSON.stringify({ flow_id: flowId, poll_secret: pollSecret }),
    })
    if (result.token) adoptSessionToken(result.token)
    return result
  },
  async updateUsername(username: string): Promise<User> {
    const r = await request<{ user: User }>('/auth/username', {
      method: 'PATCH',
      body: JSON.stringify({ username }),
    })
    return r.user
  },
  /** Update the display name, agent personality, personalization, and/or language. */
  async updateProfile(patch: {
    name?: string
    personality?: string
    personalization_enabled?: boolean
    preferred_language?: string
  }): Promise<User> {
    const r = await request<{ user: User }>('/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
    return r.user
  },
  /** Record explicit terms/privacy consent and finalize account setup preferences. */
  async completeOnboarding(personality: string, personalizationEnabled: boolean): Promise<User> {
    const r = await request<{ user: User }>('/auth/onboarding', {
      method: 'POST',
      body: JSON.stringify({
        personality,
        personalization_enabled: personalizationEnabled,
      }),
    })
    return r.user
  },
  async logout(): Promise<void> {
    try {
      await request('/auth/logout', { method: 'POST' })
    } finally {
      clearSessionToken()
    }
  },
  /** Verify an email address with a token from the emailed link. */
  async verifyEmail(token: string): Promise<void> {
    await request('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
  },
  /** (Re)send the verification link to an email address. Anti-enumeration: always
   *  succeeds, whether or not the account exists. */
  async resendVerification(email: string): Promise<void> {
    await request('/auth/resend-verification', {
      method: 'POST',
      body: JSON.stringify({ email }),
    })
  },
  /** Request a password-reset link for an email address. Anti-enumeration: always
   *  succeeds, whether or not the account exists. */
  async requestPasswordReset(email: string): Promise<void> {
    await request('/auth/request-password-reset', {
      method: 'POST',
      body: JSON.stringify({ email }),
    })
  },
  /** Set a new password using a token from the emailed reset link. */
  async resetPassword(token: string, password: string): Promise<void> {
    await request('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    })
  },
}

// ----------------------------------------------------------------------
// Conversations
// ----------------------------------------------------------------------
export const convApi = {
  async list(): Promise<Conversation[]> {
    return request('/conversations')
  },
  async create(): Promise<Conversation> {
    return request('/conversations', { method: 'POST' })
  },
  async get(id: number): Promise<Conversation> {
    return request(`/conversations/${id}`)
  },
  async rename(id: number, title: string): Promise<Conversation> {
    return request(`/conversations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    })
  },
  async remove(id: number): Promise<void> {
    await request(`/conversations/${id}`, { method: 'DELETE' })
  },
  async messages(id: number): Promise<Message[]> {
    return request(`/conversations/${id}/messages`)
  },
  async editMessage(convId: number, messageId: number, content: string): Promise<Message> {
    return request(`/conversations/${convId}/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    })
  },
}

// ----------------------------------------------------------------------
// Legacy-conversation migration (TEMPORARY — Part 2)
// ----------------------------------------------------------------------
export interface MigrationMessage {
  id: number
  role: string
  content: string
  created_at: number
}
export interface MigrationConversation {
  id: number
  title: string
  created_at: number
  updated_at: number
  messages: MigrationMessage[]
}
export interface MigrationExport {
  schema_version: number
  user_id: number
  exported_at: number
  conversations: MigrationConversation[]
}

/** One-time export of older conversation data for local import. */
export const migrateApi = {
  async export(): Promise<MigrationExport> {
    return request('/chat/migrate/export')
  },
}

// ----------------------------------------------------------------------
// Models & limits
// ----------------------------------------------------------------------
export const metaApi = {
  async models(): Promise<ModelInfo[]> {
    return request('/models')
  },
  async limits(): Promise<LimitInfo> {
    return request('/limits')
  },
}

// ----------------------------------------------------------------------
// Admin
// ----------------------------------------------------------------------
export interface AdminUserRow {
  id: number
  email: string
  username: string
  /** Human display name, separate from the unique username. */
  name: string
  role: string
  status: string
  email_verified: boolean
  created_at: number
  updated_at: number
}

export interface AdminModel {
  id: number
  provider: string
  model_identifier: string
  display_name: string
  enabled: boolean
  capabilities: string
  context_window?: number | null
  max_output_tokens?: number | null
  endpoint_operation: string
  endpoint_operations?: string
  input_modalities: string
  output_modalities: string
  supports_streaming: boolean
  supports_tools: boolean
  is_default: boolean
  sort_order: number
  provider_metadata?: string | null
  /** Owner-set capability score (0–100) copied from the provider's own ranking
   *  (e.g. OpenRouter). Overrides the probe-graded strength in Auto routing. */
  manual_strength?: number | null
}

export interface AdminTool {
  id: string
  display_name: string
  description: string
  enabled: boolean
  default_enabled_for_user: boolean
  max_calls_per_turn: number
  timeout_seconds: number
  settings?: string | null
}

export interface AdminStats {
  total_users: number
  active_users_30d: number
  total_requests: number
  failed_requests: number
  requests_per_model: [string, number][]
  requests_per_provider: [string, number][]
  total_input_tokens: number
  total_output_tokens: number
  recent_activity: [string, string, number][]
}

export interface AdminGuestStats {
  total: number
  active_sessions: number
  cleanup_eligible: number
  requests_24h: number
  guests: { id: number; status: string; created_at: number; requests_24h: number; active: boolean }[]
}

export interface AdminLimits {
  user_id: number
  max_concurrent_generations: number
  unlimited: boolean
}

export interface AuditRow {
  id: number
  admin_user_id: number
  action: string
  target_user_id: number | null
  details: string | null
  created_at: number
}

export interface LimitPatch {
  max_concurrent_generations?: number
  unlimited?: boolean
}

export interface AutoRouterConfig {
  effort_profile: 'auto' | 'strong' | 'fast'
  vision_bonus: number
  tool_supported_bonus: number
  tool_missing_penalty: number
  fast_bonus: number
  reasoning_bonus: number
  context_window_scale: number
  context_window_cap: number
  default_bonus: number
  sort_order_scale: number
  sort_order_cap: number
  default_tiebreak: boolean
  sort_tiebreak: boolean
  candidate_count: number
  failover_enabled: boolean
  fallback_model: string
  /** Per-effort profile overrides (replace the global profile for that level). */
  effort_profiles: {
    low?: string | null
    medium?: string | null
    high?: string | null
    ultra?: string | null
  }
  long_context_bonus: number
  long_context_threshold: number
  vision_capable_bonus: number
  soft_sort_penalty: number
  max_candidates: number
  require_configured_provider: boolean
  allow_text_fallback_for_images: boolean
  prefer_recent_model: boolean
  recent_model_bonus: number
  context_tiebreak: boolean
  order_tiebreak: boolean
  /** Exclude models whose window can't fit the turn (prompt + output reserve). */
  enforce_context_limits: boolean
  /** Output tokens reserved when checking that a model's window fits the turn. */
  context_reserve_output: number
  // ---- Measured (benchmark) signals ----
  /** Add benchmark-derived contributions (strength/speed/reliability) to ranking. */
  use_measured_scores: boolean
  /** Weight (points at score 100) for the model's MANUAL strength score. */
  strength_weight: number
  /** Weight (points at score 100) for measured throughput. */
  speed_weight: number
  /** Weight (points at score 100) for measured reliability. */
  reliability_weight: number
  /** Minimum probe samples required before a measured score is trusted. */
  min_samples_for_measured: number
  /** Hard cap on the automatic context budget for routing (tokens). Default 500k. */
  context_limit_tokens: number
}

/** A model's rolled-up benchmark scores (0..100 per axis). */
export interface BenchmarkScoreEntry {
  model_id: number
  speed: number
  reliability: number
  samples: number
  avg_latency_ms: number | null
  avg_tokens_per_sec: number | null
  updated_at: number
}

/** One raw probe sample. */
export interface BenchmarkProbeResult {
  id: number
  model_id: number
  probe_id: string
  responded: boolean
  passed: boolean
  latency_ms: number | null
  output_tokens: number | null
  tokens_per_sec: number | null
  error_class: string | null
  created_at: number
}

/** Summary returned after a manual probe sweep. */
export interface BenchmarkRunSummary {
  models: number
  probes: number
  responded: number
  passed: number
  failures: number
}

/** One admin-managed inference endpoint (secret-free view). */
export interface AdminEndpoint {
  name: string
  label: string
  base_url: string
  default_model: string
  timeout_seconds: number
  retry_count: number
  enabled: boolean
  sort_order: number
  notes: string
  extra_headers: string
  /** Per-operation request paths as a JSON object string (empty = defaults). */
  operation_paths: string
  /** Outbound User-Agent override (empty = reqwest default). */
  user_agent: string
  /** Chat API wire protocol selected for this endpoint. */
  chat_protocol: 'chat_completions' | 'responses'
  api_key_configured: boolean
  configured: boolean
  /** Number of extra rotation keys stored (beyond the primary endpoint key). */
  extra_key_count?: number
}

/** One stored API key for a provider (secret-free view). */
export interface AdminProviderKey {
  id: number
  provider: string
  label: string
  priority: number
  configured: boolean
  is_primary: boolean
}

/** Admin-tunable web search credit budgets. */
export interface WebSearchConfig {
  global_credit_limit: number
  per_user_credit_limit: number
  cache_ttl_seconds: number
  allow_cache_when_exhausted: boolean
  api_key_configured: boolean
}

/** Admin embedding-model settings (Admin → Embedding settings). The API key is
 *  never returned by the backend; `api_key` is only sent when the admin types a
 *  new one. */
export interface EmbeddingConfig {
  enabled: boolean
  endpoint: string
  model: string
  key_configured: boolean
  chunk_size: number
  chunk_overlap: number
}

/** Result of testing the configured embedding endpoint. */
export interface EmbeddingTestResult {
  ok: boolean
  dimensions: number
  latency_ms: number
}

export const adminApi = {
  async stats(): Promise<AdminStats> {
    return request('/admin/stats')
  },
  async guestStats(): Promise<AdminGuestStats> {
    return request('/admin/guests')
  },
  async users(q?: string): Promise<AdminUserRow[]> {
    const qs = q ? `?q=${encodeURIComponent(q)}` : ''
    return request(`/admin/users${qs}`)
  },
  async setRole(id: number, role: string): Promise<void> {
    await request(`/admin/users/${id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) })
  },
  async suspend(id: number): Promise<void> {
    await request(`/admin/users/${id}/suspend`, { method: 'POST' })
  },
  async reactivate(id: number): Promise<void> {
    await request(`/admin/users/${id}/reactivate`, { method: 'POST' })
  },
  async remove(id: number): Promise<void> {
    await request(`/admin/users/${id}`, { method: 'DELETE' })
  },
  async models(): Promise<AdminModel[]> {
    return request('/admin/models')
  },
  async createModel(body: {
    provider: string
    model_identifier: string
    display_name: string
    endpoint_operation: string
    endpoint_operations?: string[]
    enabled: boolean
    input_modalities: string[]
    output_modalities: string[]
    context_window?: number | null
    max_output_tokens?: number | null
    supports_streaming: boolean
    supports_tools: boolean
    sort_order: number
    /** Optional owner-set capability score (0–100). */
    manual_strength?: number | null
  }): Promise<{ id: number }> {
    return request('/admin/models', { method: 'POST', body: JSON.stringify(body) })
  },
  async updateModel(
    id: number,
    body: {
      display_name: string
      endpoint_operation: string
      endpoint_operations?: string[]
      input_modalities: string[]
      output_modalities: string[]
      context_window?: number | null
      max_output_tokens?: number | null
      supports_streaming: boolean
      supports_tools: boolean
      /** `null` clears the manual score; 0–100 sets it. */
      manual_strength?: number | null
    },
  ): Promise<void> {
    await request(`/admin/models/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
  },
  async retireModel(id: number): Promise<void> {
    await request(`/admin/models/${id}`, { method: 'DELETE' })
  },
  async setModelOrder(id: number, sort_order: number): Promise<void> {
    await request(`/admin/models/${id}/order`, { method: 'PATCH', body: JSON.stringify({ sort_order }) })
  },
  async setModelDefault(id: number): Promise<void> {
    await request(`/admin/models/${id}/default`, { method: 'PATCH', body: JSON.stringify({}) })
  },
  async testModelConnection(id: number): Promise<{ ok: boolean; note?: string }> {
    return request(`/admin/models/${id}/test`, { method: 'POST' })
  },
  async setModelEnabled(id: number, enabled: boolean): Promise<void> {
    await request(`/admin/models/${id}/enabled`, { method: 'PATCH', body: JSON.stringify({ enabled }) })
  },
  async setDefaultModel(model_id: number): Promise<void> {
    await request('/admin/models/default', { method: 'PATCH', body: JSON.stringify({ model_id }) })
  },
  async tools(): Promise<AdminTool[]> {
    return request('/admin/tools')
  },
  async setToolEnabled(tool_id: string, enabled: boolean): Promise<void> {
    await request(`/admin/tools/${tool_id}/enabled`, { method: 'PATCH', body: JSON.stringify({ enabled }) })
  },
  async toolUsage(): Promise<[string, number, number][]> {
    return request('/admin/tools/usage')
  },
  async setUserTool(userId: number, tool_id: string, enabled: boolean): Promise<void> {
    await request(`/admin/users/${userId}/tools/${tool_id}`, { method: 'PUT', body: JSON.stringify({ enabled }) })
  },
  async clearUserTool(userId: number, tool_id: string): Promise<void> {
    await request(`/admin/users/${userId}/tools/${tool_id}`, { method: 'DELETE' })
  },
  async userModels(userId: number): Promise<AdminModel[]> {
    return request(`/admin/users/${userId}/models`)
  },
  async grantModel(userId: number, model_id: number): Promise<void> {
    await request(`/admin/users/${userId}/models`, { method: 'POST', body: JSON.stringify({ model_id }) })
  },
  async revokeModel(userId: number, model_id: number): Promise<void> {
    await request(`/admin/users/${userId}/models/${model_id}`, { method: 'DELETE' })
  },
  async revokeAllModels(userId: number): Promise<void> {
    await request(`/admin/users/${userId}/models`, { method: 'DELETE' })
  },
  async getLimits(userId: number): Promise<AdminLimits> {
    return request(`/admin/users/${userId}/limits`)
  },
  async updateLimits(userId: number, patch: LimitPatch): Promise<void> {
    await request(`/admin/users/${userId}/limits`, { method: 'PATCH', body: JSON.stringify(patch) })
  },
  async audit(): Promise<AuditRow[]> {
    return request('/admin/audit')
  },
  async getSetting(key: string): Promise<{ key: string; value: string }> {
    return request(`/admin/settings/${key}`)
  },
  async setSetting(key: string, value: string): Promise<void> {
    await request(`/admin/settings/${key}`, { method: 'PATCH', body: JSON.stringify({ value }) })
  },
  /** App release / download metadata (admin-only). */
  async getReleases(): Promise<ReleasesConfig> {
    return request('/admin/releases')
  },
  async setReleases(config: ReleasesConfig): Promise<ReleasesConfig> {
    return request('/admin/releases', { method: 'PATCH', body: JSON.stringify(config) })
  },
  async getAutoConfig(): Promise<AutoRouterConfig> {
    return request('/admin/auto')
  },
  async setAutoConfig(config: AutoRouterConfig): Promise<AutoRouterConfig> {
    return request('/admin/auto', { method: 'PATCH', body: JSON.stringify(config) })
  },
  /** The administrator-approved Auto candidates, in PICK-PRIORITY order
   *  (first entry = first choice). The order is preserved on save. */
  async getAutoModels(): Promise<number[]> {
    return request('/admin/auto/models')
  },
  async setAutoModels(modelIds: number[]): Promise<number[]> {
    return request('/admin/auto/models', {
      method: 'PUT',
      body: JSON.stringify({ model_ids: modelIds }),
    })
  },
  // ---- Benchmark (auto probe) ----
  /** Rolled-up benchmark scores for every model. */
  async getBenchmarkScores(): Promise<BenchmarkScoreEntry[]> {
    return request('/admin/auto/scores')
  },
  /** Recent raw probe samples, optionally filtered to one model. */
  async getBenchmarkProbeResults(modelId?: number): Promise<BenchmarkProbeResult[]> {
    const qs = modelId != null ? `?model_id=${modelId}` : ''
    return request(`/admin/auto/probe-results${qs}`)
  },
  /** Manually trigger a full probe sweep. Runs immediately and returns a summary. */
  async runBenchmarkNow(): Promise<BenchmarkRunSummary> {
    return request('/admin/auto/probe', { method: 'POST' })
  },
  /** Stream a full probe sweep with live progress + a ranked result.
   *  `onProbe` fires per finished (model, probe); `onComplete` fires once with
   *  the ranked per-model scores when the sweep finishes. Returns a cancel fn. */
  streamBenchmarkNow(handlers: {
    onStart?: (models: { model_id: number; provider: string; identifier: string }[]) => void
    onProbe?: (p: { model_ref: string; probe_id: string; responded: boolean; passed: boolean }) => void
    onComplete?: (r: {
      summary: BenchmarkRunSummary
      ranking: Array<{ model_id: number; strength: number; speed: number; reliability: number; samples: number; avg_latency_ms: number | null; avg_tokens_per_sec: number | null }>
    }) => void
    onError?: (e: Error) => void
  }): () => void {
    const controller = new AbortController()
    ;(async () => {
      try {
        const res = await fetch(`${BASE}/admin/auto/probe`, {
          credentials: CREDENTIALS,
          headers: authHeaders(),
          signal: controller.signal,
        })
        if (!res.ok) throw new ApiError(res.status, 'stream', `Benchmark stream failed (${res.status})`)
        const reader = res.body?.getReader()
        if (!reader) throw new Error('No response body for benchmark stream')
        const decoder = new TextDecoder()
        let buffer = ''
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          // Emit whole LF (or CRLF) frames as they arrive.
          let boundary = buffer.search(/\r\n\r\n|\n\n/)
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + (buffer.slice(boundary, boundary + 4) === '\r\n\r\n' ? 4 : 2))
            handleStreamFrame(frame, handlers)
            boundary = buffer.search(/\r\n\r\n|\n\n/)
          }
        }
        if (buffer.trim()) handleStreamFrame(buffer, handlers)
      } catch (e) {
        if (!controller.signal.aborted) handlers.onError?.(e instanceof Error ? e : new Error(String(e)))
      }
    })()
    return () => controller.abort()
  },
  // ---- Inference endpoints (unified provider administration) ----
  async endpoints(): Promise<AdminEndpoint[]> {
    return request('/admin/providers')
  },
  async createEndpoint(body: Partial<AdminEndpoint> & { name: string; api_key?: string }): Promise<AdminEndpoint> {
    return request('/admin/providers', { method: 'POST', body: JSON.stringify(body) })
  },
  async updateEndpoint(name: string, body: Partial<AdminEndpoint> & { api_key?: string }): Promise<AdminEndpoint> {
    return request(`/admin/providers/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(body) })
  },
  async deleteEndpoint(name: string): Promise<void> {
    await request(`/admin/providers/${encodeURIComponent(name)}`, { method: 'DELETE' })
  },
  async testEndpoint(name: string): Promise<{ ok: boolean; note?: string }> {
    return request(`/admin/providers/${encodeURIComponent(name)}/test`, { method: 'POST' })
  },
  // ---- Multiple API keys per provider (Auto mode rotates through them) ----
  async providerKeys(name: string): Promise<AdminProviderKey[]> {
    return request(`/admin/providers/${encodeURIComponent(name)}/keys`)
  },
  async addProviderKey(
    name: string,
    body: { api_key: string; label?: string; priority?: number },
  ): Promise<AdminProviderKey> {
    return request(`/admin/providers/${encodeURIComponent(name)}/keys`, {
      method: 'POST',
      body: JSON.stringify({ provider: name, ...body }),
    })
  },
  async deleteProviderKey(name: string, keyId: number): Promise<void> {
    await request(`/admin/providers/${encodeURIComponent(name)}/keys/${keyId}`, { method: 'DELETE' })
  },
  async setProviderKeyPriority(name: string, keyId: number, priority: number): Promise<void> {
    await request(`/admin/providers/${encodeURIComponent(name)}/keys/${keyId}`, {
      method: 'PATCH',
      body: JSON.stringify({ priority }),
    })
  },
  // ---- Web search credit budgets ----
  async getWebSearchConfig(): Promise<WebSearchConfig> {
    return request('/admin/web-search')
  },
  async setWebSearchConfig(config: WebSearchConfig): Promise<WebSearchConfig> {
    return request('/admin/web-search', { method: 'PATCH', body: JSON.stringify(config) })
  },
  // ---- Embedding model (document Q&A) ----
  async getEmbeddingConfig(): Promise<EmbeddingConfig> {
    return request('/admin/embedding')
  },
  async setEmbeddingConfig(config: Omit<EmbeddingConfig, 'key_configured'> & { api_key?: string }): Promise<EmbeddingConfig> {
    return request('/admin/embedding', { method: 'PATCH', body: JSON.stringify(config) })
  },
  async testEmbedding(): Promise<EmbeddingTestResult> {
    return request('/admin/embedding/test', { method: 'POST' })
  },
  async clearEmbeddingChunks(): Promise<void> {
    await request('/admin/embedding/chunks', { method: 'DELETE' })
  },
}
// ----------------------------------------------------------------------
// Streaming chat (Server-Sent Events)
// ----------------------------------------------------------------------
export interface StreamUpdate {
  type:
    | 'delta'
    | 'answer_reset'
    | 'thinking'
    | 'activity'
    | 'tool'
    | 'image'
    | 'done'
    | 'error'
    | 'ask_user'
    | 'model'
    | 'heartbeat'
    | 'reconnecting'
  text?: string
  status?: string
  message_id?: number
  content?: string
  /** Why the provider ended the stream: 'stop' | 'length' | 'incomplete'. */
  finish_reason?: string
  /** A short, user-facing explanation for a non-success terminal (e.g. why the
   *  turn produced no answer). */
  reason?: string
  /** Provider-reported reasoning (thinking) token count, when it reports one.
   *  Content-free metadata — proves whether an effort level actually reasoned. */
  reasoning_tokens?: number
  /** Provider-reported counters for the last inference pass. */
  input_tokens?: number
  output_tokens?: number
  /** Source for the final prompt usage count: provider or estimated fallback. */
  input_usage_source?: 'provider' | 'estimated'
  /** Tool activity event payload (name + lifecycle status). */
  tool?: ToolActivity
  /** A generated/edited image (data URL or url) produced by an image tool. */
  image?: string
  /** A model-generated "what am I doing" progress title. */
  activity?: string
  /** ask_user pause: the assistant asked the user a question and is waiting. */
  askUser?: {
    pending_id: string
    request_id?: string
    question: string
    options: string[]
    allow_free_text: boolean
    conversation_id?: number
  }
  /** Resolved model's friendly display name (Auto mode) emitted before streaming. */
  display?: string
  /** Human-readable explanation for a terminal `error` event (provider failure,
   *  insufficient credit, …). Never rendered raw HTML. */
  message?: string
}

/** A tool started / finished during the assistant turn, for the activity UI. */
export interface ToolActivity {
  id: string
  name: string
  status: 'start' | 'success' | 'error'
  /** Serialized result text, present on success/error. */
  result?: string
  /** Concise user-facing result; `result` may include model-only retry guidance. */
  display_result?: string
  /** The arguments the model proposed (used to build a plain-language line, e.g.
   *  "Searching the web for …"). Never rendered raw. */
  args?: Record<string, unknown>
  /** When this is a subagent delegate invocation, its live status (role, state). */
  subagent?: {
    call_id: string
    role: string
    /** queued | running | completed | failed | timed_out */
    status: string
    message?: string
    retryable?: boolean
    /** Bounded preview of the completed subagent's output (present on success). */
    output?: string
    /** Incremental content delta (live answer text). */
    delta?: string
    /** Incremental thinking delta (live reasoning text). */
    thinking?: string
    /** Tool call start/update. */
    tool_call?: {
      id: string
      name: string
      /** start | success | error */
      status: string
      arguments?: string
      result?: string
    }
  }
}

/**
 * Stream a chat completion. Calls `onEvent` for every SSE event.
 * Returns a `cancel` function the caller can invoke to abort.
 */
export function streamChat(
  conversationId: number,
  model: string,
  content: string,
  onEvent: (u: StreamUpdate) => void,
  onError: (e: Error) => void,
  opts?: { thinking_level?: string; auto_variant?: string; think_more?: boolean; attachments?: AttachmentInput[] },
): () => void {
  return streamSse(
    '/chat/stream',
    {
      conversation_id: conversationId,
      model,
      content,
      thinking_level: opts?.thinking_level,
      auto_variant: opts?.auto_variant,
      think_more: opts?.think_more ?? false,
      attachments: opts?.attachments?.length ? opts.attachments : undefined,
      platform: clientPlatform(),
    },
    onEvent,
    onError,
  )
}

export interface AttachmentInput {
  /** Stable id so the model can reference this file in view_attachment / edit tools. */
  id?: string
  name: string
  mime: string
  size: number
  dataUrl: string
}

export interface ContextMsg {
  role: 'user' | 'assistant' | 'system'
  content: string
}

/**
 * Stateless inference for local-first conversations. The client owns the
 * conversation (IndexedDB) and supplies its context; the backend runs inference
 * in memory and persists nothing. Same SSE shape as `streamChat`.
 */
export function inferChat(
  conversationId: string,
  model: string,
  content: string,
  context: ContextMsg[],
  onEvent: (u: StreamUpdate) => void,
  onError: (e: Error) => void,
  opts?: { thinking_level?: string; auto_variant?: string; attachments?: AttachmentInput[]; tools_enabled?: boolean; max_output_tokens?: number; omit_platform?: boolean; workspace_agent_mode?: 'plan' | 'ask' | 'auto' | 'yolo' },
): () => void {
  // The endpoint appends `content`. Older context builders include it last too.
  // Remove only that exact trailing copy, never a similar earlier user message.
  const prior = context.at(-1)?.role === 'user' && context.at(-1)?.content === content ? context.slice(0, -1) : context
  return streamSse(
    '/chat/infer',
    {
      conversation_id: conversationId,
      model,
      content,
      thinking_level: opts?.thinking_level,
      auto_variant: opts?.auto_variant,
      context: prior,
      tools_enabled: opts?.tools_enabled,
      max_output_tokens: opts?.max_output_tokens,
      workspace_agent_mode: opts?.workspace_agent_mode,
      attachments: opts?.attachments?.length ? opts.attachments : undefined,
      platform: opts?.omit_platform ? undefined : clientPlatform(),
    },
    onEvent,
    onError,
  )
}

/**
 * Shared SSE streaming driver: POST `body` to `${BASE}${path}`, parse the SSE
 * lines incrementally into `StreamUpdate`s, and abort via the returned cancel fn.
 */
/** Parse one SSE frame of the benchmark stream and route it to the handlers.
 *  Frames are `event: <name>\ndata: <json>\n\n`. */
function handleStreamFrame(
  frame: string,
  handlers: {
    onStart?: (models: { model_id: number; provider: string; identifier: string }[]) => void
    onProbe?: (p: { model_ref: string; probe_id: string; responded: boolean; passed: boolean }) => void
    onComplete?: (r: {
      summary: BenchmarkRunSummary
      ranking: Array<{ model_id: number; strength: number; speed: number; reliability: number; samples: number; avg_latency_ms: number | null; avg_tokens_per_sec: number | null }>
    }) => void
    onError?: (e: Error) => void
  },
): void {
  const lines = frame.split('\n')
  let event = ''
  let data = ''
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  if (!event || !data) return
  try {
    const json = JSON.parse(data)
    if (event === 'start' && handlers.onStart && Array.isArray(json.models)) {
      handlers.onStart(json.models)
    } else if (event === 'probe' && handlers.onProbe) {
      handlers.onProbe({
        model_ref: json.model_ref,
        probe_id: json.probe_id,
        responded: Boolean(json.responded),
        passed: Boolean(json.passed),
      })
    } else if (event === 'complete' && handlers.onComplete) {
      handlers.onComplete({
        summary: json.summary,
        ranking: json.ranking ?? [],
      })
    } else if (event === 'error' && handlers.onError) {
      handlers.onError(new Error(json.message ?? 'benchmark failed'))
    }
  } catch {
    /* ignore a malformed frame */
  }
}

function streamSse(
  path: string,
  body: Record<string, unknown>,
  onEvent: (u: StreamUpdate) => void,
  onError: (e: Error) => void,
): () => void {
  const controller = new AbortController()
  let done = false
  const turnToolHandler = localToolHandler
  const pendingToolIds = new Set<string>()
  const cleanupTools = () => {
    for (const id of pendingToolIds) localToolDeliveryFailures.delete(id)
    pendingToolIds.clear()
  }

  ;(async () => {
    // An inference POST can execute tools even if its response headers never
    // reach us. Without server-side idempotency, a fetch rejection is NOT proof
    // that nothing happened. Never replay the turn; upstream failover stays on
    // the backend before tool execution, and partial answers remain recoverable.
    let sawContent = false

    const runOnce = async (): Promise<boolean> => {
      // A backend terminal is authoritative; raw transport EOF is not success.
      let terminal = false
      try {
        // Attach the session token as a Bearer header when present (desktop/Tauri
        // flows carry auth this way; the browser web app also works via the
        // HttpOnly cookie through `credentials: include`). Without it, a
        // cross-site stream request is unauthenticated.
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`
        const res = await fetch(`${BASE}${path}`, {
          method: 'POST',
          credentials: CREDENTIALS,
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        })

        if (!res.ok) {
          let code = 'stream'
          let message = `Stream failed (${res.status})`
          try {
            const b = await res.json()
            code = b?.error?.code ?? code
            message = b?.error?.message ?? message
          } catch {
            /* ignore */
          }
          if (res.status === 401) { clearSessionToken(); unauthorizedHandler?.() }
          throw new ApiError(res.status, code, message)
        }

        sawContent = true
        const reader = res.body?.getReader()
        if (!reader) {
          throw new Error('No response body for stream')
        }
        const decoder = new TextDecoder()
        let buffer = ''
        let terminalSeen = false
        const startedAt = import.meta.env.DEV ? performance.now() : 0
        let firstDeltaAt = 0
        // Dev-only, content-free diagnostics (Part 9): event counts + terminal state.
        const diag = { deltas: 0, thinking: 0, done: false, error: false, bytes: 0 }

        // Wrap onEvent so that a backend terminal event (`done`/`error`) stops the
        // reader loop: a proxy/upstream may otherwise keep the SSE open with
        // heartbeats after the model has finished, which previously left the UI in
        // a permanent loading state.
        const emit: typeof onEvent = (u) => {
          if (done || terminalSeen) return
          if (u.type === 'done' || u.type === 'error') {
            terminalSeen = true
            diag.done = true
            diag.error = u.type === 'error'
          }
          if (u.type === 'delta') diag.deltas++
          if (u.type === 'thinking') diag.thinking++
          onEvent(u)
        }

        const dispatchTool = (req: LocalToolRequest) => {
          if (done || terminalSeen || pendingToolIds.has(req.request_id)) return
          pendingToolIds.add(req.request_id)
          localToolDeliveryFailures.set(req.request_id, (message) => {
            emit({ type: 'error', status: 'local_tool_delivery_error', message })
            controller.abort()
          })
          void Promise.resolve().then(() => {
            if (done || terminalSeen) return
            if (!turnToolHandler) return postToolResult(req.request_id, { error: 'Local tool execution is unavailable in this session' })
            return turnToolHandler(req)
          }).catch(() => {
            if (!done && !terminalSeen) return postToolResult(req.request_id, { error: 'The local tool failed to execute; inspect the failure before retrying' })
          })
        }
        while (!done && !terminalSeen) {
          const { value, done: streamDone } = await reader.read()
          if (done || streamDone || terminalSeen) break
          diag.bytes += value.byteLength
          buffer += decoder.decode(value, { stream: true })
          // Parse either LF or CRLF frame boundaries in arrival order. A single
          // scanner avoids leaving a complete CRLF frame buffered when a later LF
          // boundary is also present in the same network chunk (or vice versa).
          while (!terminalSeen) {
            const lfEnd = buffer.indexOf('\n\n')
            const crlfEnd = buffer.indexOf('\r\n\r\n')
            if (lfEnd === -1 && crlfEnd === -1) break

            const useCrlf = crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)
            const frameEnd = useCrlf ? crlfEnd : lfEnd
            const delimiterLength = useCrlf ? 4 : 2
            const frame = buffer.slice(0, frameEnd)
            buffer = buffer.slice(frameEnd + delimiterLength)
            const emitted = handleFrame(frame, emit, dispatchTool)
            if (emitted && firstDeltaAt === 0 && import.meta.env.DEV) {
              firstDeltaAt = performance.now()
              console.log(
                `[sing-ai] first content event received at ${Math.round(performance.now() - startedAt)}ms after request sent`,
              )
            }
          }
        }
        // Final frame if the stream ended without a trailing blank line.
        if (!done && !terminalSeen && buffer.trim()) handleFrame(buffer, emit, dispatchTool)
        if (import.meta.env.DEV) {
          console.log(`[sing-ai] stream done: ${JSON.stringify({ ...diag, bytes: diag.bytes, firstDeltaMs: firstDeltaAt ? Math.round(firstDeltaAt - startedAt) : null, terminalSeen })}`)
        }
        // Transport loss is not the model choosing to finish.
        if (done) return true
        if (!terminalSeen) throw new Error('The response stream ended before completion. Your partial answer is preserved.')
        // Release the connection immediately at the terminal event. Without this,
        // the SSE socket stays open on the backend's 30s keep-alive and the turn's
        // resources are not released promptly (helped keep the generating
        // indicator / in-flight generation alive after a finished answer). Silent:
        // we already delivered the terminal to `onEvent`, so suppress the AbortError.
        if (terminalSeen) {
          controller.abort()
        }
        terminal = true
      } catch (e) {
        // A deliberate terminal abort is not an error; surface only genuine failures.
        if (done || (controller.signal.aborted && isTerminalAbort(e))) {
          return true
        }
        throw e
      }
      return terminal
    }

    try {
      await runOnce()
    } catch (e) {
      if (!done && !(controller.signal.aborted && isTerminalAbort(e))) {
        if (sawContent && !(e instanceof ApiError)) {
          onEvent({ type: 'reconnecting', status: 'Connection lost — your partial answer is preserved.' })
        }
        onError(e instanceof Error ? e : new Error(String(e)))
      }
    } finally {
      done = true
      cleanupTools()
      // Also close an interrupted response, not only explicit done/error paths.
      controller.abort()
    }
  })()

  return () => {
    done = true
    cleanupTools()
    controller.abort()
  }
}

/**
 * Handler for backend `client_tool_request` events (local-data tool bridge).
 * Registered by the app; when a client_tool_request arrives over SSE, `handleLine`
 * invokes it to execute the tool against IndexedDB and post the result back.
 */
export interface LocalToolRequest {
  request_id: string
  tool_call_id?: string
  tool_id: string
  args: Record<string, unknown>
}
type LocalToolHandler = (req: LocalToolRequest) => void | Promise<unknown>
let localToolHandler: LocalToolHandler | null = null
// Bound to the stream which owns the pending call; delivery failure ends only
// that stream, never another account/conversation's generation.
const localToolDeliveryFailures = new Map<string, (message: string) => void>()

/** Set (or clear) the handler that executes local-data tools on the client. */
export function setLocalToolHandler(fn: LocalToolHandler | null): void {
  localToolHandler = fn
}

/** The currently registered local tool handler. */
export function getLocalToolHandler(): LocalToolHandler | null {
  return localToolHandler
}

/** Post a local tool result back to the backend for the pending turn request. */
export async function postToolResult(requestId: string, result: unknown): Promise<boolean> {
  let body: string
  try { body = JSON.stringify({ request_id: requestId, result }) } catch {
    body = JSON.stringify({ request_id: requestId, result: { error: 'The tool returned a non-serializable result' } })
  }
  if (new TextEncoder().encode(body).length > 128 * 1024) {
    body = JSON.stringify({ request_id: requestId, result: { error: 'The tool result is too large. Read a smaller range or limit command output; do not repeat a state-changing operation.' } })
  }
  // Only delivery is retried, NEVER the operation. Request ids are consume-once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      const res = await fetch(`${BASE}/chat/tool-result`, {
        method: 'POST', credentials: CREDENTIALS, headers: jsonAuthHeaders(), body, signal: controller.signal,
      })
      if (res.ok || res.status === 204) { localToolDeliveryFailures.delete(requestId); return true }
      if (res.status === 401) { clearSessionToken(); unauthorizedHandler?.() }
      if (res.status < 500 && res.status !== 429) break
    } catch { /* A lost acknowledgement may be retried with the SAME request id. */ }
    finally { clearTimeout(timer) }
  }
  const fail = localToolDeliveryFailures.get(requestId)
  localToolDeliveryFailures.delete(requestId)
  fail?.('The local tool result could not be delivered. Partial work is preserved; check the connection before continuing. The operation was not rerun.')
  return false
}

/**
 * Process one complete SSE frame (e.g. `event: delta\ndata: Hello\ndata:  world\n\n`).
 * Accumulates ALL `data:` fields of the frame, joining them with `\n` (per the SSE
 * spec), so content that legitimately contains line breaks is reconstructed exactly
 * and never split across separate events. Returns `true` if it emitted a content
 * update. Never appends raw SSE metadata to content.
 */
function handleFrame(frame: string, onEvent: (u: StreamUpdate) => void, dispatchTool?: (req: LocalToolRequest) => void): boolean {
  // Normalize trailing CR from CRLF line endings.
  const lines = frame.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  let event = 'message'
  const dataChunks: string[] = []
  for (const line of lines) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      // SSE: a single space after `data:` is a field separator and is dropped;
      // any additional leading whitespace is part of the data.
      const raw = line.slice(5)
      dataChunks.push(raw.startsWith(' ') ? raw.slice(1) : raw)
    }
    // `id:`, `retry:`, comments (`:`) are ignored — they are never content.
  }
  // SSE spec: multi-line data fields concatenate with a single `\n`.
  const payload = dataChunks.join('\n')
  if (payload.length === 0) {
    // A comment-only frame is the server's keep-alive. It carries no content, but
    // it proves the connection is alive — the UI uses it to tell "the model is
    // still working" from "the stream died", instead of looking frozen.
    if (lines.some((l) => l.startsWith(':'))) onEvent({ type: 'heartbeat' })
    return false
  }

  if (event === 'delta') {
    onEvent({ type: 'delta', text: payload })
    return true
  } else if (event === 'answer_reset') {
    // The backend started a new generation pass that will produce the answer.
    // Everything streamed so far is superseded, so the client must replace it.
    onEvent({ type: 'answer_reset' })
    return false
  } else if (event === 'thinking') {
    onEvent({ type: 'thinking', text: payload })
    return true
  } else if (event === 'model') {
    // The backend resolved the model (Auto mode). `payload` is { display } — the
    // friendly name, never the internal provider id.
    try {
      const parsed = JSON.parse(payload)
      onEvent({ type: 'model', display: String(parsed.display ?? '') })
    } catch {
      /* malformed — ignore */
    }
    return true
  } else if (event === 'activity') {
    onEvent({ type: 'activity', activity: payload })
    return false
  } else if (event === 'tool') {
    try {
      const parsed = JSON.parse(payload)
      const subagent = parsed.subagent
        ? {
            call_id: String(parsed.subagent.call_id ?? ''),
            role: String(parsed.subagent.role ?? ''),
            status: String(parsed.subagent.status ?? ''),
            message: parsed.subagent.message ? String(parsed.subagent.message) : undefined,
            retryable: typeof parsed.subagent.retryable === 'boolean' ? parsed.subagent.retryable : undefined,
            output: parsed.subagent.output ? String(parsed.subagent.output) : undefined,
            delta: parsed.subagent.delta ? String(parsed.subagent.delta) : undefined,
            thinking: parsed.subagent.thinking ? String(parsed.subagent.thinking) : undefined,
            tool_call: parsed.subagent.tool_call ? {
              id: String(parsed.subagent.tool_call.id ?? ''),
              name: String(parsed.subagent.tool_call.name ?? ''),
              status: String(parsed.subagent.tool_call.status ?? ''),
              arguments: parsed.subagent.tool_call.arguments ? String(parsed.subagent.tool_call.arguments) : undefined,
              result: parsed.subagent.tool_call.result ? String(parsed.subagent.tool_call.result) : undefined,
            } : undefined,
          }
        : undefined
      onEvent({
        type: 'tool',
        tool: {
          id: parsed.id ?? '',
          name: parsed.name ?? 'tool',
          status: parsed.status === 'error' ? 'error' : parsed.status === 'success' ? 'success' : 'start',
          result: parsed.result,
          display_result: parsed.display_result,
          // The proposed arguments let the UI name the work in plain language
          // ("Searching the web for …"). Dropping them made every search render as
          // a bare "Searching the web", so two different searches looked identical.
          args: parsed.args && typeof parsed.args === 'object' ? parsed.args : undefined,
          subagent,
        },
      })
    } catch {
      /* ignore malformed tool event */
    }
    return false
  } else if (event === 'client_tool_request') {
    // A local-data tool (personal memory / conversation search) that the browser
    // must execute against the user's IndexedDB (Part 1 bridge), then post back.
    try {
      const parsed = JSON.parse(payload)
      const reqId = parsed.request_id as string
      const toolCallId = typeof parsed.tool_call_id === 'string' ? parsed.tool_call_id : undefined
      const toolId = parsed.tool_id as string
      const args = parsed.args ?? {}
      if (reqId && toolId) dispatchTool?.({ request_id: reqId, tool_call_id: toolCallId, tool_id: toolId, args })
    } catch {
      /* ignore malformed event */
    }
    return false
  } else if (event === 'image') {
    // Payload is either a bare URL or {"b64": "<base64>", "mime": "image/jpeg"}.
    let src = payload
    if (payload.startsWith('{')) {
      try {
        const parsed = JSON.parse(payload)
        const b64 = typeof parsed.b64 === 'string' ? parsed.b64 : ''
        if (!b64) return false
        const mime = typeof parsed.mime === 'string' ? parsed.mime : 'image/png'
        src = `data:${mime};base64,${b64}`
      } catch {
        return false
      }
    }
    if (!src) return false
    onEvent({ type: 'image', image: src })
    return false
  } else if (event === 'ask_user') {
    try {
      const p = JSON.parse(payload)
      onEvent({
        type: 'ask_user',
        askUser: {
          pending_id: String(p.pending_id ?? ''),
          request_id: typeof p.request_id === 'string' ? p.request_id : undefined,
          question: String(p.question ?? ''),
          options: Array.isArray(p.options) ? p.options.map(String) : [],
          allow_free_text: p.allow_free_text !== false,
          conversation_id: p.conversation_id,
        },
      })
    } catch {
      /* ignore malformed ask_user event */
    }
    return false
  } else if (event === 'done') {
    try {
      const parsed = JSON.parse(payload)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.status !== 'string') throw new Error('Invalid completion event')
      onEvent({ type: 'done', status: parsed.status, message_id: parsed.message_id, content: parsed.content, finish_reason: parsed.finish_reason, reasoning_tokens: parsed.reasoning_tokens ?? undefined, input_tokens: parsed.input_tokens ?? undefined, output_tokens: parsed.output_tokens ?? undefined, input_usage_source: parsed.input_usage_source === 'provider' ? 'provider' : parsed.input_usage_source === 'estimated' ? 'estimated' : undefined, reason: parsed.reason ?? undefined })
    } catch {
      onEvent({ type: 'error', status: 'stream_error', message: 'The completion event was invalid. Your partial answer is preserved.' })
    }
    return false
  } else if (event === 'error') {
    // A terminal backend error (provider failure, insufficient credit, …). The
    // payload carries a human-readable `message` so the UI can explain what
    // happened instead of showing a generic failure.
    let status = 'error'
    let message: string | undefined
    try {
      const parsed = JSON.parse(payload)
      status = String(parsed.status ?? 'error')
      message = parsed.message ? String(parsed.message) : undefined
    } catch {
      /* non-JSON error payload — keep the generic status */
    }
    onEvent({ type: 'error', status, message })
    return false
  }
  return false
}

// ----------------------------------------------------------------------
// Formatting helpers
// ----------------------------------------------------------------------
export function formatRelativeTime(epochSec: number): string {
  const now = Date.now() / 1000
  const diff = Math.max(0, now - epochSec)
  if (diff < 60) return 'just now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`
  return new Date(epochSec * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function formatDateTime(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
// ---- Usage & credit (Phase 3) ----

/** Micro-credits per credit (mirrors the backend constant). */
export const MICRO_CREDITS_PER_CREDIT = 1_000_000

/** Format micro-credits as a credit string with up to 4 decimals. */
export function formatCredits(micro: number): string {
  const v = micro / MICRO_CREDITS_PER_CREDIT
  return v.toLocaleString(undefined, { maximumFractionDigits: 4 })
}

export interface CreditConfig {
  default_monthly_allowance: number
  warning_threshold_pct: number
}

export interface CreditInitPreview {
  period_key: string
  accounts: number
  amount_per_account: number
}

export interface CreditInitResult {
  accounts_initialized: number
  credits_granted: number
}

export interface ModelRate {
  model_key: string
  rate_version: number
  input_credits_per_1k: number
  output_credits_per_1k: number
  cached_input_credits_per_1k: number
}

export interface AdminBalance {
  user_id: number
  available: number
  reserved: number
  credits_used: number
  input_tokens: number
  output_tokens: number
  monthly_allowance: number
  allowance_enabled: boolean
  period_key: string
  period_reset_at: number
}

export interface UsageRecord {
  id: number
  request_id: string
  user_id: number
  model_id: number | null
  provider: string
  model_identifier: string
  requested_model: string
  auto_routed: boolean
  pass_index: number
  pass_kind: string
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  reasoning_tokens: number
  usage_source: string
  rate_version: number
  input_rate: number
  output_rate: number
  cached_input_rate: number
  weighted_credits: number
  created_at: number
}

export interface LedgerEntry {
  id: number
  entry_type: string
  amount: number
  lot_id: number | null
  reservation_id: string | null
  request_id: string | null
  details: string | null
  created_at: number
}

export interface OverageRow {
  id: number
  user_id: number
  request_id: string
  reservation_id: string | null
  amount: number
  created_at: number
}

export interface WalletSummary {
  available: number
  reserved: number
  monthly_allowance: number
  allowance_enabled: boolean
  period_key: string
  period_reset_at: number
  warning_threshold_pct: number
  input_tokens: number
  output_tokens: number
  credits_used: number
  credits_remaining: number
  allowance_consumed_pct: number
}

export interface ModelUsageTotal {
  /** USER-FACING display name only — the backend never returns the internal
   *  provider id or model identifier to regular users. */
  display_name: string
  input_tokens: number
  output_tokens: number
  credits: number
  passes: number
  estimated_passes: number
}

export interface ActiveGrant {
  id: number
  source: string
  remaining: number
  original_amount: number
  expires_at: number | null
  note: string | null
}

export interface MyUsage {
  summary: WalletSummary
  by_model: ModelUsageTotal[]
  grants: ActiveGrant[]
}

export const usageApi = {
  async mine(): Promise<MyUsage> {
    return request('/usage')
  },
}

export const creditAdminApi = {
  async config(): Promise<CreditConfig> {
    return request('/admin/credit/config')
  },
  async setConfig(patch: Partial<CreditConfig>): Promise<CreditConfig> {
    return request('/admin/credit/config', { method: 'PATCH', body: JSON.stringify(patch) })
  },
  async initPreview(): Promise<CreditInitPreview> {
    return request('/admin/credit/init/preview')
  },
  async runInit(): Promise<CreditInitResult> {
    return request('/admin/credit/init', { method: 'POST' })
  },
  async rates(): Promise<ModelRate[]> {
    return request('/admin/credit/rates')
  },
  async publishRate(body: {
    model_key: string
    input_credits_per_1k: number
    output_credits_per_1k: number
    cached_input_credits_per_1k?: number
  }): Promise<ModelRate> {
    return request('/admin/credit/rates', { method: 'POST', body: JSON.stringify(body) })
  },
  async overages(): Promise<OverageRow[]> {
    return request('/admin/credit/overages')
  },
  async balance(userId: number): Promise<AdminBalance> {
    return request(`/admin/users/${userId}/balance`)
  },
  async setAllowance(userId: number, monthly_amount: number, enabled: boolean): Promise<void> {
    await request(`/admin/users/${userId}/allowance`, {
      method: 'PUT',
      body: JSON.stringify({ monthly_amount, enabled }),
    })
  },
  async grant(userId: number, amount: number, expires_at?: number | null, note?: string): Promise<void> {
    await request(`/admin/users/${userId}/credit/grant`, {
      method: 'POST',
      body: JSON.stringify({ amount, expires_at: expires_at ?? null, note }),
    })
  },
  async adjust(userId: number, amount: number, note?: string): Promise<void> {
    await request(`/admin/users/${userId}/credit/adjust`, {
      method: 'POST',
      body: JSON.stringify({ amount, note }),
    })
  },
  async revokeLot(userId: number, lotId: number): Promise<void> {
    await request(`/admin/users/${userId}/credit/lots/${lotId}`, { method: 'DELETE' })
  },
  async usage(userId: number): Promise<UsageRecord[]> {
    return request(`/admin/users/${userId}/usage`)
  },
  async ledger(userId: number): Promise<LedgerEntry[]> {
    return request(`/admin/users/${userId}/ledger`)
  },
}

// ---------------------------------------------------------------------------
// Message feedback (like / dislike)
// ---------------------------------------------------------------------------
export interface FeedbackSummary {
  likes: number
  dislikes: number
  recent: Array<{ rating: 'like' | 'dislike'; reason?: string; model?: string; created_at: number }>
}

export const feedbackApi = {
  /** Rate an assistant message. Omit `rating`'s counterpart by re-rating. */
  async rate(
    conversationId: string,
    messageId: string,
    rating: 'like' | 'dislike',
    reason?: string,
    model?: string,
  ): Promise<void> {
    await request('/feedback', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: conversationId, message_id: messageId, rating, reason, model }),
    })
  },
  async clear(conversationId: string, messageId: string): Promise<void> {
    await request('/feedback', {
      method: 'DELETE',
      body: JSON.stringify({ conversation_id: conversationId, message_id: messageId }),
    })
  },
  /** Admin: aggregate like/dislike stats + the latest free-text reasons. */
  async summary(): Promise<FeedbackSummary> {
    return request('/admin/feedback/summary')
  },
}

// ---------------------------------------------------------------------------
// Support messages (user → admins)
// ---------------------------------------------------------------------------
export interface SupportMessage {
  id: number
  user_id?: number
  subject: string
  body: string
  status: 'open' | 'resolved' | 'dismissed'
  admin_note?: string
  created_at: number
  username?: string
}

export const supportApi = {
  async submit(subject: string, body: string): Promise<{ id: number }> {
    return request('/support', { method: 'POST', body: JSON.stringify({ subject, body }) })
  },
  async mine(): Promise<{ messages: SupportMessage[] }> {
    return request('/support/mine')
  },
  /** Admin inbox. */
  async list(status: 'open' | 'resolved' | 'dismissed' = 'open'): Promise<{ messages: SupportMessage[] }> {
    return request(`/admin/support?status=${encodeURIComponent(status)}`)
  },
  async resolve(id: number, status: 'open' | 'resolved' | 'dismissed', adminNote?: string): Promise<void> {
    await request(`/admin/support/${id}`, { method: 'POST', body: JSON.stringify({ status, admin_note: adminNote }) })
  },
}

// ---------------------------------------------------------------------------
// Audio transcription (speech-to-text of an attached/recorded audio clip)
// ---------------------------------------------------------------------------

/** Transcribe an audio Blob through the backend's transcribe tool pipeline. The
 *  backend route accepts the audio as a base64 data URL attachment on a stateless
 *  turn-scoped request, so no extra endpoint is needed and keys stay server-side. */
export async function transcribeAudio(
  blob: Blob,
  name: string,
  mime: string,
  language?: string,
): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result))
    fr.onerror = () => reject(new Error('could not read the recording'))
    fr.readAsDataURL(blob)
  })
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const res = await fetch(`${BASE}/audio/transcriptions`, {
    method: 'POST',
    credentials: CREDENTIALS,
    headers: jsonAuthHeaders(),
    body: JSON.stringify({
      audio: { data: base64, mime, name },
      language,
    }),
  })
  if (!res.ok) {
    let message = `Transcription failed (${res.status})`
    const text = await res.text().catch(() => '')
    try {
      const b = JSON.parse(text)
      message = b?.error?.message ?? message
    } catch {
      // Non-JSON error body: surface the exact text.
      if (text.trim()) message = text.trim()
    }
    throw new ApiError(res.status, 'transcribe', message)
  }
  const out = await res.json()
  return String(out.text ?? '')
}
