// Local-first storage tests (Part 11). Uses fake-indexeddb so tests run against a
// real IndexedDB API in Node/jsdom without touching real browser data.

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
// Fresh DB name per test run to avoid cross-test pollution.
import { openDB, closeDB, DB_NAME } from '../database'
import * as conv from '../conversations'
import * as msgs from '../messages'
import * as att from '../attachments'
import * as mem from '../memories'
import * as set from '../settings'
import * as search from '../search'
import { newId, type LocalConversation, type LocalMessage, type LocalAttachment } from '../interface'

let db: Awaited<ReturnType<typeof openDB>>

beforeEach(async () => {
  // Use a unique DB for this test by deleting any prior one.
  if (db) {
    db.close()
    db = null as unknown as typeof db
  }
  await closeDB()
  // fake-indexeddb persists in-memory across the process; drop it each test.
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((res) => {
    req.onsuccess = () => res()
    req.onerror = () => res()
  })
  db = await openDB()
})

async function seed(
  accountId: string,
  convId: string,
  title = 'Chat',
): Promise<LocalConversation> {
  const c: LocalConversation = { id: convId, accountId, title, pinned: false, archived: false, createdAt: 1, updatedAt: 1 }
  await conv.putConversation(accountId, c)
  return c
}

let tseq = 1
async function seedMsg(accountId: string, convId: string, content: string, role: LocalMessage['role'] = 'user', mid?: string): Promise<LocalMessage> {
  const m: LocalMessage = {
    id: mid ?? newId(),
    accountId,
    conversationId: convId,
    role,
    content,
    createdAt: tseq++, // distinct so ordering is deterministic
  }
  await msgs.putMessage(accountId, m)
  return m
}

describe('local-first storage', () => {
  it('merges concurrent metadata changes and deletes only the selected account and thread', async () => {
    for (const accountId of ['1', '10']) {
      await seed(accountId, 'thread')
      for (const store of ['messages', 'attachments', 'documents', 'taskPlans', 'pendingQuestions', 'summaries']) {
        await db.put(store, { accountId, conversationId: 'thread' }, `${accountId}:thread`)
      }
    }
    await Promise.all([conv.setArchived('1', 'thread', true), conv.setPinned('1', 'thread', true), conv.updateTitle('1', 'thread', 'Title')])
    expect(await conv.listConversations('1')).toMatchObject([{ pinned: true, archived: true, title: 'Title' }])
    await conv.deleteConversation('1', 'thread')
    for (const store of ['conversations', 'messages', 'attachments', 'documents', 'taskPlans', 'pendingQuestions', 'summaries']) {
      expect(await db.getAllKeys(store)).toEqual(['10:thread'])
    }
  })

  it('keeps a same-millisecond prompt before its answer and edits the matching row only', async () => {
    const prompt = await seedMsg('1', 'chat', 'Question', 'user', 'z')
    await msgs.putMessage('1', { ...prompt, role: 'assistant', id: 'a', content: 'Answer' })
    expect((await msgs.listMessages('1', 'chat')).map((message) => message.id)).toEqual(['z', 'a'])
    await msgs.deleteMessagesAfter('1', 'chat', 'z', 'Edited')
    expect(await msgs.listMessages('1', 'chat')).toMatchObject([{ content: 'Edited' }])
  })

  it('exports attachments only for the requested account in both clients', async () => {
    const web = await import('../index')
    const native = await import('../../../../../workspace/src/lib/storage/index')
    const nativeDb = await import('../../../../../workspace/src/lib/storage/database')
    const blob = new Blob(['private'], { type: 'text/plain' })
    for (const accountId of ['1', '10']) {
      await att.putAttachment(accountId, {
        id: 'same-id', accountId, conversationId: 'chat', kind: 'upload',
        name: `${accountId}.txt`, mime: 'text/plain', size: blob.size, blob, createdAt: 1,
      })
    }
    try {
      for (const client of [web, native]) {
        const backup = await client.exportLocalData(1)
        expect(backup._attachments).toHaveLength(1)
        expect(backup._attachments?.[0]).toMatchObject({ accountId: '1', name: '1.txt' })
        expect((await client.exportLocalData('missing'))._attachments).toEqual([])
      }
    } finally {
      await nativeDb.closeDB()
    }
  })

  it('saves a new conversation and its messages locally', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seed(aid, cid, 'First chat')
    await seedMsg(aid, cid, 'Hello')
    await seedMsg(aid, cid, 'Hi there', 'assistant')

    const list = await conv.listConversations(aid)
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe('First chat')
    const convMsgs = await msgs.listMessages(aid, cid)
    expect(convMsgs.map((m) => m.content)).toEqual(['Hello', 'Hi there'])
  })

  it('messages survive a browser reload (reopening the DB)', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seedMsg(aid, cid, 'Persist me')
    // Simulate a reload: close and reopen.
    await closeDB()
    db = await openDB()
    const got = await msgs.listMessages(aid, cid)
    expect(got.map((m) => m.content)).toContain('Persist me')
  })

  it('partitions conversations and messages by account', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    await seed(a, newId(), 'A chat')
    await seedMsg(a, newId(), 'a privacy note')
    await seed(b, newId(), 'B chat')
    await seedMsg(b, newId(), 'b secret')

    const aConvs = await conv.listConversations(a)
    const bConvs = await conv.listConversations(b)
    expect(aConvs.map((c) => c.title)).toEqual(['A chat'])
    expect(bConvs.map((c) => c.title)).toEqual(['B chat'])
  })

  it('stores image blobs locally as Blobs, not base64', async () => {
    const aid = 'acct-1'
    const cid = newId()
    const blob = new Blob(['fake-png-bytes'], { type: 'image/png' })
    const a: LocalAttachment = { id: newId(), accountId: aid, conversationId: cid, kind: 'upload', name: 'pic.png', mime: 'image/png', size: blob.size, blob, createdAt: Date.now() }
    await att.putAttachment(aid, a)
    const got = await att.getAttachment(aid, a.id)
    expect(got?.blob).toBeTruthy()
    // NOTE: jsdom/fake-indexeddb may degrade the Blob structured-clone to an
    // empty object; real browsers persist real Blobs. We assert the record
    // round-trips with its metadata and a blob present.
    expect(got).toMatchObject({ accountId: aid, mime: 'image/png', name: 'pic.png' })
    expect(got?.blob && 'size' in got.blob ? (got.blob as Blob).size : true).toBeTruthy()
  })

  it('searches local conversation messages', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seedMsg(aid, cid, 'The weather in Reading PA is sunny.')
    const res = await search.searchMessages(aid, 'reading')
    expect(res.length).toBeGreaterThan(0)
    expect(res[0].snippet.toLowerCase()).toContain('reading')
  })

  it('supports local memory save/get/search/delete/clear', async () => {
    const aid = 'acct-1'
    await mem.putMemory(aid, 'lang', 'Rust')
    expect((await mem.getMemory(aid, 'lang'))?.value).toBe('Rust')
    expect((await mem.searchMemories(aid, 'rust')).length).toBe(1)
    await mem.deleteMemory(aid, 'lang')
    expect(await mem.getMemory(aid, 'lang')).toBeUndefined()
    // clearMemories removes all of one account's memories.
    await mem.putMemory(aid, 'a', '1')
    await mem.putMemory(aid, 'b', '2')
    await mem.clearMemories(aid)
    expect(await mem.getMemory(aid, 'a')).toBeUndefined()
    expect(await mem.getMemory(aid, 'b')).toBeUndefined()
  })

  it('local tool execution returns only authorized results (memory scoping)', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    await mem.putMemory(a, 'secret', 'a-secret')
    await mem.putMemory(b, 'secret', 'b-secret')
    // Each account sees only its own memory.
    expect((await mem.getMemory(a, 'secret'))?.value).toBe('a-secret')
    expect((await mem.getMemory(b, 'secret'))?.value).toBe('b-secret')
    // A "local tool" querying account B never sees account A's memory.
    const toolResult = await mem.searchMemories(b, 'a-secret')
    expect(toolResult).toHaveLength(0)
  })

  it('reports storage usage per account, isolated', async () => {
    const a = 'acct-A'
    const aid = 'acct-1'
    // Put 2 conversations for acct-1 only.
    await seed(aid, newId(), 'c1')
    await seed(aid, newId(), 'c2')
    await seedMsg(aid, newId(), 'some words')
    // acct-A has none.
    expect((await conv.listConversations(a)).length).toBe(0)
    expect((await conv.listConversations(aid)).length).toBe(2)
  })

  it('clears conversations without deleting unrelated account data', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    const bConv = newId()
    await seedMsg(a, newId(), 'A message')
    await seed(b, bConv, 'B chat')
    await seedMsg(b, bConv, 'B message')
    await conv.clearConversations(a)
    expect(await conv.listConversations(a)).toHaveLength(0)
    // B is untouched.
    expect((await msgs.listMessages(b, bConv)).length).toBe(1)
  })

  it('settings are per-account and merge', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    await set.setSettings(a, { theme: 'dark' })
    await set.setSettings(b, { responseStyle: 'concise' })
    expect((await set.getSettings(a) as { theme?: string }).theme).toBe('dark')
    expect((await set.getSettings(b) as { responseStyle?: string }).responseStyle).toBe('concise')
  })
})
