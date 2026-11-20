// Local-first feature flag.
//
// Sing AI is now local-first by default: conversations, messages and images live
// in the browser's IndexedDB, and chat runs through the stateless `/api/chat/infer`
// endpoint (nothing persists to the server). This was verified end-to-end in a
// real browser against an isolated backend (see e2e/run-isolated.mjs).
//
// Rollback / override:
//   * `VITE_LOCAL_CHAT=0` returns to the legacy server-backed chat path (still
//     available for migration and emergency rollback). The legacy endpoints and
//     the authenticated migration flow are preserved.
//   * `VITE_LOCAL_CHAT=1` (or unset) keeps local-first on.
export const LOCAL_CHAT_ENABLED: boolean =
  (import.meta.env.VITE_LOCAL_CHAT as string | undefined) !== '0'

/** The legacy-conversation migration affordance is available when local-first is on. */
export const MIGRATION_ENABLED: boolean = LOCAL_CHAT_ENABLED