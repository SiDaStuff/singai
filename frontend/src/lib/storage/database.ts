// IndexedDB setup for local-first data. Uses `idb` (tiny, maintained). Each
// object store is partitioned by the account id prefix (see `interface.ts`).

import { openDB as idbOpenDB, type IDBPDatabase } from 'idb'

export const DB_NAME = 'sing-ai-local'
export const SCHEMA_VERSION = 6

let dbPromise: Promise<IDBPDatabase> | null = null

/** Open (once) and migrate the local database. Idempotent across refreshes. */
export function openDB(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = idbOpenDB(DB_NAME, SCHEMA_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('messageVersions')) {
          const versions = db.createObjectStore('messageVersions')
          versions.createIndex('byConversation', 'conversationId', { unique: false })
        }
        if (!db.objectStoreNames.contains('conversations')) {
          db.createObjectStore('conversations')
        }
        if (!db.objectStoreNames.contains('messages')) {
          const ms = db.createObjectStore('messages')
          ms.createIndex('byConversation', 'conversationId', { unique: false })
        }
        if (!db.objectStoreNames.contains('attachments')) {
          const as = db.createObjectStore('attachments')
          as.createIndex('byConversation', 'conversationId', { unique: false })
        }
        if (!db.objectStoreNames.contains('memories')) db.createObjectStore('memories')
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings')
        // Pending ask_user questions (Phase 3): survive refresh so a paused
        // generation can resume after an answer.
        if (!db.objectStoreNames.contains('pendingQuestions')) db.createObjectStore('pendingQuestions')
        // Task plans (Phase 4): each holds its plan metadata + ordered tasks array.
        if (!db.objectStoreNames.contains('taskPlans')) db.createObjectStore('taskPlans')
        // Compaction summaries (Part 2): one per (account, conversation), keyed by
        // conversation for quick lookup; holds covered range + version + source refs.
        if (!db.objectStoreNames.contains('summaries')) {
          const ss = db.createObjectStore('summaries')
          ss.createIndex('byConversation', 'conversationId', { unique: false })
        }
        // Persistent documents (agent + subagents collaborate on files, stored
        // locally; e.g. HTML/Markdown/text with a preview). One row per document.
        if (!db.objectStoreNames.contains('documents')) {
          const ds = db.createObjectStore('documents')
          ds.createIndex('byConversation', 'conversationId', { unique: false })
        }
      },
    })
    dbPromise.catch(() => {
      dbPromise = null
    })
  }
  return dbPromise
}

/** Closes the DB (used in tests and logout). */
export async function closeDB(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise
    db.close()
    dbPromise = null
  }
}

// Pre-warm the IndexedDB connection at module load so the first read on mount
// does not pay cold-open latency.
if (typeof indexedDB !== 'undefined') {
  void openDB().catch(() => undefined)
}
