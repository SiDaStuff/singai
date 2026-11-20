// Local, non-sensitive settings store (IndexedDB, account-partitioned).
// (Trivial UI preferences may still live in localStorage; this holds per-account
// app settings like theme/response style/custom instructions.)

import type { LocalSettings } from './interface'
import { pk } from './interface'
import { openDB } from './database'

export const SETTINGS_KEY = 'app'

function key(accountId: string | number): string {
  return pk(accountId, SETTINGS_KEY)
}

export async function getSettings(accountId: string | number): Promise<LocalSettings> {
  const db = await openDB()
  const v = (await db.get('settings', key(accountId))) as LocalSettings | undefined
  return v ?? {}
}

export async function setSettings(accountId: string | number, patch: LocalSettings): Promise<LocalSettings> {
  const db = await openDB()
  const current = await getSettings(accountId)
  const next = { ...current, ...patch }
  await db.put('settings', next, key(accountId))
  return next
}