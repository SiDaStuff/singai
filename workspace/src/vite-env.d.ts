/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Optional API origin for production. When set, requests go to
   * `${VITE_API_BASE_URL}/api/...`. Leave empty in development to use the
   * same-origin `/api` path (proxied by Vite).
   *
   * Only `VITE_`-prefixed variables are exposed to the bundle. Never put
   * secrets in VITE_* variables.
   */
  readonly VITE_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}