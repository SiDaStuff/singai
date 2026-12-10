import { workspaceApi, type FileChange } from './workspaceBridge'

const EVENT = 'singai:edit-review'
let runId: string | undefined

export interface CommandRunRecord {
  id: string
  command: string
  startedAt: number
  endedAt: number
  ok: boolean
  exit_code?: number | null
  error?: string
  outcome?: 'completed' | 'failed' | 'refused' | 'needsApproval' | 'background' | 'declined' | 'execution-error'
  risk?: string
  stdout?: string
  stderr?: string
  background_pid?: number
}
const CMD_KEY = 'singai:commandRuns:v1'
function loadRuns(): CommandRunRecord[] {
  try {
    const raw = localStorage.getItem(CMD_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.id === 'string') : []
  } catch { return [] }
}
const commandRuns: CommandRunRecord[] = loadRuns()
function persistRuns(): void {
  try { localStorage.setItem(CMD_KEY, JSON.stringify(commandRuns.slice(-100))) } catch { /* storage unavailable */ }
}
export function recordCommandRun(record: CommandRunRecord): void {
  commandRuns.push(record)
  if (commandRuns.length > 100) commandRuns.splice(0, commandRuns.length - 100)
  persistRuns()
  changesUpdated()
}
export function listCommandRuns(scope: string): CommandRunRecord[] {
  return commandRuns.filter((r) => r.id.startsWith(scope))
}
export function editScope(accountId: string, conversationId: string): string {
  return JSON.stringify([accountId, conversationId]) + ':'
}
export function beginEditRun(accountId: string, conversationId: string): string {
  runId = editScope(accountId, conversationId) + crypto.randomUUID()
  return runId
}
export function currentEditRun(): string | undefined { return runId }
export function changesUpdated(): void { window.dispatchEvent(new Event(EVENT)) }
export function onChangesUpdated(fn: () => void): () => void {
  window.addEventListener(EVENT, fn)
  return () => window.removeEventListener(EVENT, fn)
}
export function changeSummary(change?: FileChange): Record<string, unknown> {
  if (!change) return {}
  changesUpdated()
  return { change_id: change.id, start_line: change.start_line, removed: change.removed, added: change.added }
}
export async function reviewChange(change: FileChange, action: 'keep' | 'revert'): Promise<void> {
  await workspaceApi.reviewEdits(change.run_id, action, [change.id])
  changesUpdated()
}
