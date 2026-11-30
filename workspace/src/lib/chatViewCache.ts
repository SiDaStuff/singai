// In-memory LRU cache of hydrated conversation message lists.
//
// WHY: switching between conversations (or back to a large one) re-read every
// assistant message's generated images from IndexedDB and base64-encodes them
// on the main thread. For a chat with many images that visibly lags the tab and
// can freeze the browser. This cache keeps the last few fully-loaded lists in
// memory (account-keyed) so re-opening a conversation is O(1) — no IndexedDB
// read, no image re-encode — while the LRU bound keeps memory bounded.
//
// It is purely an in-memory optimisation: misses fall back to the real load,
// writes never duplicate state, and it is cleared on logout / page unload.

const DEFAULT_MAX_LISTS = 8
const DEFAULT_MAX_MESSAGES = 2500

interface ListEntry<T> {
  messages: T[]
  /** Monotonic recency counter (LRU ordering). */
  lastUsed: number
}

/**
 * A small keyed LRU of loaded conversation message lists. `get` returns the
 * cached list (moving it to MRU) or `null`; `set` stores/overwrites a list for
 * a conversation. Evicts the least-recently-used entries over the cap.
 */
export class ViewCache<T> {
  private map = new Map<string, ListEntry<T>>()
  private tick = 0
  private maxLists: number
  private maxMessages: number

  constructor(opts?: { maxLists?: number; maxMessages?: number }) {
    this.maxLists = opts?.maxLists ?? DEFAULT_MAX_LISTS
    this.maxMessages = opts?.maxMessages ?? DEFAULT_MAX_MESSAGES
  }

  /** Key is account + conversation so two accounts never share a list. */
  private key(accountId: string | number, conversationId: string): string {
    return `${String(accountId)}::${conversationId}`
  }

  get(accountId: string | number, conversationId: string): T[] | null {
    const k = this.key(accountId, conversationId)
    const entry = this.map.get(k)
    if (!entry) return null
    entry.lastUsed = ++this.tick
    // Re-insert to preserve MRU order in iteration.
    this.map.delete(k)
    this.map.set(k, entry)
    return entry.messages
  }

  set(accountId: string | number, conversationId: string, messages: T[]): void {
    if (messages.length > this.maxMessages) {
      // A single oversized list is still cached but trimmed to a recent window.
      messages = messages.slice(-this.maxMessages)
    }
    const k = this.key(accountId, conversationId)
    this.map.set(k, { messages, lastUsed: ++this.tick })
    // Evict LRU until within bounds.
    while (this.map.size > this.maxLists) {
      let oldestKey: string | null = null
      let oldest = Infinity
      for (const [key, entry] of this.map) {
        if (entry.lastUsed < oldest) {
          oldest = entry.lastUsed
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      this.map.delete(oldestKey)
    }
  }

  /** Drop one conversation's list (used when the chat is edited/deleted). */
  invalidate(accountId: string | number, conversationId: string): void {
    this.map.delete(this.key(accountId, conversationId))
  }

  clear(accountId?: string | number): void {
    if (accountId === undefined) {
      this.map.clear()
      return
    }
    const prefix = `${String(accountId)}::`
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k)
    }
  }
}

/** Application-wide default cache (a modest, bounded memory footprint). */
export const messageViewCache = new ViewCache<unknown>({ maxLists: 8, maxMessages: 2500 })
