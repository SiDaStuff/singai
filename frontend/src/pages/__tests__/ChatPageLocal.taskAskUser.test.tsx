// Phase 4B: ask_user ↔ task-state integration through the REAL ChatPageLocal
// wiring (deterministic — inferChat is mocked). Verifies: an ask_user during an
// active task sets that task + plan to `waiting_user` (persisted), the pending
// question records which task/plan to resume, rescue restores them after a
// refresh, and answering returns the task to `in_progress` exactly once.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { ChatPageLocal } from '../ChatPageLocal'
import { closeDB, openDB, DB_NAME } from '../../lib/storage/database'
import * as msgs from '../../lib/storage/messages'
import * as convs from '../../lib/storage/conversations'
import * as pq from '../../lib/storage/pendingQuestions'
import * as taskEngine from '../../lib/taskEngine'
import * as tp from '../../lib/storage/taskPlans'
import { postToolResult } from '../../lib/api'

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { id: 9, email: 'ask@test.dev', role: 'user' }, logout: vi.fn() }),
}))

type Handlers = { onEvent: (u: Record<string, unknown>) => void; onError: (e: Error) => void; cancel: () => void }
let latest: Handlers | null = null
let inferCalls = 0
let askRequestSeq = 0

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    metaApi: {
      models: vi.fn().mockResolvedValue([{ id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] }]),
      limits: vi.fn().mockResolvedValue({ unlimited: true }),
    },
    postToolResult: vi.fn().mockResolvedValue(true),
    inferChat: vi.fn((_cid: string, _m: string, _content: string, _ctx: unknown[], onEvent: Handlers['onEvent'], onError: Handlers['onError']): (() => void) => {
      inferCalls += 1
      latest = { onEvent, onError, cancel: () => onError(new Error('aborted')) }
      return () => latest?.cancel()
    }),
  }
})
vi.mock('../../components/Markdown', () => ({ Markdown: ({ content }: { content: string }) => <span data-testid="md">{content}</span> }))

const AID = '9'

beforeEach(async () => {
  latest = null
  inferCalls = 0
  askRequestSeq = 0
  vi.mocked(postToolResult).mockReset().mockResolvedValue(true)
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => { req.onsuccess = () => r(); req.onerror = () => r() })
  await openDB()
  localStorage.clear()
})

function renderPage() {
  return render(
    <ThemeProvider><ToastProvider><ConfirmProvider><ChatPageLocal /></ConfirmProvider></ToastProvider></ThemeProvider>,
  )
}

/** Run emitAsk after ChatPageLocal has started its turn. */
function emitAsk(pendingId = 'turn:ask:call') {
  askRequestSeq += 1
  latest!.onEvent({
    type: 'ask_user',
    askUser: { pending_id: pendingId, request_id: `live-question-${askRequestSeq}`, question: 'Which color?', options: ['red', 'blue'], allow_free_text: true, conversation_id: 0 },
  })
}

describe('ask_user pauses an active task and resumes it', () => {
  it.each(['answer', 'skip'])('sets the in-progress task + plan to waiting_user and resumes on %s', async (choice) => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'help me pick')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    // The turn created a fresh conversation; seed a plan for THAT conversation so
    // the ask_user pause can associate with it.
    const convId = (await convs.listConversations(AID))[0].id
    const created = await taskEngine.createTaskPlan(AID, convId, {
      title: 'Build site', objective: 'ship it',
      tasks: [{ title: 'Research' }, { title: 'Design', dependencies: [0] }],
    })
    const planId = created.plan!.id
    await taskEngine.updateTask(AID, planId, created.plan!.tasks[0].id, 'in_progress')

    emitAsk('turn:ask:call')

    // The paused question renders.
    await waitFor(() => expect(screen.getByText('Which color?')).toBeInTheDocument())

    // The in-progress task + plan were moved to waiting_user (persisted).
    await waitFor(async () => {
      const plan = await tp.getTaskPlan(AID, planId)
      expect(plan!.tasks[0].status).toBe('waiting_user')
    })
    const planAfterAsk = await tp.getTaskPlan(AID, planId)
    // Derived plan status is waiting_user (planStatusFromTasks).
    expect(taskEngine.planStatusFromTasks(planAfterAsk!)).toBe('waiting_user')

    // The pending question recorded which plan/task to resume.
    const pending = await pq.listPendingQuestions(AID)
    expect(pending.length).toBe(1)
    expect(pending[0].planId).toBe(planId)
    expect(pending[0].taskId).toBe(created.plan!.tasks[0].id)

    const result = choice === 'skip' ? { skipped: true, answer: null } : { answer: 'red' }
    if (choice === 'skip') {
      await user.click(screen.getByRole('button', { name: 'Skip' }))
    } else {
      const free = screen.getByPlaceholderText(/write your answer/i)
      await user.type(free, 'red{Enter}')
    }

    // The task returned to in_progress (exactly once) and inference resumed.
    await waitFor(async () => {
      const plan = await tp.getTaskPlan(AID, planId)
      expect(plan!.tasks[0].status).toBe('in_progress')
    })
    await waitFor(() => expect(postToolResult).toHaveBeenCalledWith('live-question-1', result))
    expect(inferCalls).toBe(1) // answer resumes the same in-flight request
    // Answer appeared exactly once, pending question consumed.
    const rows = await msgs.listMessages(AID, convId)
    expect(rows.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))).toEqual([{ question: 'Which color?', ...result }])
    expect((await pq.listPendingQuestions(AID)).length).toBe(0)
    expect((await tp.getTaskPlan(AID, planId))!.tasks[0].status).toBe('in_progress')
  })

  it('does not break a NORMAL ask_user when NO task plan exists', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'plain question askme')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    emitAsk()
    await waitFor(() => expect(screen.getByText('Which color?')).toBeInTheDocument())
    // Still a valid pending question; no plan was hijacked.
    await waitFor(async () => expect(await pq.listPendingQuestions(AID)).toHaveLength(1))
    const pending = await pq.listPendingQuestions(AID)
    expect(pending.length).toBe(1)
    expect(pending[0].planId).toBeUndefined()
    // No task plan was created by the ask_user flow.
    expect((await tp.listPlans(AID, pending[0].conversationId)).length).toBe(0)
  })
})

describe('plan cancellation through the TaskPanel', () => {
  it('confirms, cancels, preserves completed tasks, and marks the rest cancelled', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'plan the launch')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    // Seed a plan for the actual conversation with one completed + one active task
    // (so the plan is live/active and the TaskPanel is expanded by default).
    const convId = (await convs.listConversations(AID))[0].id
    const created = await taskEngine.createTaskPlan(AID, convId, {
      title: 'Launch', objective: 'ship the release',
      tasks: [{ title: 'Done' }, { title: 'Pending' }],
    })
    const plan = created.plan!
    await taskEngine.updateTask(AID, plan.id, plan.tasks[0].id, 'in_progress')
    await taskEngine.updateTask(AID, plan.id, plan.tasks[0].id, 'completed', { result: 'shipped' })
    await taskEngine.updateTask(AID, plan.id, plan.tasks[1].id, 'in_progress') // live work

    // Signal the turn end so ChatPageLocal re-reads the (now-seeded) plan.
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'ok' }))
    expect(screen.queryByTestId('workspace-panel')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Workspace' }))

    // The task plan is available from the Workspace drawer.
    await waitFor(() => expect(screen.getByText('Launch')).toBeInTheDocument())
    // Click Cancel plan → confirm dialog appears.
    await user.click(screen.getByRole('button', { name: /Cancel plan/ }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: /Confirm/i })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Confirm/ }))

    // The plan is cancelled; completed task preserved, in-progress task cancelled.
    await waitFor(async () => {
      const stored = await tp.getTaskPlan(AID, plan.id)
      expect(stored!.status).toBe('cancelled')
    })
    const after = (await tp.getTaskPlan(AID, plan.id))!
    const by = (s: string) => after.tasks.find((t) => t.title === s)!.status
    expect(by('Done')).toBe('completed')
    expect(by('Pending')).toBe('cancelled')
  })

  it('does NOT cancel a plan that is already completed', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'finished plan')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    const convId = (await convs.listConversations(AID))[0].id
    const created = await taskEngine.createTaskPlan(AID, convId, {
      title: 'Shipped', objective: 'o', tasks: [{ title: 't' }],
    })
    const plan = created.plan!
    await taskEngine.updateTask(AID, plan.id, plan.tasks[0].id, 'in_progress')
    await taskEngine.updateTask(AID, plan.id, plan.tasks[0].id, 'completed', { result: 'done' })

    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'ok' }))
    expect(screen.queryByTestId('workspace-panel')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Workspace' }))

    await waitFor(() => expect(screen.getByText('Shipped')).toBeInTheDocument())
    // Completed plan → no Cancel plan affordance.
    expect(screen.queryByRole('button', { name: /Cancel plan/ })).toBeNull()
    // Engine also refuses a direct cancel from a completed plan.
    const res = await taskEngine.cancelPlan(AID, plan.id)
    expect(res.ok).toBe(false)
  })
})
