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
  { mode: 'plan', label: 'Plan (task)', hint: 'Task mode — audit only: read and search, never write or run.' },
  { mode: 'ask', label: 'Ask', hint: 'Approval policy: every edit, command and MCP call asks first.' },
  { mode: 'auto', label: 'Auto', hint: 'Approval policy: everything runs unattended except destructive commands.' },
  { mode: 'yolo', label: 'YOLO', hint: 'No command checker or approval prompts. Commands run directly with your OS permissions.' },
]

/** Task intent, kept separate from the approval policy above. */
export type TaskModeValue = 'ask' | 'plan' | 'implement' | 'review'
export const TASK_MODES: { mode: TaskModeValue; label: string; hint: string }[] = [
  { mode: 'ask', label: 'Ask', hint: 'Answer questions; make no changes unless asked.' },
  { mode: 'plan', label: 'Plan', hint: 'Inspect and propose a plan; do not edit or run.' },
  { mode: 'implement', label: 'Implement', hint: 'Make the change and verify it.' },
  { mode: 'review', label: 'Review', hint: 'Examine the diff and checks; report findings.' },
]
const TASK_KEY = 'singai:taskmode'
let taskCache: TaskModeValue = (() => {
  try {
    const raw = localStorage.getItem(TASK_KEY)
    const v = raw ? JSON.parse(raw) : null
    return ['ask', 'plan', 'implement', 'review'].includes(v) ? v : 'implement'
  } catch { return 'implement' }
})()
export function getTaskMode(): TaskModeValue { return taskCache }
export function setTaskMode(mode: TaskModeValue): void {
  taskCache = mode
  try { localStorage.setItem(TASK_KEY, JSON.stringify(mode)) } catch { /* keep in-memory */ }
  window.dispatchEvent(new Event('singai:taskmode'))
}
export function useTaskMode(): TaskModeValue {
  return useSyncExternalStore((cb) => { window.addEventListener('singai:taskmode', cb); return () => window.removeEventListener('singai:taskmode', cb) }, getTaskMode)
}

const KEY = 'singai:agentmode'
const EVENT = 'singai:agentmode'

let cache: AgentModeValue = read()

function read(): AgentModeValue {
  try {
    const raw = localStorage.getItem(KEY)
    const value = raw ? JSON.parse(raw) : null
    if (value === 'plan' || value === 'ask' || value === 'auto' || value === 'yolo') return value
    // Accept legacy unquoted values written by older builds.
    if (raw === 'plan' || raw === 'ask' || raw === 'auto' || raw === 'yolo') return raw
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
