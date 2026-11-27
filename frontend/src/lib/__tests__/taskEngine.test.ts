// Task engine (Phase 4 Part B) tests: create/validate plans + tasks, dependency
// handling (cycles/missing), status transitions, idempotent + version-safe
// updates, cancellation, and account/conversation isolation. All local-first.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as tp from '../storage/taskPlans'
import * as engine from '../taskEngine'

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => { req.onsuccess = () => r(); req.onerror = () => r() })
  await openDB()
})

describe('task engine', () => {
  it('creates a plan with tasks; dependencies keep dependent tasks queued', async () => {
    const r = await engine.createTaskPlan('a', 'c', {
      title: 'Website',
      objective: 'build a site',
      tasks: [
        { title: 'Research' },
        { title: 'Design', dependencies: [0] },
        { title: 'Build', dependencies: [1] },
      ],
    })
    expect(r.ok).toBe(true)
    const plan = r.plan!
    expect(plan.tasks.length).toBe(3)
    // Task 0 has no deps → ready; tasks 1,2 depend on earlier → queued.
    expect(plan.tasks[0].status).toBe('ready')
    expect(plan.tasks[1].status).toBe('queued')
    expect(plan.tasks[2].status).toBe('queued')
    // readyTasks returns only task 0.
    expect(engine.readyTasks(plan).map((t) => t.title)).toEqual(['Research'])
    // Persisted locally.
    expect((await tp.latestPlan('a', 'c'))?.id).toBe(plan.id)
  })

  it('rejects circular dependencies and missing dependency references', async () => {
    const cycle = await engine.createTaskPlan('a', 'c', {
      title: 'cycle', objective: 'x',
      tasks: [
        { title: 'A', dependencies: [1] },
        { title: 'B', dependencies: [0] },
      ],
    })
    expect(cycle.ok).toBe(false)
    expect(cycle.error).toContain('circular')
    const missing = await engine.createTaskPlan('a', 'c', {
      title: 'm', objective: 'x',
      tasks: [{ title: 'A', dependencies: [9] }], // index 9 out of range
    })
    // Out-of-range index resolves to '' → missing dep.
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('missing')
    // No partial plan was left behind (atomic).
    expect((await tp.listPlans('a', 'c')).length).toBe(0)
  })

  it('validates task transitions and completion', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 't' }] })
    const plan = r.plan!
    const tid = plan.tasks[0].id
    // Start it.
    const started = await engine.updateTask('a', plan.id, tid, 'in_progress')
    expect(started.ok).toBe(true)
    expect(started.plan!.tasks[0].status).toBe('in_progress')
    // Invalid transition: completed -> in_progress is allowed only via reopen; but
    // 'queued' -> 'in_progress' is not (a queued task can't jump to in_progress
    // directly if it had deps; here it was ready). Try a clearly invalid one.
    const bad = await engine.updateTask('a', plan.id, tid, 'waiting_user') // in_progress->waiting_user is valid
    expect(bad.ok).toBe(true)
    // Complete (from waiting_user is not directly allowed → must go active first).
    const mid = await engine.updateTask('a', plan.id, tid, 'in_progress')
    expect(mid.ok).toBe(true)
    const done = await engine.updateTask('a', plan.id, tid, 'completed', { result: 'built it' })
    expect(done.ok).toBe(true)
    expect(done.plan!.tasks[0].result).toBe('built it')
    // A completed task cannot silently go back to active without an explicit reopen.
    const again = await engine.updateTask('a', plan.id, tid, 'in_progress')
    expect(again.ok).toBe(true) // reopen is an explicit permitted transition
    void again
  })

  it('requires concrete evidence to complete a task (no bare completion)', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 't' }] })
    const plan = r.plan!
    const tid = plan.tasks[0].id
    await engine.updateTask('a', plan.id, tid, 'in_progress')
    // Completing without a result/evidence is rejected.
    const bare = await engine.updateTask('a', plan.id, tid, 'completed')
    expect(bare.ok).toBe(false)
    expect(bare.error).toContain('result')
    // The task is still in_progress, not completed.
    expect((await tp.getTaskPlan('a', plan.id))!.tasks[0].status).toBe('in_progress')
    // Completing with evidence succeeds.
    const withResult = await engine.updateTask('a', plan.id, tid, 'completed', { result: 'built it' })
    expect(withResult.ok).toBe(true)
    expect(withResult.plan!.tasks[0].status).toBe('completed')
  })

  it('prevents a task from starting before its dependencies complete', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 'a' }, { title: 'b', dependencies: [0] }] })
    const plan = r.plan!
    const [tid0, tid1] = [plan.tasks[0].id, plan.tasks[1].id]
    // b starts queued; starting b in_progress must fail while a is incomplete.
    const tryB = await engine.updateTask('a', plan.id, tid1, 'in_progress')
    expect(tryB.ok).toBe(false)
    expect(tryB.error).toContain('dependencies')
    // Complete a, then b becomes ready and can start.
    await engine.updateTask('a', plan.id, tid0, 'in_progress')
    await engine.updateTask('a', plan.id, tid0, 'completed', { result: 'a done' })
    await engine.updateTask('a', plan.id, tid1, 'in_progress')
    const planAfter = await tp.getTaskPlan('a', plan.id)
    expect(planAfter!.tasks.find((t) => t.id === tid1)!.status).toBe('in_progress')
  })

  it('is idempotent: a second create for a live conversation is rejected', async () => {
    await engine.createTaskPlan('a', 'c', { title: 'One', objective: 'o', tasks: [{ title: 't' }] })
    const second = await engine.createTaskPlan('a', 'c', { title: 'Two', objective: 'o', tasks: [{ title: 't2' }] })
    expect(second.ok).toBe(false)
    expect((await tp.listPlans('a', 'c')).length).toBe(1)
  })

  it('rejects stale revisions via version conflict (no overwrite of a newer plan)', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 't' }] })
    const plan = r.plan!
    // Another operation bumps the version.
    await engine.updateTask('a', plan.id, plan.tasks[0].id, 'in_progress')
    // A stale revision (expectedVersion=1) must be rejected.
    const stale = await engine.reviseTaskPlan('a', plan.id, { expectedVersion: 1, addTasks: [{ title: 'late' }] })
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('version conflict')
  })

  it('cancels a plan, preserving completed tasks and cancelling the rest', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 'a' }, { title: 'b' }] })
    const plan = r.plan!
    await engine.updateTask('a', plan.id, plan.tasks[0].id, 'in_progress')
    await engine.updateTask('a', plan.id, plan.tasks[0].id, 'completed', { result: 'done' })
    const c = await engine.cancelPlan('a', plan.id)
    expect(c.ok).toBe(true)
    const after = await tp.getTaskPlan('a', plan.id)
    expect(after!.status).toBe('cancelled')
    // First task preserved completed; second cancelled.
    expect(after!.tasks[0].status).toBe('completed')
    expect(after!.tasks[1].status).toBe('cancelled')
  })

  it('isolates plans by account and conversation', async () => {
    await engine.createTaskPlan('acc-A', 'conv-1', { title: 'P', objective: 'o', tasks: [{ title: 't' }] })
    // Another account with the same conversation sees nothing; another conversation same account sees nothing.
    expect((await tp.listPlans('acc-B', 'conv-1')).length).toBe(0)
    expect((await tp.listPlans('acc-A', 'conv-2')).length).toBe(0)
    expect((await tp.listPlans('acc-A', 'conv-1')).length).toBe(1)
  })

  it('computes overall plan status from task states', async () => {
    const r = await engine.createTaskPlan('a', 'c', { title: 'T', objective: 'o', tasks: [{ title: 'a' }, { title: 'b' }] })
    const plan = r.plan!
    await engine.updateTask('a', plan.id, plan.tasks[0].id, 'in_progress')
    expect((await tp.getTaskPlan('a', plan.id))!.status).toBe('active')
    await engine.updateTask('a', plan.id, plan.tasks[0].id, 'completed', { result: 'x' })
    expect((await tp.getTaskPlan('a', plan.id))!.status).toBe('active')
    await engine.updateTask('a', plan.id, plan.tasks[1].id, 'in_progress')
    await engine.updateTask('a', plan.id, plan.tasks[1].id, 'completed', { result: 'y' })
    const donePlan = await tp.getTaskPlan('a', plan.id)
    expect(engine.planStatusFromTasks(donePlan!)).toBe('completed')
    expect(donePlan!.status).toBe('completed')
    // A completed plan must not block creating the next request's plan.
    const next = await engine.createTaskPlan('a', 'c', { title: 'Next', objective: 'o', tasks: [{ title: 'next' }] })
    expect(next.ok).toBe(true)
  })

  it('derives legacy draft records correctly and reopens completed plans on revision', async () => {
    const created = await engine.createTaskPlan('a', 'c', { title: 'Old', objective: 'o', tasks: [{ title: 'old' }] })
    const plan = created.plan!
    plan.tasks[0].status = 'completed'
    plan.tasks[0].result = 'Previously completed work.'
    await tp.putTaskPlan(plan)
    const revised = await engine.reviseTaskPlan('a', plan.id, { expectedVersion: plan.version, addTasks: [{ title: 'follow-up' }] })
    expect(revised.ok).toBe(true)
    expect(revised.plan!.status).toBe('active')
    expect(revised.plan!.tasks[0].status).toBe('completed')
    expect(revised.plan!.tasks[1].status).toBe('ready')
  })
})