// Compaction lifecycle (Part 2/4): `compactConversation` generates a summary via
// the (mocked) stateless endpoint, saves it locally with exact coverage, and then
// `buildContextForTurn` rebuilds context from the summary + recent window with a
// LOWER utilization, originals preserved, and no overlap/gap. Fast + deterministic.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as msgs from '../storage/messages'
import * as summ from '../storage/summaries'
import { newId } from '../storage/interface'
import { compactConversation } from '../compaction'
import { buildContextForTurn } from '../contextManager'

// Mock the stateless infer endpoint to return a deterministic summary.
const inferMock = vi.hoisted(() => vi.fn())
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return { ...actual, inferChat: inferMock }
})

beforeEach(async () => {
  inferMock.mockReset()
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => { req.onsuccess = () => r(); req.onerror = () => r() })
  await openDB()
})
afterEach(() => vi.clearAllMocks())

async function msg(aid: string, cid: string, content: string, role: 'user' | 'assistant', seq: number) {
  await msgs.putMessage(aid, { id: `m${seq}`, accountId: aid, conversationId: cid, role, content, createdAt: seq })
}
function big(n: number): string { return 'x'.repeat(n) }

/** Make inferChat resolve a real done;content so compaction gets a summary. */
function mockSummary(summaryText: string) {
  inferMock.mockImplementation((_cid, _model, _prompt, _ctx, onEvent, _onErr) => {
    onEvent({ type: 'done', status: 'success', content: summaryText, finish_reason: 'stop' })
    return () => {}
  })
}

describe('compaction lifecycle', () => {
  it('generates + saves a summary, then rebuilds context with lower utilization, originals intact', async () => {
    const aid = 'acct-1'
    const cid = newId()
    // 30 substantial messages (enough to be summed).
    for (let i = 0; i < 30; i++) await msg(aid, cid, big(3000) + ` msg ${i}`, i % 2 ? 'user' : 'assistant', i + 1)
    mockSummary('SUMMARY: the user likes the green design.')

    // Utilization before compaction is high (all messages).
    const before = await buildContextForTurn(aid, cid, 'next', { context_window: 8000, max_output_tokens: 1024, full_id: 'auto' }, { keepRecentWindow: 8 })
    expect(before.needsCompaction).toBe(true)

    // Run compaction over the older range (messages 0..21), leaving 22+ recent.
    const res = await compactConversation(aid, cid, 'auto', { fromIndex: 0, toIndex: 21 })
    expect(res.ok).toBe(true)
    const summary = await summ.getSummary(aid, cid)
    expect(summary).toBeTruthy()
    expect(summary?.version).toBe(1)
    expect(summary?.startIndex).toBe(0)
    expect(summary?.endIndex).toBe(21)
    expect(summary?.content).toContain('green design')

    // Rebuild context: now summary + recent verbatim window (22..30), originals kept.
    const after = await buildContextForTurn(aid, cid, 'next', { context_window: 8000, max_output_tokens: 1024, full_id: 'auto' }, { keepRecentWindow: 8 })
    expect(after.summary?.content).toContain('green design')
    // Recent verbatim messages strictly AFTER the summary range (no overlap/gap).
    const afterSummary = await summ.getSummary(aid, cid)
    const recentMsgs = after.context.filter((c) => /msg \d+/.test(c.content))
    for (const c of recentMsgs) {
      const idx = Number(/msg (\d+)/.exec(c.content)?.[1])
      expect(idx).toBeGreaterThan(afterSummary!.endIndex)
    }
    // Utilization dropped after compaction.
    expect(after.utilization ?? 0).toBeLessThan(before.utilization ?? 1)
    // Current turn appears exactly once, last.
    expect(after.context.filter((c) => c.content === 'next').length).toBe(1)
    // Originals preserved.
    expect((await msgs.listMessages(aid, cid)).length).toBe(30)
    // Consecutive compaction bumps the version.
    mockSummary('SUMMARY v2: more context')
    const res2 = await compactConversation(aid, cid, 'auto', { fromIndex: 0, toIndex: 24 })
    expect(res2.ok).toBe(true)
    expect((await summ.getSummary(aid, cid))?.version).toBe(2)
  })

  it('preserves prior coverage during incremental compaction', async () => {
    const cid = newId()
    for (let i = 0; i < 8; i++) await msg('acct', cid, `message ${i}`, 'user', i + 1)
    mockSummary('first summary')
    expect((await compactConversation('acct', cid, 'auto', { fromIndex: 0, toIndex: 3 })).ok).toBe(true)
    mockSummary('combined summary')
    const result = await compactConversation('acct', cid, 'auto', { fromIndex: 4, toIndex: 6 })
    expect(result.summary?.startIndex).toBe(0)
    expect(result.summary?.endIndex).toBe(6)
    expect(inferMock.mock.calls.at(-1)?.[3][0].content).toContain('first summary')
  })

  it('does not save an error as a summary', async () => {
    const cid = newId()
    await msg('acct', cid, 'hello', 'user', 1)
    inferMock.mockImplementation((_c, _m, _p, _x, _o, onError) => { onError(new Error('network failed')); return () => {} })
    expect((await compactConversation('acct', cid, 'auto', { fromIndex: 0, toIndex: 0 })).ok).toBe(false)
    expect(await summ.getSummary('acct', cid)).toBeFalsy()
  })

  it('a failed summary (empty) does not overwrite a valid existing summary', async () => {
    const aid = 'acct-1'
    const cid = newId()
    for (let i = 0; i < 20; i++) await msg(aid, cid, big(1000) + ` m${i}`, i % 2 ? 'user' : 'assistant', i + 1)
    // First compaction succeeds.
    mockSummary('first summary')
    expect((await compactConversation(aid, cid, 'auto', { fromIndex: 0, toIndex: 10 })).ok).toBe(true)
    // Second returns empty (retries exhaust) → no overwrite.
    inferMock.mockImplementation((_c, _m, _p, _x, _o, _e) => { _o({ type: 'done', status: 'success', content: '', finish_reason: 'stop' }); return () => {} })
    const res = await compactConversation(aid, cid, 'auto', { fromIndex: 0, toIndex: 14 })
    expect(res.ok).toBe(false)
    expect((await summ.getSummary(aid, cid))?.content).toContain('first summary')
  })
})