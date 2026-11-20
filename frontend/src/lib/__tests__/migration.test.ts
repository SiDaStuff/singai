// Part 2 tests: legacy-conversation migration imports server conversations into
// IndexedDB (account-partitioned, string UUIDs), verifies counts/integrity, and
// never touches another account's data. The delete-server-copies step is handled
// only after explicit user confirmation (verified at the UI level).

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as conv from '../storage/conversations'
import * as msgs from '../storage/messages'
import { importMigration } from '../migration'
import type { MigrationExport } from '../api'

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => {
    req.onsuccess = () => r()
    req.onerror = () => r()
  })
  await openDB()
})

function sampleExport(): MigrationExport {
  return {
    schema_version: 1,
    user_id: 9,
    exported_at: 1000,
    conversations: [
      {
        id: 1,
        title: 'Legacy chat',
        created_at: 1000,
        updated_at: 2000,
        messages: [
          { id: 1, role: 'user', content: 'Hello', created_at: 1000 },
          { id: 2, role: 'assistant', content: 'Hi there', created_at: 2000 },
          { id: 3, role: 'system', content: '(ignored)', created_at: 1500 },
        ],
      },
      { id: 2, title: 'Second', created_at: 3000, updated_at: 4000, messages: [] },
    ],
  }
}

describe('legacy migration', () => {
  it('imports conversations + messages into local storage and verifies counts', async () => {
    const exp = sampleExport()
    const res = await importMigration('acct-1', exp)

    expect(res.conversationCount).toBe(2)
    expect(res.messageCount).toBe(2) // system message excluded
    expect(res.verified).toBe(true)

    const convs = await conv.listConversations('acct-1')
    expect(convs.length).toBe(2)
    const first = convs.find((c) => c.title === 'Legacy chat')!
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/) // local string UUID
    const firstMsgs = await msgs.listMessages('acct-1', first.id)
    expect(firstMsgs.length).toBe(2)
    expect(firstMsgs[0].role).toBe('user')
    expect(firstMsgs[0].content).toBe('Hello')
    expect(firstMsgs[1].role).toBe('assistant')
    expect(firstMsgs[1].content).toBe('Hi there')
  })

  it('keeps the import isolated to the owning account', async () => {
    await importMigration('acct-A', sampleExport())
    // A different account sees nothing.
    expect((await conv.listConversations('acct-B')).length).toBe(0)
  })
})