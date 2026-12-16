// Public local-storage facade. Most components import from here rather than the
// per-entity modules. Add a future cloud-synced provider behind this same
// interface without changing callers.

export * from './interface'

export * as conversations from './conversations'
export * as messages from './messages'
export * as attachments from './attachments'
export * as memories from './memories'
export * as settings from './settings'
export * as search from './search'
export * as database from './database'

import { openDB } from './database'
import * as conv from './conversations'
import * as mem from './memories'
import * as set from './settings'
import type { LocalAttachment, LocalBackupManifest, LocalMessage, LocalSettings } from './interface'

/** Aggregated local storage usage for a single account (Part 6 report). */
export interface LocalStorageReport {
  accountId: string | number
  conversationCount: number
  messageCount: number
  uploadBytes: number
  generatedBytes: number
  memoryBytes: number
  totalBytes: number
}

/** Compute per-account usage. `navigator.storage.estimate` covers the browser
 *  approximation; we sum our own records for the breakdown. */
export async function storageReport(accountId: string | number): Promise<LocalStorageReport> {
  const conversations = await conv.listConversations(accountId, true)
  const messages = await listAllMessages(accountId)
  let uploadBytes = 0
  let generatedBytes = 0
  const db = await openDB()
  const allAtt = (await db.getAll('attachments')) as LocalAttachment[]
  const prefix = String(accountId)
  for (const a of allAtt) {
    if (a.accountId !== prefix) continue
    if (a.kind === 'upload') uploadBytes += a.size
    else generatedBytes += a.size
  }
  const memoryBytes = await mem.memoryUsageBytes(accountId)
  const versions = ((await db.getAll('messageVersions')) as import('./interface').MessageVersion[]).filter((version) => version.accountId === String(accountId))
  const versionBytes = versions.reduce((total, version) => total + estimateTextBytes(version.messages), 0)
  const totalBytes = versionBytes + uploadBytes + generatedBytes + memoryBytes + estimateTextBytes(messages)
  return {
    accountId,
    conversationCount: conversations.length,
    messageCount: messages.length,
    uploadBytes,
    generatedBytes,
    memoryBytes,
    totalBytes,
  }
}

function estimateTextBytes(msgs: LocalMessage[]): number {
  let n = 0
  for (const m of msgs) n += m.content.length * 2
  return n
}

async function listAllMessages(accountId: string | number): Promise<LocalMessage[]> {
  const db = await openDB()
  const all = (await db.getAll('messages')) as LocalMessage[]
  return all.filter((m) => m.accountId === String(accountId))
}

/** Export an account's local data into a structured, importable archive. */
export async function exportLocalData(accountId: string | number): Promise<LocalBackupManifest> {
  const db = await openDB()
  const conversations = await conv.listConversations(accountId, true)
  const messages = await listAllMessages(accountId)
  const memories = await mem.listMemories(accountId)
  let settingsRecord: LocalSettings | null = null
  try {
    settingsRecord = await set.getSettings(accountId)
  } catch {
    settingsRecord = null
  }
  const manifest: LocalBackupManifest = {
    schemaVersion: 1,
    exportedAt: Date.now(),
    accountId: String(accountId),
    conversations,
    messages,
    memories,
    messageVersions: ((await db.getAll('messageVersions')) as import('./interface').MessageVersion[]).filter((version) => version.accountId === String(accountId)),
    settings: settingsRecord,
  }
  // Attachments are Blobs and can't live in a JSON string; export them separately.
  const attachments = ((await db.getAll('attachments')) as LocalAttachment[])
    .filter((attachment) => attachment.accountId === String(accountId))
  return { ...manifest, _attachments: attachments }
}

/** Validate an imported archive before applying (Part 6 import validation). */
export function validateImport(raw: unknown): raw is LocalBackupManifest & { _attachments?: unknown[] } {
  if (!raw || typeof raw !== 'object') return false
  const r = raw as Partial<LocalBackupManifest>
  return (
    r.schemaVersion === 1 &&
    Array.isArray(r.conversations) &&
    Array.isArray(r.messages) &&
    Array.isArray(r.memories)
  )
}