// Tauri has one selected workspace per window. Serialize changes of that
// root with native calls so an outstanding approval or IPC request cannot
// silently move a read, edit or command into the next conversation's folder.
import type { WorkspaceInfo } from './workspaceBridge'

let tail = Promise.resolve()
let root: string | null = null

function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.then(() => {}, () => {})
  return result
}

export function selectWorkspace(operation: () => Promise<WorkspaceInfo>): Promise<WorkspaceInfo>
export function selectWorkspace(operation: () => Promise<WorkspaceInfo | null>): Promise<WorkspaceInfo | null>
export function selectWorkspace(operation: () => Promise<WorkspaceInfo | null>) {
  return exclusive(async () => {
    try {
      const selected = await operation()
      if (selected) root = selected.path
      return selected
    } catch (error) {
      root = null
      throw error
    }
  })
}

export function inWorkspace<T>(expected: string | undefined, current: () => boolean, operation: () => Promise<T>) {
  return exclusive(async () => {
    if (!expected || expected !== root || !current()) {
      throw new Error('This chat’s project is no longer open. Return to its project to continue. No action was taken.')
    }
    return operation()
  })
}
