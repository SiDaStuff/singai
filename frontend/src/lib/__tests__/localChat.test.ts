// Local-first chat lifecycle test: the frontend persists the user + assistant
// messages to IndexedDB (the server is mocked — it never stores them).

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { startLocalTurn, ensureConversation } from '../localChat'
import * as msgs from '../storage/messages'
import * as conv from '../storage/conversations'
import { closeDB, openDB, DB_NAME } from '../storage/database'
import { newId } from '../storage/interface'

// Mock the network layer; we drive the SSE callbacks ourselves.
vi.mock('../api', () => ({
  inferChat: vi.fn(),
}))

import { inferChat } from '../api'

const inferMock = vi.mocked(inferChat)

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((res) => { req.onsuccess = () => res(); req.onerror = () => res() })
  await openDB()
  inferMock.mockReset()
  inferMock.mockImplementation(
    (
      _convId: string,
      _model: string,
      _msg: string,
      _ctx: unknown[],
      onEvent: (u: any) => void,
      _onError: (e: Error) => void,
    ) => {
      // Simulate a streaming turn then completion.
      setTimeout(() => {
        onEvent?.({ type: 'delta', text: 'Hel' })
        onEvent?.({ type: 'done', status: 'success', content: 'Hello' })
      }, 0)
      return () => {}
    },
  )
})

describe('local-first chat lifecycle', () => {
  it('saves the user message locally before inference', async () => {
    const accountId = 'acct-1'
    const convId = newId()
    await ensureConversation(accountId, convId)
    const events: any[] = []
    startLocalTurn(
      { accountId, conversationId: convId, model: 'auto', message: 'Hello there', thinkingLevel: 'low' },
      (u) => events.push(u),
      () => {},
    )
    // Wait a beat for async persistence + stream.
    await new Promise((r) => setTimeout(r, 40))
    const rows = await msgs.listMessages(accountId, convId)
    expect(rows.filter((m) => m.role === 'user').map((m) => m.content)).toContain('Hello there')
    expect(rows.some((m) => m.role === 'assistant')).toBe(true)
    expect(inferMock).toHaveBeenCalled()
  })

  it('saves the completed assistant response locally', async () => {
    const accountId = 'acct-1'
    const convId = newId()
    await ensureConversation(accountId, convId)
    let committed: string | undefined
    startLocalTurn(
      { accountId, conversationId: convId, model: 'auto', message: 'Ask', thinkingLevel: 'medium' },
      () => {},
      () => {},
      (_assistantId, content) => { committed = content },
    )
    await new Promise((r) => setTimeout(r, 40))
    expect(committed).toBe('Hello')
    const rows = await msgs.listMessages(accountId, convId)
    const assistant = rows.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('Hello')
  })

  it('updates the conversation title/metadata after done', async () => {
    const accountId = 'acct-1'
    const convId = newId()
    await ensureConversation(accountId, convId)
    startLocalTurn(
      { accountId, conversationId: convId, model: 'auto', message: 'What is weather in Reading?', thinkingLevel: 'low' },
      () => {},
      () => {},
    )
    await vi.waitFor(async () => {
      const c = await conv.getConversation(accountId, convId)
      expect(c?.title).toContain('What is weather')
    }, { timeout: 2000 })
  })

  it('different accounts never see each other local chats', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    const aConv = newId()
    await ensureConversation(a, aConv)
    await msgs.putMessage(a, { id: newId(), accountId: a, conversationId: aConv, role: 'user', content: 'secret-A', createdAt: 1 })
    expect((await msgs.listMessages(b, aConv)).length).toBe(0)
    expect((await msgs.listMessages(a, aConv)).length).toBe(1)
  })
})
