// Chat UI customization: user-controlled appearance toggles for the chat view,
// stored locally (localStorage, per viewer — never sent to the backend).
//
//Wrapped in a tiny event-based store so every consumer re-renders immediately
// when a toggle flips (same pattern as lib/devMode.ts, which previously suffered
// from settings not updating until a window reopen).

import { useSyncExternalStore } from 'react'

export interface ChatUiPreferences {
  /** Show when each message was sent (relative time). */
  showTimestamps: boolean
  /** Denser message list: less vertical padding between bubbles. */
  compactMode: boolean
  /** Show the assistant avatar (brand mark) next to responses. */
  showAvatar: boolean
  /** Automatically expand the newest thinking block in a turn. */
  autoOpenThinking: boolean
}

const KEY = 'singai:chatui'

export const DEFAULT_CHAT_UI: ChatUiPreferences = {
  showTimestamps: false,
  compactMode: false,
  showAvatar: true,
  autoOpenThinking: false,
}

const EVENT = 'singai:chatui'

let cache: ChatUiPreferences = read()

function read(): ChatUiPreferences {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...DEFAULT_CHAT_UI }
    const parsed = JSON.parse(raw) as Partial<ChatUiPreferences>
    return { ...DEFAULT_CHAT_UI, ...parsed }
  } catch {
    return { ...DEFAULT_CHAT_UI }
  }
}

export function getChatUi(): ChatUiPreferences {
  return cache
}

export function setChatUi(patch: Partial<ChatUiPreferences>): void {
  cache = { ...cache, ...patch }
  try {
    localStorage.setItem(KEY, JSON.stringify(cache))
  } catch {
    /* storage unavailable — keep in-memory value for this session */
  }
  window.dispatchEvent(new Event(EVENT))
}

export function onChatUiChange(cb: () => void): () => void {
  window.addEventListener(EVENT, cb)
  return () => window.removeEventListener(EVENT, cb)
}

const subscribe = (cb: () => void) => onChatUiChange(() => cb())

/** Reactively read the chat UI preferences; re-renders on any change. */
export function useChatUi(): ChatUiPreferences {
  return useSyncExternalStore(subscribe, getChatUi)
}
