// Part 1 tests: the local-data tool bridge executor operates on the authenticated
// account's IndexedDB, validates tool ids/args, bounds results, and isolates
// accounts. It never returns the whole DB.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as msgs from '../storage/messages'
import * as mem from '../storage/memories'
import { newId } from '../storage/interface'
import type { LocalToolRequest } from '../api'
import { executeLocalTool } from '../localTools'
import * as tp from '../storage/taskPlans'

// The executor closure isn't exported; expose it via a small internal seam.
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    postToolResult: vi.fn().mockResolvedValue(true),
    setLocalToolHandler: vi.fn(),
  }
})

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => {
    req.onsuccess = () => r()
    req.onerror = () => r()
  })
  await openDB()
  vi.clearAllMocks()
})

async function seedMsg(aid: string, cid: string, content: string, role: 'user' | 'assistant') {
  await msgs.putMessage(aid, {
    id: newId(),
    accountId: aid,
    conversationId: cid,
    role,
    content,
    createdAt: Date.now(),
  })
}

describe('local tool bridge executor', () => {
  it('personal_memory save/get/search/delete work and are account-scoped', async () => {
    const aid = 'acct-1'
    const req = (r: Partial<LocalToolRequest>): LocalToolRequest => ({
      request_id: 'req-1',
      tool_id: 'personal_memory',
      args: {},
      ...r,
    })
    const save = await executeLocalTool(aid, undefined, req({ args: { operation: 'save', key: 'lang', value: 'Rust' } }))
    expect(save).toEqual({ ok: true, saved: 'lang' })
    expect((await executeLocalTool(aid, undefined, req({ args: { operation: 'get', key: 'lang' } })) as { value?: string })?.value).toBe('Rust')
    const res = await executeLocalTool(aid, undefined, req({ args: { operation: 'search', query: 'rust' } }))
    expect(Array.isArray(res) && res.length).toBe(1)
    expect((await executeLocalTool(aid, undefined, req({ args: { operation: 'delete', key: 'lang' } })) as { deleted?: string })?.deleted).toBe('lang')
    expect((await executeLocalTool(aid, undefined, req({ args: { operation: 'get', key: 'lang' } })) as { found?: boolean })?.found).toBe(false)
  })

  it('personal_memory edit updates an existing memory (schema/frontend parity)', async () => {
    const aid = 'acct-edit'
    const req = (args: Record<string, unknown>): LocalToolRequest => ({
      request_id: 'r',
      tool_id: 'personal_memory',
      args,
    })
    // Save then edit.
    await executeLocalTool(aid, undefined, req({ operation: 'save', key: 'lang', value: 'Rust' }))
    const edited = await executeLocalTool(aid, undefined, req({ operation: 'edit', key: 'lang', value: 'Rust 2021' }))
    expect((edited as { edited?: string })?.edited).toBe('lang')
    expect((await executeLocalTool(aid, undefined, req({ operation: 'get', key: 'lang' })) as { value?: string })?.value).toBe('Rust 2021')
    // Editing a NON-EXISTENT key must NOT create it (matches backend UPDATE semantics,
    // unlike save's upsert).
    const missing = await executeLocalTool(aid, undefined, req({ operation: 'edit', key: 'nope', value: 'x' }))
    expect((missing as { found?: boolean })?.found).toBe(false)
    expect((await executeLocalTool(aid, undefined, req({ operation: 'get', key: 'nope' })) as { found?: boolean })?.found).toBe(false)
  })

  it('conversation_search finds matching local messages and bounds results', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seedMsg(aid, cid, 'The cat sat on the mat', 'user')
    await seedMsg(aid, cid, 'I like cats', 'assistant')
    await seedMsg(aid, cid, 'unrelated weather', 'user')
    const req: LocalToolRequest = { request_id: 'r', tool_id: 'conversation_search', args: { query: 'cat' } }
    const res = await executeLocalTool(aid, cid, req) as Array<{ preview: string }>
    expect(res.length).toBe(2)
    expect(res.every((x) => typeof x.preview === 'string')).toBe(true)
  })

  it('wrong tool id returns an error, not a crash', async () => {
    const res = await executeLocalTool('acct-1', undefined, { request_id: 'r', tool_id: 'not_a_tool', args: {} })
    expect(res).toEqual({ error: expect.stringContaining('unknown local tool') })
  })

  it('account isolation: search never returns another account data', async () => {
    const a = 'acct-A'
    const b = 'acct-B'
    const cid = newId()
    await seedMsg(a, cid, 'secret plan X', 'user')
    // Other account searching the same conversation id sees nothing.
    const res = await executeLocalTool(b, cid, { request_id: 'r', tool_id: 'conversation_search', args: { query: 'secret' } }) as unknown as unknown[]
    expect(res.length).toBe(0)
    await mem.putMemory(a, 'personal', 'a-only')
    expect((await executeLocalTool(b, undefined, { request_id: 'r', tool_id: 'personal_memory', args: { operation: 'search', query: 'a-only' } }) as unknown[]).length).toBe(0)
  })
})

describe('local tool bridge: task-management tools', () => {
  const aid = 'acct-task'
  const cid = 'conv-task'
  const req = (tool_id: string, args: Record<string, unknown>): LocalToolRequest => ({ request_id: 'r', tool_id, args })

  it('create_task_plan resolves key-dependencies and returns real ids + statuses', async () => {
    const res = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'Site', objective: 'ship it',
      tasks: [
        { title: 'Research', key: 'k1' },
        { title: 'Design', key: 'k2', dependencies: ['k1'] },
      ],
    })) as { ok?: boolean; plan?: { id: string; status: string; tasks: Array<{ id: string; title: string; status: string; dependencies: string[] }> } }
    expect(res.ok).toBe(true)
    expect(res.plan).toBeTruthy()
    expect(res.plan!.status).toBe('draft')
    // k2 depended on k1 → stays queued; k1 ready.
    expect(res.plan!.tasks.find((t) => t.title === 'Research')!.status).toBe('ready')
    expect(res.plan!.tasks.find((t) => t.title === 'Design')!.status).toBe('queued')
    // Real ids are returned (non-empty).
    expect(res.plan!.tasks.every((t) => t.id.length > 0)).toBe(true)
    // Persisted locally.
    expect((await tp.latestPlan(aid, cid))!.id).toBe(res.plan!.id)
  })

  it('create is idempotent and returns the existing plan on conflict', async () => {
    const first = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'A', objective: 'o', tasks: [{ title: 't1' }],
    })) as { plan?: { id: string } }
    const second = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'B', objective: 'o', tasks: [{ title: 't2' }],
    })) as { error?: string; plan?: { id: string } }
    expect(second.error).toBeTruthy()
    expect(second.plan!.id).toBe(first.plan!.id)
    expect((await tp.latestPlan(aid, cid))!.title).toBe('A')
  })

  it('get_task_plan returns the active plan summary', async () => {
    const created = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'G', objective: 'o', tasks: [{ title: 't' }],
    })) as { plan?: { id: string } }
    const got = await executeLocalTool(aid, cid, req('get_task_plan', {})) as { id?: string; tasks?: Array<{ title: string }> }
    expect(got.id).toBe(created.plan!.id)
    expect(got.tasks![0].title).toBe('t')
  })

  it('update_task moves a task to in_progress and returns persisted state', async () => {
    const created = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'U', objective: 'o', tasks: [{ title: 'a' }],
    })) as { plan?: { id: string; version: number; tasks: Array<{ id: string }> } }
    const tid = created.plan!.tasks[0].id
    const upd = await executeLocalTool(aid, cid, req('update_task', {
      plan_id: created.plan!.id, task_id: tid, to: 'in_progress', expected_version: created.plan!.version,
    })) as { ok?: boolean; plan?: { tasks: Array<{ id: string; status: string }> } }
    expect(upd.ok).toBe(true)
    expect(upd.plan!.tasks[0].status).toBe('in_progress')
    // Persisted.
    const stored = await tp.getTaskPlan(aid, created.plan!.id)
    expect(stored!.tasks[0].status).toBe('in_progress')
  })

  it('complete_task requires a summary and records it; dependents promote', async () => {
    const created = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'C', objective: 'o',
      tasks: [{ title: 'a', key: 'a' }, { title: 'b', key: 'b', dependencies: ['a'] }],
    })) as { plan?: { id: string; tasks: Array<{ id: string; title: string }> } }
    const planId = created.plan!.id
    const aId = created.plan!.tasks.find((t) => t.title === 'a')!.id
    const bId = created.plan!.tasks.find((t) => t.title === 'b')!.id
    // Bare completion is rejected.
    const bare = await executeLocalTool(aid, cid, req('complete_task', { plan_id: planId, task_id: aId })) as { error?: string }
    expect(bare.error).toContain('summary')
    await executeLocalTool(aid, cid, req('update_task', { plan_id: planId, task_id: aId, to: 'in_progress' }))
    const done = await executeLocalTool(aid, cid, req('complete_task', { plan_id: planId, task_id: aId, summary: 'researched' })) as { plan?: { tasks: Array<{ id: string; status: string; result?: string }> } }
    const aDone = done.plan!.tasks.find((t) => t.id === aId)!
    expect(aDone.status).toBe('completed')
    expect(aDone.result).toContain('researched')
    // b was queued → promoted to ready now that a completed.
    const bNow = await executeLocalTool(aid, cid, req('get_task_plan', {})) as { tasks: Array<{ id: string; status: string }> }
    expect(bNow.tasks.find((t) => t.id === bId)!.status).toBe('ready')
  })

  it('revise_task_plan appends tasks and bumps version', async () => {
    const created = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'R', objective: 'o', tasks: [{ title: 't1' }],
    })) as { plan?: { id: string; version: number; tasks: Array<{ id: string; title: string }> } }
    const rev = await executeLocalTool(aid, cid, req('revise_task_plan', {
      plan_id: created.plan!.id, expected_version: created.plan!.version,
      add_tasks: [{ title: 't2', key: 'k', dependencies: [] }],
    })) as { ok?: boolean; plan?: { version: number; tasks: Array<{ id: string; title: string }> } }
    expect(rev.ok).toBe(true)
    expect(rev.plan!.tasks.length).toBe(2)
    expect(rev.plan!.version).toBeGreaterThan(created.plan!.version)
  })

  it('cancel_task_plan cancels queued tasks but preserves completed ones', async () => {
    const created = await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'X', objective: 'o', tasks: [{ title: 'done' }, { title: 'pending' }],
    })) as { plan?: { id: string; tasks: Array<{ id: string; title: string }> } }
    const planId = created.plan!.id
    const doneId = created.plan!.tasks.find((t) => t.title === 'done')!.id
    const pendingId = created.plan!.tasks.find((t) => t.title === 'pending')!.id
    await executeLocalTool(aid, cid, req('update_task', { plan_id: planId, task_id: doneId, to: 'in_progress' }))
    await executeLocalTool(aid, cid, req('complete_task', { plan_id: planId, task_id: doneId, summary: 'x' }))
    const cancelled = await executeLocalTool(aid, cid, req('cancel_task_plan', { plan_id: planId })) as { ok?: boolean; plan?: { status: string; tasks: Array<{ id: string; status: string }> } }
    expect(cancelled.ok).toBe(true)
    expect(cancelled.plan!.status).toBe('cancelled')
    const states = Object.fromEntries(cancelled.plan!.tasks.map((t) => [t.id, t.status]))
    expect(states[doneId]).toBe('completed')
    expect(states[pendingId]).toBe('cancelled')
  })

  it('task tools are isolated by account (same conversation id sees nothing)', async () => {
    await executeLocalTool('acct-A', cid, req('create_task_plan', { title: 'P', objective: 'o', tasks: [{ title: 't' }] }))
    const other = await executeLocalTool('acct-B', cid, req('get_task_plan', {})) as { error?: string }
    expect(other.error).toContain('no task plan')
  })

  it('begin_task_execution registers a contract and reports the ready/blocked/completed breakdown', async () => {
    // Use a FRESH conversation so create_task_plan actually creates a new plan
    // (the describe shares `cid`, and create is idempotent per conversation).
    const acc = 'acct-task-exec'
    const cvc = 'conv-task-exec'
    const onContract = vi.fn()
    const created = await executeLocalTool(acc, cvc, req('create_task_plan', {
      title: 'Exe', objective: 'run it',
      tasks: [
        { title: 'Done task', key: 'd' },
        { title: 'Ready task', key: 'r', dependencies: ['d'] },
        { title: 'Later task', key: 'l', dependencies: ['r'] },
      ],
    })) as { ok?: boolean; plan?: { id: string; tasks: Array<{ id: string; status: string }> } }
    expect(created.ok).toBe(true)
    const planId = created.plan!.id
    const doneId = created.plan!.tasks[0].id // 'Done task' (no deps) → ready first
    const readyId = created.plan!.tasks[1].id // 'Ready task' (depends on 'Done task')
    // Properly complete 'Done task': it must go in_progress before completed.
    await executeLocalTool(acc, cvc, req('update_task', { plan_id: planId, task_id: doneId, to: 'in_progress' }))
    await executeLocalTool(acc, cvc, req('complete_task', { plan_id: planId, task_id: doneId, summary: 'done work' }))
    // Now trigger the execution contract.
    const res = await executeLocalTool(acc, cvc, req('begin_task_execution', { plan_id: planId }), {
      onExecutionContract: onContract,
    }) as { ok?: boolean; error?: string; execution_contract_id?: string; ready?: Array<{ id: string }>; queued?: Array<{ id: string }> }
    expect(res.ok).toBe(true)
    expect(res.execution_contract_id).toBeTruthy()
    // 'Ready task' now has its dependency met → should be ready; 'Later' stays queued.
    expect(res.ready!.some((t) => t.id === readyId)).toBe(true)
    expect(res.queued!.every((t) => t.id !== readyId)).toBe(true)
    // The contract is registered with the host.
    expect(onContract).toHaveBeenCalledTimes(1)
    expect(onContract.mock.calls[0][0].planId).toBe(planId)
  })
})
describe('local tool bridge: persistent documents', () => {
  const aid = 'acct-doc'
  const cid = 'conv-doc'
  const req = (tool_id: string, args: Record<string, unknown>): LocalToolRequest => ({ request_id: 'r', tool_id, args })

  it('creates, reads, and targetedly edits a document (collaborative file workspace)', async () => {
    const created = await executeLocalTool(aid, cid, req('create_document', {
      name: 'page.html', kind: 'html', content: '<h1>Hello</h1><p>First draft.</p>',
    })) as { ok?: boolean; name?: string; kind?: string }
    expect(created.ok).toBe(true)
    expect(created.name).toBe('page.html')

    // Read it back in full (so subagents can collaborate).
    const read = await executeLocalTool(aid, cid, req('read_document', { name: 'page.html' })) as { ok?: boolean; content?: string }
    expect(read.ok).toBe(true)
    expect(read.content).toContain('First draft.')

    // Targetedly edit ONE part (does not regenerate the whole document).
    const edit = await executeLocalTool(aid, cid, req('edit_document', {
      name: 'page.html', search: 'First draft.', replace: 'Revised text.',
    })) as { ok?: boolean; new_size?: number }
    expect(edit.ok).toBe(true)
    const after = await executeLocalTool(aid, cid, req('read_document', { name: 'page.html' })) as { content?: string }
    expect(after.content).toContain('Revised text.')
    expect(after.content).not.toContain('First draft.')
  })

  it('rejects a targeted edit when the search text is ambiguous or missing', async () => {
    await executeLocalTool(aid, cid, req('create_document', { name: 'amb.txt', kind: 'text', content: 'apples and oranges and apples' }))
    // "apples" appears twice → must refuse (would be an ambiguous, guessy edit).
    const amb = await executeLocalTool(aid, cid, req('edit_document', { name: 'amb.txt', search: 'apples', replace: 'bananas' }))
    expect((amb as { error?: string })?.error).toContain('must appear exactly once')
    // Missing document.
    const missing = await executeLocalTool(aid, cid, req('read_document', { name: 'nope.txt' }))
    expect((missing as { error?: string })?.error).toContain('not found')
  })
})
