// Agent permission mode (Codex-style): stored locally, applied to every
// mutating agent action in the desktop app.
import { useSyncExternalStore } from 'react'

export type AgentModeValue = 'plan' | 'ask' | 'auto' | 'yolo'

export interface AgentModeInfo {
  mode: AgentModeValue
  label: string
  hint: string
}

export const AGENT_MODES: AgentModeInfo[] = [
  { mode: 'plan', label: 'Plan', hint: 'Audit only — the agent can read and search, never write or run commands.' },
  { mode: 'ask', label: 'Ask', hint: 'Every file edit and command asks for your approval first.' },
  { mode: 'auto', label: 'Auto', hint: 'File edits run freely; safe commands run automatically, risky ones verified and asked.' },
  { mode: 'yolo', label: 'YOLO', hint: 'Everything auto-runs except commands the safety checker blocks as destructive.' },
]

const KEY = 'singai:agentmode'
const EVENT = 'singai:agentmode'

let cache: AgentModeValue = read()

function read(): AgentModeValue {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === 'plan' || raw === 'auto' || raw === 'yolo') return raw
    return 'ask'
  } catch {
    return 'ask'
  }
}

export function getAgentMode(): AgentModeValue {
  return cache
}

export function setAgentMode(mode: AgentModeValue): void {
  cache = mode
  try {
    localStorage.setItem(KEY, JSON.stringify(mode))
  } catch {
    /* storage unavailable — keep in-memory value for this session */
  }
  window.dispatchEvent(new Event(EVENT))
}

function subscribe(cb: () => void): () => void {
  window.addEventListener(EVENT, cb)
  return () => window.removeEventListener(EVENT, cb)
}

/** Reactively read the agent permission mode; re-renders on change. */
export function useAgentMode(): AgentModeValue {
  return useSyncExternalStore(subscribe, getAgentMode)
}
