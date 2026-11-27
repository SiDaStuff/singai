// Schema/data migrations for the local IndexedDB.
//
// IndexedDB schema changes are handled by `database.ts`'s `openDB` `upgrade`
// callback (bumping `SCHEMA_VERSION`). This file holds logic that must run once
// per app version after the schema upgrade (e.g. backfilling new fields, or
// re-keying after a format change). Each migration is keyed by an integer and
// guarded so it runs exactly once per database.

import { openDB } from './database'

const RAN_KEY = 'sing-ai:migrations-ran'

/** Run any pending one-time data migrations. Idempotent across refreshes. */
export async function runMigrations(): Promise<void> {
  const db = await openDB()
  let ran: string[] = []
  try {
    const v = await db.get('settings', RAN_KEY)
    ran = Array.isArray(v) ? (v as string[]) : []
  } catch {
    ran = []
  }

  const pending = Object.entries(MIGRATIONS)
    .map(([id, fn]) => ({ id, fn }))
    .filter(({ id }) => !ran.includes(id))

  for (const { id, fn } of pending) {
    await fn()
    ran = [...ran, id]
  }
  if (pending.length > 0) {
    await db.put('settings', ran, RAN_KEY)
  }
}

/** Name → one-time migration. Add new ones here and they run once. */
const MIGRATIONS: Record<string, () => Promise<void>> = {
  // v1 placeholder: no data migrations yet. New migrations append here.
}