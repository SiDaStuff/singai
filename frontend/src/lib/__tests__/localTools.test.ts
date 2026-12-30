// Part 1 tests: the local-data tool bridge executor operates on the authenticated
// account's IndexedDB, validates tool ids/args, bounds results, and isolates
// accounts. It never returns the whole DB.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as msgs from '../storage/messages'
import * as convs from '../storage/conversations'
import * as mem from '../storage/memories'
import { newId } from '../storage/interface'
import { type LocalToolRequest, postToolResult, setLocalToolHandler } from '../api'
import { enableLocalToolBridge, executeLocalTool } from '../localTools'
import * as tp from '../storage/taskPlans'
import * as docs from '../storage/documents'
import * as python from '../python'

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

async function seedMsg(
  aid: string,
  cid: string,
  content: string,
  role: 'user' | 'assistant',
  createdAt?: number,
) {
  await msgs.putMessage(aid, {
    id: newId(),
    accountId: aid,
    conversationId: cid,
    role,
    content,
    createdAt: createdAt ?? Date.now(),
  })
}

async function seedConversation(aid: string, cid: string, updatedAt?: number) {
  const now = updatedAt ?? Date.now()
  await convs.putConversation(aid, {
    id: cid,
    accountId: aid,
    title: cid,
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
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
    await seedConversation(aid, cid)
    await seedMsg(aid, cid, 'The cat sat on the mat', 'user')
    await seedMsg(aid, cid, 'I like cats', 'assistant')
    await seedMsg(aid, cid, 'unrelated weather', 'user')
    const req: LocalToolRequest = { request_id: 'r', tool_id: 'conversation_search', args: { query: 'cat' } }
    const res = await executeLocalTool(aid, cid, req) as Array<{ preview: string }>
    expect(res.length).toBe(2)
    expect(res.every((x) => typeof x.preview === 'string')).toBe(true)
  })

  it('conversation_search and historical_message_retrieval span ALL conversations', async () => {
    const aid = 'acct-multi'
    const older = newId()
    const active = newId()
    await seedConversation(aid, older, 1_000)
    await seedConversation(aid, active, 2_000)
    await seedMsg(aid, older, 'my bike lock code is 4321', 'user', 1_000)
    await seedMsg(aid, active, 'nothing relevant here', 'user', 2_000)

    // A search issued from the ACTIVE conversation must still find the older one.
    const found = await executeLocalTool(aid, active, {
      request_id: 'r', tool_id: 'conversation_search', args: { query: 'bike lock' },
    }) as Array<{ conversationId: string; preview: string }>
    expect(found.length).toBe(1)
    expect(found[0]!.conversationId).toBe(older)

    // Historical retrieval is also account-wide, not conversation-bound.
    const hist = await executeLocalTool(aid, active, {
      request_id: 'r', tool_id: 'historical_message_retrieval', args: { query: 'bike lock' },
    }) as Array<{ conversationId: string; content: string }>
    expect(hist.length).toBe(1)
    expect(hist[0]!.conversationId).toBe(older)

    // Without a query it returns recent messages across conversations, newest first.
    const recent = await executeLocalTool(aid, active, {
      request_id: 'r', tool_id: 'historical_message_retrieval', args: { limit: 2 },
    }) as Array<{ conversationId: string }>
    expect(recent.map((m) => m.conversationId)).toEqual([active, older])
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
    })) as { ok?: boolean; resumed?: boolean; plan?: { id: string } }
    expect(second).toMatchObject({ ok: true, resumed: true })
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

  it('completes ready tasks together, checks each result and notifies only once across retries', async () => {
    await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'Batch', objective: 'Report', tasks: [{ title: 'Read', key: 'a' }, { title: 'Write', dependencies: ['a'] }],
    }))
    const plan = (await tp.latestPlan(aid, cid))!
    const [a, b] = plan.tasks
    const opts = { onTaskPlanChanged: vi.fn() }
    const complete = (summary: string) => req('complete_task', {
      plan_id: plan.id, task_id: a.id, evidence: 'Read the source', also_completed: [{ task_id: b.id, summary }],
    })
    expect(await executeLocalTool(aid, cid, req('complete_task', { plan_id: plan.id, task_id: b.id, result: 'too early' }), opts))
      .toMatchObject({ error: expect.stringContaining('dependencies') })
    expect(await executeLocalTool(aid, 'wrong', complete('Wrote report'), opts)).toHaveProperty('error')
    expect(await executeLocalTool(aid, cid, complete('  '), opts)).toHaveProperty('error')
    expect(await tp.latestPlan(aid, cid)).toEqual(plan)
    const done = await executeLocalTool(aid, cid, complete('Wrote report'), opts)
    expect(done).toMatchObject({ completed: [a.id, b.id], plan: { status: 'completed', version: plan.version + 1 } })
    expect(await executeLocalTool(aid, cid, complete('Wrote report'), opts)).toMatchObject({ changed: false, completed: [] })
    expect(opts.onTaskPlanChanged).toHaveBeenCalledTimes(1)
    expect(opts.onTaskPlanChanged).toHaveBeenCalledWith(cid, true)
    expect((await tp.latestPlan(aid, cid))!.version).toBe(plan.version + 1)
  })

  it('keeps both results when independent direct completions run concurrently', async () => {
    await executeLocalTool(aid, cid, req('create_task_plan', {
      title: 'Parallel', objective: 'Report', tasks: [{ title: 'One' }, { title: 'Two' }],
    }))
    const plan = (await tp.latestPlan(aid, cid))!
    const [a, b] = plan.tasks
    await Promise.all([
      executeLocalTool(aid, cid, req('update_task', { plan_id: plan.id, task_id: a.id, to: 'completed', summary: 'Checked one' })),
      executeLocalTool(aid, cid, req('complete_task', { plan_id: plan.id, task_id: b.id, result: 'Checked two' })),
    ])
    const saved = (await tp.latestPlan(aid, cid))!
    expect(saved.status).toBe('completed')
    expect(saved.tasks.map(t => t.result)).toEqual(['Checked one', 'Checked two'])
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

  it('stores a complete large document in one call and preserves literal replacement text', async () => {
    const content = '<html><body><pre>' + 'Complete source line.\n'.repeat(5_000) + '</pre><p>REPLACE_ME</p></body></html>'
    const created = await executeLocalTool(aid, cid, req('create_document', {
      name: 'complete.html', kind: 'html', content,
    })) as { ok?: boolean; size?: number }
    expect(created.ok).toBe(true)
    expect(created.size).toBe(content.length)
    expect((await docs.getDocument(aid, 'complete.html', cid))?.content).toBe(content)

    // JavaScript replacement patterns are ordinary document text, especially
    // in generated code. They must not duplicate the match or surrounding file.
    const replacement = "$& $$ $` $' ${price}"
    const edited = await executeLocalTool(aid, cid, req('edit_document', {
      name: 'complete.html', search: 'REPLACE_ME', replace: replacement,
    })) as { ok?: boolean }
    expect(edited.ok).toBe(true)
    expect((await docs.getDocument(aid, 'complete.html', cid))?.content)
      .toBe(content.split('REPLACE_ME').join(replacement))
  })

  it('rejects missing document content without overwriting a saved file', async () => {
    await executeLocalTool(aid, cid, req('create_document', { name: 'safe.txt', kind: 'text', content: 'Keep this.' }))
    const missing = await executeLocalTool(aid, cid, req('create_document', { name: 'safe.txt', kind: 'text' })) as { error?: string }
    expect(missing.error).toContain('content')
    expect((await docs.getDocument(aid, 'safe.txt', cid))?.content).toBe('Keep this.')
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

  it('never silently deletes text when `replace` is omitted', async () => {
    await executeLocalTool(aid, cid, req('create_document', {
      name: 'safe.txt', kind: 'text', content: 'keep this sentence intact',
    }))
    // The model forgot `replace`. Treating that as "" would delete the match.
    const res = await executeLocalTool(aid, cid, req('edit_document', {
      name: 'safe.txt', search: 'keep this',
    })) as { error?: string }
    expect(res.error).toContain('requires "replace"')
    const after = await executeLocalTool(aid, cid, req('read_document', { name: 'safe.txt' })) as { content?: string }
    expect(after.content).toBe('keep this sentence intact')

    // An EXPLICIT empty string still deletes, as documented.
    const del = await executeLocalTool(aid, cid, req('edit_document', {
      name: 'safe.txt', search: 'sentence ', replace: '',
    })) as { ok?: boolean }
    expect(del.ok).toBe(true)
    const deleted = await executeLocalTool(aid, cid, req('read_document', { name: 'safe.txt' })) as { content?: string }
    expect(deleted.content).toBe('keep this intact')
  })

  it('lists available documents when an edit targets a name that does not exist', async () => {
    await executeLocalTool(aid, cid, req('create_document', {
      name: 'exists.md', kind: 'markdown', content: '# hi',
    }))
    const res = await executeLocalTool(aid, cid, req('edit_document', {
      name: 'missing.md', search: 'x', replace: 'y',
    })) as { error?: string; available_documents?: string[] }
    expect(res.error).toContain('not found')
    expect(res.available_documents).toContain('exists.md')
  })

  it('returns complete large documents and supports explicit paging', async () => {
    // Explicit paging is optional and never changes the stored source.
    const body = 'x'.repeat(1_200_000)
    await executeLocalTool(aid, cid, req('create_document', {
      name: 'big.txt', kind: 'text', content: body,
    }))

    const first = await executeLocalTool(aid, cid, req('read_document', { name: 'big.txt', limit: 40000 })) as {
      content?: string; total_chars?: number; truncated?: boolean; next_offset?: number
    }
    expect(first.total_chars).toBe(body.length)
    expect(first.truncated).toBe(true)
    expect(first.content!.length).toBeLessThan(120_000)
    expect(first.next_offset).toBe(first.content!.length)

    // Following the cursor reaches the end and reports completion.
    const second = await executeLocalTool(aid, cid, req('read_document', {
      name: 'big.txt', offset: first.next_offset, limit: 40000,
    })) as { content?: string; truncated?: boolean; next_offset?: number }
    expect(second.truncated).toBe(true)
    expect(second.next_offset).toBe(first.content!.length + second.content!.length)

    const last = await executeLocalTool(aid, cid, req('read_document', {
      name: 'big.txt', offset: second.next_offset,
    })) as { truncated?: boolean; returned_chars?: number }
    expect(last.truncated).toBe(false)
    expect(last.returned_chars).toBe(body.length - second.next_offset!)

    // A small document is returned whole with no paging metadata.
    await executeLocalTool(aid, cid, req('create_document', { name: 'small.txt', kind: 'text', content: 'hi' }))
    const small = await executeLocalTool(aid, cid, req('read_document', { name: 'small.txt' })) as {
      content?: string; truncated?: boolean; next_offset?: number
    }
    expect(small.content).toBe('hi')
    expect(small.truncated).toBe(false)
    expect(small.next_offset).toBeUndefined()
  })

  it('never splits a surrogate pair at a page boundary', async () => {
    // Astral characters are 2 UTF-16 units, so a fixed-size window can land in the
    // middle of one and emit a lone surrogate to the model.
    const body = 'a' + '😀'.repeat(20_001)
    await executeLocalTool(aid, cid, req('create_document', {
      name: 'emoji.txt', kind: 'text', content: body,
    }))

    const pages: string[] = []
    let offset: number | undefined
    for (let i = 0; i < 5; i += 1) {
      const page = (await executeLocalTool(aid, cid, req('read_document', {
        name: 'emoji.txt', ...(offset === undefined ? {} : { offset }),
      }))) as { content?: string; truncated?: boolean; next_offset?: number }
      const chunk = page.content ?? ''
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
      expect(chunk).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
      pages.push(chunk)
      if (!page.truncated) break
      expect(page.next_offset).toBeGreaterThan(offset ?? 0)
      offset = page.next_offset
    }

    // Paging with the reported cursors reconstructs the document exactly.
    expect(pages.join('')).toBe(body)
  })

  it('returns escaped document text intact beyond the former bridge cap', async () => {
    const body = '\u0000'.repeat(40_000)
    await executeLocalTool(aid, cid, req('create_document', { name: 'escaped.txt', kind: 'text', content: body }))
    let offset = 0
    let restored = ''
    for (let i = 0; i < 5; i += 1) {
      const page = await executeLocalTool(aid, cid, req('read_document', { name: 'escaped.txt', offset })) as {
        content: string; truncated: boolean; next_offset?: number
      }
      expect(page.content).toBe(body)
      expect(page.truncated).toBe(false)
      restored += page.content
      if (!page.truncated) break
      expect(page.next_offset).toBeGreaterThan(offset)
      offset = page.next_offset!
    }
    expect(restored).toBe(body)
  })

  it('advances at least one code point even with a tiny limit', async () => {
    // limit:1 inside an astral character would otherwise snap to an empty page and
    // the model would loop forever.
    const body = '😀😀😀'
    await executeLocalTool(aid, cid, req('create_document', {
      name: 'tiny.txt', kind: 'text', content: body,
    }))

    const seen: string[] = []
    let offset = 0
    for (let i = 0; i < 10; i += 1) {
      const page = (await executeLocalTool(aid, cid, req('read_document', {
        name: 'tiny.txt', offset, limit: 1,
      }))) as { content?: string; truncated?: boolean; next_offset?: number }
      expect(page.content!.length).toBeGreaterThan(0)
      seen.push(page.content!)
      if (!page.truncated) break
      offset = page.next_offset!
    }
    expect(seen.join('')).toBe(body)
  })
})

// ---- ARTIFACT tools (renamed + expanded workspace) ----------------------
describe('artifact tools', () => {
  const aid = 'acct-artifact'
  const cid = 'conv-artifact'
  const req = (tool_id: string, args: Record<string, unknown>): LocalToolRequest => ({ request_id: 'r', tool_id, args })

  async function seedArtifact(name: string, kind: string, content: string) {
    await executeLocalTool(aid, cid, req('create_artifact', { name, kind, content }))
  }

  it('create_artifact stores the file and reports its sections', async () => {
    const content = '# Home\nIntro\n\n## Pricing\n$9'
    const created = await executeLocalTool(aid, cid, req('create_artifact', {
      name: 'site.html', kind: 'html', content,
    })) as { ok?: boolean; sections?: { title: string }[]; size?: number }
    expect(created.ok).toBe(true)
    expect(created.size).toBe(content.length)
    expect(created.sections!.map((s) => s.title)).toContain('Home')
    // It lands in the same persistent store as the legacy document tools.
    expect((await docs.getDocument(aid, 'site.html', cid))?.content).toBe(content)
  })

  it('read_artifact returns a paged window with a cursor', async () => {
    const body = 'y'.repeat(60_000)
    await seedArtifact('big.html', 'text', body)
    const first = await executeLocalTool(aid, cid, req('read_artifact', { name: 'big.html', limit: 40000 })) as {
      content?: string; truncated?: boolean; next_offset?: number
    }
    expect(first.truncated).toBe(true)
    expect(first.content!.length).toBeGreaterThan(0)
    const second = await executeLocalTool(aid, cid, req('read_artifact', {
      name: 'big.html', offset: first.next_offset,
    })) as { content?: string; truncated?: boolean }
    expect(first.content! + second.content!).toBe(body)
  })

  it('retains the complete source after reopening the store and paging a long section', async () => {
    const name = 'mixed.md'
    const section = '# Source\r\n' + ' '.repeat(480) + '🧭\t \r\n' + '  value += 1\r\n'.repeat(5000) + '\n\tend()  \r\n\r\n'
    const content = '# Intro\r\n' + section
    const created = await executeLocalTool(aid, cid, req('create_artifact', { name, kind: 'markdown', content })) as {
      preview_text: string; size: number
    }
    expect(created.size).toBe(content.length)
    expect(created.preview_text).toBe(content.slice(0, 499))
    await closeDB()
    expect((await docs.listConversationDocuments(aid, cid))[0].content).toBe(content)
    let restored = ''
    let from_char = 0
    for (let i = 0; i < 4; i++) {
      const page = await executeLocalTool(aid, cid, req('view_artifact_section', { name, section: 'Source', from_char })) as {
        content: string; total_chars: number; next_offset?: number
      }
      expect(page.total_chars).toBe(section.length)
      restored += page.content
      if (page.next_offset === undefined) break
      expect(page.next_offset).toBeGreaterThan(from_char)
      from_char = page.next_offset
    }
    expect(restored).toBe(section)
  })

  it('passes Python complete files beyond 20 entries and 60k characters, without byte-budget omissions', async () => {
    const run = vi.spyOn(python, 'runPython').mockResolvedValue({ ok: true })
    try {
      const content = '  value += 1\r\n'.repeat(5100) + '\tend()  \r\n'
      for (let i = 0; i < 23; i++) {
        await docs.putDocument({ id: String(i), accountId: aid, conversationId: cid, name: i + '.py', kind: 'py',
          content: i < 2 ? '🧭'.repeat(250_000) : content, createdAt: i, updatedAt: i })
      }
      await docs.putDocument({ id: 'old', accountId: aid, conversationId: cid, name: 'old.txt', kind: 'text',
        content: '界'.repeat(500_000), createdAt: -1, updatedAt: -1 })
      await executeLocalTool(aid, cid, req('run_python', { code: 'print(omitted_artifacts)' }))
      const input = run.mock.calls[0][0]
      expect(Object.keys(input.artifacts)).toHaveLength(24)
      expect(input.artifacts['2.py']).toBe(content)
      expect(input.artifacts['0.py']).toBe('🧭'.repeat(250_000))
      expect(input.artifacts['old.txt']).toBe('界'.repeat(500_000))
      expect(input.files).toHaveLength(24)
    } finally {
      run.mockRestore()
    }
  })

  it('edit_artifact makes a targeted replacement', async () => {
    await seedArtifact('edit.html', 'text', 'before MIDDLE after')
    const res = await executeLocalTool(aid, cid, req('edit_artifact', {
      name: 'edit.html', search: 'MIDDLE', replace: 'REPLACED',
    })) as { ok?: boolean; new_size?: number }
    expect(res.ok).toBe(true)
    expect((await docs.getDocument(aid, 'edit.html', cid))?.content)
      .toBe('before REPLACED after')
  })

  it('retains every successful edit when tools write to one artifact concurrently', async () => {
    const name = 'parallel.md'
    await seedArtifact(name, 'markdown', '# Code\nfirst\nsecond\nthird\n')
    const results = await Promise.all(['edit_document', 'edit_artifact', 'edit_artifact_section'].map((tool, i) =>
      executeLocalTool(aid, cid, req(tool, {
        name, section: 'Code', search: ['first', 'second', 'third'][i], replace: '  ' + i + '  ',
      })),
    ))
    for (const result of results) expect(result).toMatchObject({ ok: true })
    expect((await docs.getDocument(aid, name, cid))?.content).toBe('# Code\n  0  \n  1  \n  2  \n')
  })

  it('list_artifact_sections returns a compact index', async () => {
    const content = '# One\nbody\n\n## Two\nmore'
    await seedArtifact('idx.md', 'markdown', content)
    const res = await executeLocalTool(aid, cid, req('list_artifact_sections', { name: 'idx.md' })) as {
      ok?: boolean; sections?: { title: string; start_line: number; end_line: number }[]
    }
    expect(res.ok).toBe(true)
    expect(res.sections!.map((s) => s.title)).toEqual(['One', 'Two'])
  })

  it('view_artifact_section returns exactly the named section', async () => {
    const content = '# One\nalpha\n\n## Two\nbeta\n\ngamma'
    await seedArtifact('view.md', 'markdown', content)
    const res = await executeLocalTool(aid, cid, req('view_artifact_section', {
      name: 'view.md', section: 'Two',
    })) as { ok?: boolean; content?: string; total_chars?: number }
    expect(res.ok).toBe(true)
    // The section spans its heading through the content before the next heading.
    expect(res.content).toBe('## Two\nbeta\n\ngamma')
    expect(res.total_chars).toBe('## Two\nbeta\n\ngamma'.length)
  })

  it('view_artifact_section also works by line range', async () => {
    const content = 'l1\nl2\nl3\nl4'
    await seedArtifact('lines.txt', 'text', content)
    const res = await executeLocalTool(aid, cid, req('view_artifact_section', {
      name: 'lines.txt', start_line: 2, end_line: 3,
    })) as { content?: string }
    expect(res.content).toBe('l2\nl3')
  })

  it('edit_artifact_section edits only the named section (whitespace-tolerant)', async () => {
    const content = '# Header\n\nIntro text  here.\n\n## Footer\n\nKeep\nthis.'
    await seedArtifact('sp.html', 'html', content)
    const res = await executeLocalTool(aid, cid, req('edit_artifact_section', {
      name: 'sp.html', section: 'Header', search: 'Intro  text here.', replace: 'Revised intro.',
    })) as { ok?: boolean }
    expect(res.ok).toBe(true)
    const edited = (await docs.getDocument(aid, 'sp.html', cid))!.content
    expect(edited).toBe('# Header\n\nRevised intro.\n\n## Footer\n\nKeep\nthis.')
  })

  it.each([true, false])('preserves all whitespace outside an edit and literal replacement code (exact = %s)', async exact => {
    const name = 'code.py'
    const before = "\r\n# Before\npass\n\n# Code\r\n\r\n\tfirst('🧭  ok')  \r\n"
    const original = '\told(\r\n        42\r\n    )'
    const after = '  \r\n\r\n    last()\r\n\r\n# Footer\r\n\tkeep()  \r\n\r\n'
    const replace = "\tif True:\r\n\t\tprint(\"$& $$ $` $'\")  \r\n\r\n\tfinish()  "
    await seedArtifact(name, 'py', before + original + after)
    const res = await executeLocalTool(aid, cid, req('edit_artifact_section', {
      name, section: 'Code', search: exact ? original : 'old( 42 )', replace,
    }))
    expect(res).toMatchObject({ ok: true })
    expect((await docs.getDocument(aid, name, cid))!.content).toBe(before + (exact ? '' : '\t') + replace + after)
  })

  it('rejects ambiguous and empty matches without overwriting saved source', async () => {
    const name = 'unchanged.md'
    const content = '# Header\naaa\nalpha  beta\nalpha\tbeta\n'
    await seedArtifact(name, 'markdown', content)
    for (const tool of ['edit_artifact_section', 'edit_artifact', 'edit_document']) {
      for (const search of ['', 'aa', 'alpha beta']) {
        const res = await executeLocalTool(aid, cid, req(tool, { name, section: 'Header', search, replace: 'wrong' }))
        expect(res).toHaveProperty('error')
      }
    }
    expect((await docs.getDocument(aid, name, cid))!.content).toBe(content)
  })

  it('edit_artifact_section refuses a section that does not exist', async () => {
    await seedArtifact('sec.html', 'text', '# Real\nbody')
    const res = await executeLocalTool(aid, cid, req('edit_artifact_section', {
      name: 'sec.html', section: 'Nope', search: 'x', replace: 'y',
    })) as { error?: string }
    expect(res.error).toContain('section')
  })

  it('list_artifact_sections lists available artifacts when a name is missing', async () => {
    await seedArtifact('exists.md', 'markdown', '# hi')
    const res = await executeLocalTool(aid, cid, req('list_artifact_sections', { name: 'missing' })) as {
      error?: string; available_artifacts?: string[]
    }
    expect(res.error).toContain('not found')
    expect(res.available_artifacts).toContain('exists.md')
  })
})

it('blocks project summaries from the explicit memory tool as well', async () => {
  for (const operation of ['save', 'set']) {
    expect(await executeLocalTool('profile', 'chat', { request_id: 'x', tool_id: 'personal_memory', args: { operation, key: 'website_project', value: 'Building Neura (neura-ai.html)' } })).toHaveProperty('error')
  }
})


it('checks user intent per inference before a model can persist a plausible-looking preference', async () => {
  const request = { request_id: 's', tool_id: 'personal_memory', args: { operation: 'save', key: 'theme', value: 'Likes dark interfaces' } }
  const bridge = (text: string) => {
    enableLocalToolBridge('profile', 'chat', undefined, undefined, () => true, text)
    return vi.mocked(setLocalToolHandler).mock.calls.at(-1)![0]!
  }
  const project = bridge('Build a dark website called Neura')
  const negative = bridge("I prefer dark interfaces, but don't save this.")
  const explicit = bridge('I prefer dark interfaces. Please remember that.')
  for (const handler of [project, negative]) {
    await handler(request)
    expect(postToolResult).toHaveBeenLastCalledWith('s', expect.objectContaining({ error: expect.any(String) }))
    expect(await mem.getMemory('profile', 'theme')).toBeUndefined()
  }
  await explicit(request)
  expect((await mem.getMemory('profile', 'theme'))?.value).toBe(request.args.value)
})
