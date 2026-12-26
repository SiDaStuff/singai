import { useCallback, useEffect, useState } from 'react'
import type { WorkspaceTab } from '../components/WorkspacePanel'

type Updates = Record<string, WorkspaceTab[]>

function load(key: string): Updates {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '{}')
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, WorkspaceTab[]] => {
      const tabs = entry[1]
      return Array.isArray(tabs) && tabs.every(t => t === 'tasks' || t === 'artifacts')
    }))
  } catch { return {} }
}

/** Keep only conversation IDs and unseen tabs, most recent first. */
export function useWorkspaceUpdates(accountId: string, activeId: string | null) {
  const key = `singai:workspace-unread:${accountId}`
  const [state, setState] = useState(() => ({ key, updates: load(key) }))
  if (key !== state.key) setState({ key, updates: load(key) })
  useEffect(() => {
    try {
      if (Object.keys(state.updates).length) localStorage.setItem(state.key, JSON.stringify(state.updates))
      else localStorage.removeItem(state.key)
    } catch { /* In-memory notifications also work in private browsing. */ }
  }, [state])

  const markWorkspace = useCallback((id: string, tab: WorkspaceTab) => {
    setState(prev => {
      if (prev.key !== key) return prev
      const others = (prev.updates[id] ?? []).filter(t => t !== tab)
      return { key, updates: { ...prev.updates, [id]: [tab, ...others] } }
    })
  }, [key])
  const seenWorkspace = useCallback((tab: WorkspaceTab) => {
    if (!activeId) return
    setState(prev => {
      if (prev.key !== key || !prev.updates[activeId]?.includes(tab)) return prev
      const updates = { ...prev.updates }
      updates[activeId] = updates[activeId].filter(t => t !== tab)
      if (!updates[activeId].length) delete updates[activeId]
      return { key, updates }
    })
  }, [key, activeId])
  const resetWorkspace = useCallback(() => setState({ key, updates: {} }), [key])
  return { unreadTabs: activeId ? state.updates[activeId] : undefined, markWorkspace, seenWorkspace, resetWorkspace }
}
