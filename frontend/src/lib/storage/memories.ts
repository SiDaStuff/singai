// Local personal memory store (IndexedDB, account-partitioned). Replaces the
// server-side personal_memory tool storage for conversation data.

import type { LocalMemory } from './interface'
import { pk } from './interface'
import { openDB } from './database'

export const MEMORY_CHANGE = 'singai:memory-change'
export function notifyMemories(accountId: string | number) {
  window.dispatchEvent(new CustomEvent(MEMORY_CHANGE, { detail: String(accountId) }))
}

function key(accountId: string | number, k: string): string {
  return pk(accountId, k)
}

export async function putMemory(accountId: string | number, keyName: string, value: string): Promise<void> {
  const db = await openDB()
  await db.put(
    'memories',
    { key: keyName, accountId: String(accountId), value, updatedAt: Date.now() } as LocalMemory,
    key(accountId, keyName),
  )
  notifyMemories(accountId)
}

export async function getMemory(accountId: string | number, keyName: string): Promise<LocalMemory | undefined> {
  const db = await openDB()
  return (await db.get('memories', key(accountId, keyName))) as LocalMemory | undefined
}

export async function listMemories(accountId: string | number): Promise<LocalMemory[]> {
  const db = await openDB()
  const all = (await db.getAll('memories')) as LocalMemory[]
  const aid = String(accountId)
  return all.filter((m) => m.accountId === aid)
}

/** Simple substring search (local memory search). */
export async function searchMemories(accountId: string | number, q: string): Promise<LocalMemory[]> {
  const all = await listMemories(accountId)
  const needle = q.toLowerCase()
  return all.filter(
    (m) => m.key.toLowerCase().includes(needle) || m.value.toLowerCase().includes(needle),
  )
}

export async function deleteMemory(accountId: string | number, keyName: string): Promise<void> {
  const db = await openDB()
  await db.delete('memories', key(accountId, keyName))
  notifyMemories(accountId)
}

/** Remove every memory for one account (used by the storage-management clear). */
export async function clearMemories(accountId: string | number): Promise<void> {
  const db = await openDB()
  const prefix = `${String(accountId)}:`
  const keys = await db.getAllKeys('memories')
  const tx = db.transaction('memories', 'readwrite')
  for (const k of keys) {
    if (String(k).startsWith(prefix)) await tx.objectStore('memories').delete(k)
  }
  await tx.done
  notifyMemories(accountId)
}

/** Total bytes of all memory values, for the storage-usage report. */
export async function memoryUsageBytes(accountId: string | number): Promise<number> {
  const rows = await listMemories(accountId)
  return rows.reduce((s, m) => s + (m.key.length + m.value.length) * 2, 0)
}