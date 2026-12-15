// Conversation content remains in browser storage and inference is stateless.
export const LOCAL_CHAT_ENABLED = true

/** Legacy local-data imports are only exposed alongside local chat. */
export const MIGRATION_ENABLED: boolean = LOCAL_CHAT_ENABLED