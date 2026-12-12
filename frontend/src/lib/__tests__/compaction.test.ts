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
import { compactConversation, prepareContextForTurn } from '../compaction'
import { estimateTokens, inputBudget, usableInputTokens } from '../contextBudget'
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

    // Run compaction over the older range, leaving a token-bounded recent tail.
    const res = await compactConversation(aid, cid, 'auto', { fromIndex: 0, toIndex: 23 })
    expect(res.ok).toBe(true)
    const summary = await summ.getSummary(aid, cid)
    expect(summary).toBeTruthy()
    expect(summary?.version).toBe(1)
    expect(summary?.startIndex).toBe(0)
    expect(summary?.endIndex).toBe(23)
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

  it('waits for compaction and rebuilds THIS request within its token budget', async () => {
    for (let i=1; i<=40; i++) await msg('a', 'c', big(2000)+` ${i}`, 'user', i)
    mockSummary('Goal: finish the task. All prior constraints retained.')
    const model = { full_id:'auto', context_window:8000, max_output_tokens:1024 }
    const build = await prepareContextForTurn('a', 'c', 'next', model)
    expect(build.summary).not.toBeNull()
    expect(build.excessTokens).toBe(0)
    expect(build.estimatedTokens).toBeLessThan(usableInputTokens(inputBudget(model)))
    expect(build.context.at(-1)?.content).toBe('next')
    expect((await msgs.listMessages('a', 'c')).length).toBe(40)
    for (const call of inferMock.mock.calls) {
      expect(call[6]).toMatchObject({ tools_enabled:false, thinking_level:'low' })
      expect(call[3].length).toBeLessThan(100)
      expect(call[3].reduce((n: number, m: {content:string}) => n+estimateTokens(m.content),0)).toBeLessThan(usableInputTokens(inputBudget(model)))
    }
  })

  it('splits over-100-message history and reuses a prior handoff on repeated manual compaction', async () => {
    for (let i=1; i<=160; i++) await msg('a', 'c', `message ${i}`, 'user', i)
    mockSummary('Prior decisions and results.')
    expect((await compactConversation('a', 'c', 'auto', {fromIndex:0,toIndex:120})).ok).toBe(true)
    expect(inferMock.mock.calls.every((c) => c[3].length < 100)).toBe(true)
    const firstCount = inferMock.mock.calls.length
    expect((await compactConversation('a', 'c', 'auto', {fromIndex:0,toIndex:120})).ok).toBe(true)
    expect(inferMock).toHaveBeenCalledTimes(firstCount)
    expect((await compactConversation('a', 'c', 'auto', {fromIndex:0,toIndex:150})).ok).toBe(true)
    expect(inferMock.mock.calls.at(-1)?.[3][0].content).toContain('Prior decisions')
    expect(inferMock.mock.calls.at(-1)?.[3].some((m:{content:string})=>m.content==='message 1')).toBe(false)
  })

  it('splits a huge individual message into bounded summary requests', async () => {
    await msg('a','c',big(100_000),'assistant',1)
    mockSummary('Tool output and unresolved task.')
    const result = await compactConversation('a','c','auto',{fromIndex:0,toIndex:0,modelInfo:{context_window:8000,max_output_tokens:1024}})
    expect(result.ok).toBe(true)
    expect(inferMock.mock.calls.length).toBeGreaterThan(1)
    expect(inferMock.mock.calls.every((c)=>c[3].reduce((n:number,m:{content:string})=>n+estimateTokens(m.content),0)<6464)).toBe(true)
  })

  it('compacts an oversized history message even if it fits a large model token window', async () => {
    await msg('a', 'c', big(1_000_001), 'assistant', 1)
    mockSummary('Large historical file summarized; originals preserved.')
    const build = await prepareContextForTurn('a', 'c', 'next', { context_window: 1_000_000, max_output_tokens: 4096, full_id: 'large' })
    expect(build.summary).not.toBeNull()
    expect(build.context.every((m) => new TextEncoder().encode(m.content).length <= 1_000_000)).toBe(true)
    expect((await msgs.listMessages('a', 'c'))[0].content).toHaveLength(1_000_001)
  })

  it('handles terminal SSE errors immediately, cancels the request, and never retries permanent failures', async () => {
    await msg('a','c','hello','user',1)
    const cancel = vi.fn()
    inferMock.mockImplementation((_c,_m,_p,_x,onEvent)=>{onEvent({type:'error',message:'context rejected'});return cancel})
    const result = await compactConversation('a','c','auto',{fromIndex:0,toIndex:0})
    expect(result).toMatchObject({ok:false,error:'context rejected',attempts:1})
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(inferMock).toHaveBeenCalledTimes(1)
  })

  it('Stop aborts active summary inference and prevents saving a late result', async () => {
    await msg('a','c','hello','user',1)
    const controller = new AbortController()
    const cancel = vi.fn()
    let onEvent!: (event:unknown)=>void
    inferMock.mockImplementation((_c,_m,_p,_x,event)=>{onEvent=event;return cancel})
    const result = compactConversation('a','c','auto',{fromIndex:0,toIndex:0,signal:controller.signal})
    await vi.waitFor(()=>expect(inferMock).toHaveBeenCalledTimes(1))
    controller.abort()
    expect((await result).ok).toBe(false)
    onEvent({type:'done',status:'success',content:'late',finish_reason:'stop'})
    expect(await summ.getSummary('a','c')).toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('does not install a stale summary after a covered message is edited during inference', async () => {
    await msg('a','c','old decision','user',1)
    let done!: (event:unknown)=>void
    inferMock.mockImplementation((_c,_m,_p,_x,onEvent)=>{done=onEvent;return ()=>{}})
    const pending = compactConversation('a','c','auto',{fromIndex:0,toIndex:0})
    await vi.waitFor(()=>expect(inferMock).toHaveBeenCalledTimes(1))
    await msgs.replaceMessageContent('a','m1','new decision')
    done({type:'done',status:'success',content:'old decision summary',finish_reason:'stop'})
    expect((await pending).ok).toBe(false)
    expect(await summ.getSummary('a','c')).toBeUndefined()
  })

  it('invalidates summaries after editing or rewinding their source history', async () => {
    for(let i=1;i<=5;i++) await msg('a','c',`decision ${i}`,'user',i)
    mockSummary('old decisions')
    await compactConversation('a','c','auto',{fromIndex:0,toIndex:3})
    await msgs.replaceMessageContent('a','m2','new decision')
    expect(await summ.getSummary('a','c')).toBeUndefined()
    await compactConversation('a','c','auto',{fromIndex:0,toIndex:3})
    await msgs.deleteMessagesAfter('a','c','m2')
    expect(await summ.getSummary('a','c')).toBeUndefined()
    expect((await msgs.listMessages('a','c')).length).toBe(2)
  })

  it('can compact abandoned in-flight history without losing originals or retaining a stale handoff on continuation', async () => {
    await msgs.putMessage('a', { id: 'm1', accountId: 'a', conversationId: 'c', role: 'assistant', content: 'Partial work before refresh', createdAt: 1, generation: { pending: true } })
    mockSummary('Partial work completed; checks still pending.')
    expect((await compactConversation('a', 'c', 'auto', { fromIndex: 0, toIndex: 0 })).ok).toBe(true)
    const original = await msgs.getMessage('a', 'm1')
    expect(original?.content).toBe('Partial work before refresh')
    expect(original?.generation?.pending).toBe(true)
    await msgs.putMessage('a', { ...original!, content: original!.content + ' and continued' })
    expect(await summ.getSummary('a', 'c')).toBeUndefined()
  })

  it('does not treat a known exhausted input budget as an unknown large window', async () => {
    await msg('a', 'c', 'history to compact', 'user', 1)
    mockSummary('summary')
    const result = await compactConversation('a', 'c', 'tiny', { fromIndex: 0, toIndex: 0, modelInfo: { context_window: 128, max_output_tokens: 32 } })
    expect(result.ok).toBe(false)
    expect(inferMock).not.toHaveBeenCalled()
    expect(await summ.getSummary('a', 'c')).toBeUndefined()
  })

  it('invalidates only the owning summary on a generic covered-message overwrite', async () => {
    for (const accountId of ['a', 'b']) {
      for (let i = 1; i <= 5; i++) await msg(accountId, 'c', `decision ${i}`, 'user', i)
    }
    mockSummary('prior decisions')
    await compactConversation('a', 'c', 'auto', { fromIndex: 0, toIndex: 3 })
    await compactConversation('b', 'c', 'auto', { fromIndex: 0, toIndex: 3 })
    await msg('a', 'c', 'appended after the covered prefix', 'assistant', 6)
    expect(await summ.getSummary('a', 'c')).toBeDefined()
    const overwritten = await msgs.getMessage('a', 'm2')
    await msgs.putMessage('a', { ...overwritten!, content: 'changed by continuation or import' })
    expect(await summ.getSummary('a', 'c')).toBeUndefined()
    expect(await summ.getSummary('b', 'c')).toBeDefined()
  })

  it('does not install a handoff when an attachment changes during inference', async () => {
    await msg('a', 'c', 'inspect the attached file', 'user', 1)
    let done!: (event: unknown) => void
    inferMock.mockImplementation((_c, _m, _p, _x, onEvent) => { done = onEvent; return () => {} })
    const pending = compactConversation('a', 'c', 'auto', { fromIndex: 0, toIndex: 0 })
    await vi.waitFor(() => expect(inferMock).toHaveBeenCalledTimes(1))
    const original = await msgs.getMessage('a', 'm1')
    await msgs.putMessage('a', { ...original!, attachments: [{ name: 'new.txt', mime: 'text/plain', size: 2, mediaId: 'new-media' }] })
    done({ type: 'done', status: 'success', content: 'old attachment decisions', finish_reason: 'stop' })
    expect((await pending).ok).toBe(false)
    expect(await summ.getSummary('a', 'c')).toBeUndefined()
  })

  it('preserves tool evidence and media references in the handoff input without private reasoning', async () => {
    await msgs.putMessage('a',{id:'m1',accountId:'a',conversationId:'c',role:'assistant',content:'Edited files.',createdAt:1,
      attachments:[{name:'logo.png',mime:'image/png',size:10,mediaId:'media-1'}],
      trace:{thinking:'private reasoning',activities:[{id:'t1',kind:'tool',label:'npm test',status:'completed',output:'12 tests passed'}]}})
    mockSummary('Checks: 12 tests passed. media-1 available.')
    expect((await compactConversation('a','c','auto',{fromIndex:0,toIndex:0})).ok).toBe(true)
    const text = inferMock.mock.calls[0][3].map((m:{content:string})=>m.content).join(' ')
    expect(text).toContain('12 tests passed')
    expect(text).toContain('media-1')
    expect(text).not.toContain('private reasoning')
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