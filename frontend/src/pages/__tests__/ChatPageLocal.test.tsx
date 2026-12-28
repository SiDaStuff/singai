// Local-first ChatPage end-to-end (module-level, fake-indexeddb): new
// conversation, user message saved locally before inference, context built from
// IndexedDB, assistant streamed + persisted, media saved locally, title updated.

import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { getDocument } from '../../lib/storage/documents'
import { metaApi, type LocalToolRequest } from '../../lib/api'
import { ChatPageLocal } from '../ChatPageLocal'
import { closeDB, openDB, DB_NAME } from '../../lib/storage/database'
import * as msgs from '../../lib/storage/messages'
import * as conv from '../../lib/storage/conversations'
import * as att from '../../lib/storage/attachments'
import { executeLocalTool } from '../../lib/localTools'

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { id: 7, email: 'local@test.dev', role: 'user' }, logout: vi.fn() }),
}))

// Controllable streaming stub for the stateless endpoint.
type StreamHandlers = {
  onEvent: (u: Record<string, unknown>) => void
  onError: (e: Error) => void
  toolHandler?: (req: LocalToolRequest) => Promise<unknown>
  cancel: () => void
}
let latest: StreamHandlers | null = null
const inferCalls: Array<{ convId: string; model: string; content: string; context: { role: string; content: string }[] }> = []

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    metaApi: {
      models: vi.fn().mockResolvedValue([{ id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] }]),
      limits: vi.fn().mockResolvedValue({ unlimited: true, max_concurrent_generations: 1 }),
    },
    inferChat: vi.fn((convId: string, model: string, content: string, context: { role: string; content: string }[], onEvent: StreamHandlers['onEvent'], onError: StreamHandlers['onError'], opts: Pick<StreamHandlers, 'toolHandler'>): (() => void) => {
      inferCalls.push({ convId, model, content, context })
      latest = { onEvent, onError, toolHandler: opts?.toolHandler, cancel: () => onError(new Error('aborted')) }
      return latest.cancel
    }),
  }
})

vi.mock('../../components/Markdown', () => ({
  Markdown: ({ content }: { content: string }) => <span data-testid="md">{content}</span>,
}))

const callbacks = {
  reset: () => {
    latest = null
    inferCalls.length = 0
  },
}

beforeEach(async () => {
  callbacks.reset()
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((r) => {
    req.onsuccess = () => r()
    req.onerror = () => r()
  })
  await openDB()
  localStorage.clear()
})

async function showProgress(user: ReturnType<typeof userEvent.setup>) {
  const toggle = await screen.findByTestId('turn-summary')
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

function renderPage() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <ChatPageLocal />
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>,
  )
}

describe('ChatPageLocal — local-first lifecycle', () => {
  it('acknowledges a question while conversation storage is still pending', async () => {
    let release!: () => void
    const original = conv.putConversation
    const gate = new Promise<void>((resolve) => { release = resolve })
    const write = vi.spyOn(conv, 'putConversation').mockImplementationOnce(async (...args) => { await gate; await original(...args) })
    try {
      renderPage()
      await userEvent.type(screen.getByLabelText('Message Sing AI'), 'Read my question{Enter}')
      expect(screen.getByTestId('send-acknowledgment')).toHaveTextContent('Read my question')
      expect(inferCalls).toHaveLength(0)
      await act(async () => release())
      await waitFor(() => expect(inferCalls).toHaveLength(1))
      expect(screen.queryByTestId('send-acknowledgment')).not.toBeInTheDocument()
      act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Ready' }))
    } finally { release(); write.mockRestore() }
  })

  it('prefills deep links and examples without sending or reopening a previous chat', async () => {
    await conv.putConversation('7', { accountId: '7', id: 'old', title: 'Previous', archived: false, pinned: false, createdAt: 1, updatedAt: 1 })
    localStorage.setItem('singai:localactive:7', 'old')
    window.history.replaceState(null, '', '/chat?prompt=Hello%20world&keep=1#details')
    renderPage()
    const prompt = await screen.findByDisplayValue('Hello world')
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/chat?keep=1#details')
    expect(prompt).toHaveFocus()
    expect(localStorage.getItem('singai:localactive:7')).toBeNull()
    await userEvent.click(screen.getByText('Help me write something'))
    expect(await screen.findByDisplayValue('Help me write something')).toHaveFocus()
    expect(inferCalls).toHaveLength(0)
  })

  it('preserves the unsent draft when a new conversation cannot be stored', async () => {
    const fail = vi.spyOn(conv, 'putConversation').mockRejectedValueOnce(new Error('Storage is full'))
    try {
      const user = userEvent.setup()
      renderPage()
      const prompt = screen.getByLabelText('Message Sing AI')
      await user.type(prompt, 'Keep this draft{Enter}')
      expect(await screen.findByText('Storage is full')).toBeInTheDocument()
      expect(prompt).toHaveValue('Keep this draft')
      expect(inferCalls).toHaveLength(0)
    } finally { fail.mockRestore() }
  })

  it('isolates drafts and pending files across chats during a live turn', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Own thread{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    await user.type(screen.getByLabelText('Message Sing AI'), 'Next turn')
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    expect(screen.getByLabelText('Message Sing AI')).toHaveValue('')
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['hello'], 'isolated.txt', { type: 'text/plain' }))
    await screen.findByText('isolated.txt')
    expect(screen.getByRole('button', { name: /^Recent chats/ })).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByRole('button', { name: 'Own thread' }))
    expect(screen.getByLabelText('Message Sing AI')).toHaveValue('Next turn')
    expect(screen.queryByText('isolated.txt')).toBeNull()
    expect(inferCalls).toHaveLength(1)
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Reply' }))
  })

  it.each(['The value is', 'Here is the plan:', 'Computed with', 'I will check the files.'])('accepts clean endpoint stop for %s without a prose override', async (answer) => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'fixture')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: answer, finish_reason: 'stop' }))
    await waitFor(async () => {
      const conversations = await conv.listConversations('7')
      const rows = await msgs.listMessages('7', conversations[0].id)
      const assistant = rows.find((m) => m.role === 'assistant')!
      expect(assistant.content).toBe(answer)
      expect(assistant.generation?.pending).toBe(false)
      expect(assistant.generation?.truncated).toBe(false)
      expect(assistant.generation?.incompleteReason).toBeUndefined()
    })
    await screen.findByText(answer)
    expect(inferCalls).toHaveLength(1)
    expect(screen.queryByText(/answer was interrupted/i)).not.toBeInTheDocument()
  })

  it('sends a message: saves the user message locally, streams, and persists the assistant reply', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'Hello local')
    await user.keyboard('{Enter}')

    // The user message appears.
    await waitFor(() => expect(screen.getByText('Hello local', { selector: 'div[dir="auto"]' })).toBeInTheDocument())
    // inferChat was called with the local conversation id + empty prior context.
    await waitFor(() => expect(inferCalls.length).toBe(1))
    expect(inferCalls[0].content).toBe('Hello local')
    // The current conversation tool snapshot precedes the current user turn.
    expect(inferCalls[0].context[0]).toMatchObject({ role: 'user', content: expect.stringContaining('[Current conversation tool context]') })
    expect(inferCalls[0].context[0].content).toContain('Task plan: none exists for this conversation')
    expect(inferCalls[0].context.at(-1)).toEqual({ role: 'user', content: 'Hello local' })

    // Stream deltas.
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onEvent({ type: 'delta', text: 'Hel' })
    latest!.onEvent({ type: 'delta', text: 'lo' })

    // Content appears and the assistant bubble renders incrementally.
    await waitFor(() => expect(screen.getAllByTestId('md').length).toBeGreaterThan(0))

    // Complete the turn.
    latest!.onEvent({ type: 'done', status: 'success', content: 'Hello' })
    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('Hello'))

    // The local conversation + messages were persisted (not server).
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      expect(convs.length).toBe(1)
      expect(convs[0].title).toContain('Hello local')
      const rows = await msgs.listMessages(accountId, convs[0].id)
      expect(rows.some((m) => m.role === 'user' && m.content === 'Hello local')).toBe(true)
      expect(rows.some((m) => m.role === 'assistant' && m.content === 'Hello')).toBe(true)
    })
  })

  it('streams a follow-up with the prior conversation as context (context carried from IndexedDB)', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'First question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'done', status: 'success', content: 'First answer' })
    await waitFor(() => expect(inferCalls.length).toBe(1))

    // Second message → context includes prior user + assistant messages.
    await user.type(input, 'Second question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(2))
    const ctx = inferCalls[1].context
    // The tool snapshot is followed by prior messages and the current turn.
    expect(ctx[0].content).toContain('[Current conversation tool context]')
    expect(ctx[1]).toEqual({ role: 'user', content: 'First question' })
    expect(ctx[2]).toEqual({ role: 'assistant', content: 'First answer' })
    expect(ctx[ctx.length - 1]).toEqual({ role: 'user', content: 'Second question' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Second answer' })
  })

  it('uploaded image is stored locally as a media Blob', async () => {
    // Directly exercise the storage: an upload goes through the media context.
    // (In the real flow a FileReader produces the Blob; here we verify media layer.)
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'With image')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    // An image event → the assistant's output image is persisted locally.
    latest!.onEvent({ type: 'image', image: 'data:image/png;base64,iVBORw0KGgo=' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'done' })
    await waitFor(async () => {
      const imgs = await att.listConversationImages('7', inferCalls[0].convId)
      expect(imgs.length).toBe(1)
    })
  })

  it('creating a new conversation switches to a fresh message list', async () => {
    const user = userEvent.setup()
    renderPage()
    // Start one conversation.
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'One')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'done', status: 'success', content: 'A' })

    // New chat button.
    await user.click(screen.getByRole('button', { name: /New chat/i }))
    await waitFor(() => expect(inferCalls.length).toBe(1)) // no new inference fired
  })
})

describe('ChatPageLocal — generation reaches a terminal state and clears the indicator (bug #1)', () => {
  it('a NORMAL completed response removes the generating indicator (stop/disabled gone)', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI') as HTMLTextAreaElement
    await user.type(textarea, 'plan my trip')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // During streaming: a Stop control is present and the input is disabled.
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull())
    // Stream an answer, then complete.
    latest!.onEvent({ type: 'delta', text: 'Here is your plan.' })
    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).toBeNull())
    latest!.onEvent({ type: 'done', status: 'success', content: 'Here is your plan.' })
    // The generating indicator must be gone: stop control removed, input enabled.
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    await waitFor(() => expect((screen.getByLabelText('Message Sing AI') as HTMLTextAreaElement).disabled).toBe(false))
    expect(screen.queryByTestId('assistant-loading')).toBeNull()
  })

  it('a response that uses a TASK TOOL before completing clears the indicator', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'break it into tasks')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Backend emits the task tool activity (start then success) BEFORE completing.
    latest!.onEvent({ type: 'tool', tool: { id: 'call1', name: 'create_task_plan', status: 'start' } })
    // Start must be visible and active while the operation is still pending.
    expect(await screen.findByText('Creating task plan')).toBeInTheDocument()
    expect(screen.getAllByTestId('activity-active').length).toBeGreaterThan(0)
    latest!.onEvent({ type: 'tool', tool: { id: 'call1', name: 'create_task_plan', status: 'success' } })
    // The model then answers and the turn completes.
    latest!.onEvent({ type: 'delta', text: 'Plan created with 3 steps.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Plan created with 3 steps.' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    await waitFor(() => expect((screen.getByLabelText('Message Sing AI') as HTMLTextAreaElement).disabled).toBe(false))
    expect(screen.queryByTestId('assistant-loading')).toBeNull()
  })

  it('a task tool + completing still releases the indicator', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'update the plan')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onEvent({ type: 'tool', tool: { id: 'c1', name: 'update_task', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'c1', name: 'update_task', status: 'success' } })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Updated.' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect((screen.getByLabelText('Message Sing AI') as HTMLTextAreaElement).disabled).toBe(false)
  })

  it('persists partial content when the stream errors (interrupted answer recoverable)', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    // A long enough delay string so putMessage has flushed by the time we assert.
    await user.type(input, 'hello partial')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Stream some content, then the provider errors mid-way (no done).
    latest!.onEvent({ type: 'delta', text: 'The capital of France is ' })
    latest!.onEvent({ type: 'delta', text: 'Paris and nothing else.' })
    // Trigger an error (non-cancel) → ChatPageLocal flushes partial content.
    latest!.onError(new Error('boom'))
    // The partial content must be persisted so it survives (recoverable).
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      const rows = await msgs.listMessages(accountId, convs[0].id)
      const asst = rows.find((m) => m.role === 'assistant')
      expect(asst?.content).toContain('Paris')
    })
  })

  it.each(['network', 'error', 'failed_done', 'cancelled', 'thinking_only', 'stop'] as const)(
    'drains in-flight persistence before clearing pending for %s', async (terminal) => {
      const user = userEvent.setup()
      renderPage()
      await user.type(screen.getByLabelText('Message Sing AI'), 'persistence ordering')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(latest).not.toBeNull())
      const handlers = latest!
      const originalPut = msgs.putMessage
      let release!: () => void
      const blocked = new Promise<void>((resolve) => { release = resolve })
      const writes: boolean[] = []
      const spy = vi.spyOn(msgs, 'putMessage').mockImplementation(async (accountId, message) => {
        if (message.role === 'assistant') {
          writes.push(message.generation?.pending === true)
          if (message.generation?.pending) await blocked
        }
        return originalPut(accountId, message)
      })
      try {
        act(() => {
          handlers.onEvent({ type: 'delta', text: 'Partial verification evidence.' })
          if (terminal === 'network') handlers.onError(new Error('connection lost'))
          else if (terminal === 'error') handlers.onEvent({ type: 'error', message: 'provider failed' })
          else if (terminal !== 'stop') handlers.onEvent({ type: 'done', status: terminal === 'failed_done' ? 'error' : terminal, reason: 'interrupted' })
        })
        if (terminal === 'stop') await user.click(screen.getByTitle(/Stop generating/i))
        await waitFor(() => expect(writes).toEqual([true]))
        // A terminal row must not race the blocked pending:true write.
        release()
        await waitFor(async () => {
          const conversations = await conv.listConversations('7')
          const rows = await msgs.listMessages('7', conversations[0].id)
          const assistant = rows.find((m) => m.role === 'assistant')!
          expect(assistant.content).toBe('Partial verification evidence.')
          expect(assistant.generation?.pending).toBe(false)
          expect(assistant.generation?.truncated).toBe(!['cancelled', 'stop'].includes(terminal))
        })
        expect(writes.at(-1)).toBe(false)
        expect(screen.queryByTitle(/Stop generating/i)).toBeNull()
      } finally {
        release()
        spy.mockRestore()
      }
    },
  )

  it('ignores an old turn error after a newer turn has started', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'first turn')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    const first = latest!
    act(() => first.onEvent({ type: 'done', status: 'success', content: 'First result.' }))
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    await user.type(input, 'second turn')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    act(() => first.onError(new Error('late old error')))
    expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull()
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Second result.' }))
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
  })

  it('coalesces many deltas into far fewer IndexedDB writes via the streaming writer', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'coalesce me')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Emit a burst of deltas, then complete. Wait long enough for the throttled
    // writer to flush and the done-flush to settle.
    for (const piece of ['Hello ', 'world. ', 'This ', 'is ', 'one ', 'message.']) {
      latest!.onEvent({ type: 'delta', text: piece })
    }
    const final = 'Hello world. This is one message.'
    latest!.onEvent({ type: 'done', status: 'success', content: final })
    // The persisted assistant content must equal the exact final content.
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      const rows = await msgs.listMessages(accountId, convs[0].id)
      const asst = rows.find((m) => m.role === 'assistant')
      expect(asst?.content).toBe(final)
    })
  })

  it('clears the indicator on a normal completion', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'what is the capital of France?')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onEvent({ type: 'delta', text: 'Work' })
    latest!.onEvent({ type: 'delta', text: 'ing' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull())
    latest!.onEvent({ type: 'done', status: 'success', content: 'Working' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
  })

  it('shows a targeted error instead of a blank success when the model returns empty content', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'do the thing')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // The backend surfaces an explicit `empty` terminal (no content, no tool work).
    latest!.onEvent({ type: 'done', status: 'empty', content: '' })
    // The user must see a useful, targeted error — NOT a blank success bubble.
    expect(await screen.findByText(/without generating a response/i)).toBeInTheDocument()
  })

  it('a Stop followed by the SSE abort error settles without double-finalization hangs', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'cancel me')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Stream some partial content, then Stop.
    latest!.onEvent({ type: 'delta', text: 'partial answer here' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull())
    await user.click(screen.getByTitle(/Stop generating/i))
    // The SSE abort fires the error callback immediately after Stop.
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onError(new Error('aborted'))
    // Partial content must survive and the turn is no longer generating.
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      const rows = await msgs.listMessages(accountId, convs[0].id)
      const asst = rows.find((m) => m.role === 'assistant')
      expect(asst?.content).toContain('partial answer here')
    })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
  })

  it('an explicit `empty` completion does NOT persist a blank assistant message', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'empty turn')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onEvent({ type: 'delta', text: '' })
    latest!.onEvent({ type: 'done', status: 'empty', content: '' })
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      const rows = await msgs.listMessages(accountId, convs[0].id)
      const asst = rows.find((m) => m.role === 'assistant')
      // No blank assistant bubble is persisted for an empty completion.
      expect(asst?.content ?? '').toBe('')
    })
  })

  it('an `activate_capabilities` tool event is treated as plumbing (no crash, still streams to done)', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'activate for me')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Backend emits the activation tool call (plumbing, not user-facing). It must
    // not break the turn: the Stop indicator stays, no tool chip is added, and a
    // content delta still streams.
    latest!.onEvent({ type: 'delta', text: 'Working' })
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'act1', name: 'activate_capabilities', status: 'start' },
    })
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'act1', name: 'activate_capabilities', status: 'success' },
    })
    expect(screen.queryByText(/activate_capabilities/i)).not.toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull())
    // A real tool that runs afterward still surfaces normally and completes.
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'ws', name: 'web_search', status: 'start' },
    })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Working' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect(screen.getByTestId('md')).toHaveTextContent('Working')
  })

  it('shows live named per-subagent status from the SSE tool events', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'run subagents')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Two delegates with distinct call ids → distinct named status rows.
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'sa', name: 'delegate_to_agent', status: 'start', subagent: { call_id: 'sa', role: 'Researcher', status: 'running' } },
    })
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'sb', name: 'delegate_to_agent', status: 'start', subagent: { call_id: 'sb', role: 'Reviewer', status: 'queued' } },
    })
    // Subagent progress is represented by the same flat narrative as tools;
    // there is no second status card or output preview.
    expect(screen.queryByText(/won'?t auto-retry/)).not.toBeInTheDocument()
    // One completes, the other fails (non-retryable) → statuses update, no hang.
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'sa', name: 'delegate_to_agent', status: 'success', subagent: { call_id: 'sa', role: 'Researcher', status: 'completed', output: 'The capital of France is Paris.' } },
    })
    latest!.onEvent({
      type: 'tool',
      tool: { id: 'sb', name: 'delegate_to_agent', status: 'error', subagent: { call_id: 'sb', role: 'Reviewer', status: 'timed_out', retryable: false } },
    })
    // Both subagents remain as concise narrative lines; terminal status is
    // represented by the line marker rather than a second status box.
    expect(screen.queryByText(/won'?t auto-retry/)).not.toBeInTheDocument()
    latest!.onEvent({ type: 'done', status: 'success', content: 'done' })
  })

  it('an `incomplete` finish_reason (interrupted EOF) shows an incomplete banner, not a complete answer', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'interrupt me')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // Partial content streams, then the stream ends with an interrupted (EOF) done.
    latest!.onEvent({ type: 'delta', text: 'Part of the answer that got cut off mid' })
    latest!.onEvent({ type: 'delta', text: '-sentence.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Part of the answer that got cut off mid-sentence.', finish_reason: 'incomplete' })
    // The response is NOT presented as complete: an incomplete banner + Continue.
    expect(await screen.findByText(/interrupted.*incomplete/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /continue generating/i })).toBeInTheDocument()
    // Partial content is preserved.
    const accountId = '7'
    await waitFor(async () => {
      const convs = await conv.listConversations(accountId)
      const rows = await msgs.listMessages(accountId, convs[0].id)
      const asst = rows.find((m) => m.role === 'assistant')
      expect(asst?.content).toContain('cut off mid-sentence')
    })
  })

  it('a clean `stop` finish is NOT marked incomplete', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'finish normally')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    latest!.onEvent({ type: 'delta', text: 'A complete answer.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'A complete answer.', finish_reason: 'stop' })
    expect(screen.queryByText(/interrupted.*incomplete/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/output limit reached/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /continue generating/i })).not.toBeInTheDocument()
  })

  it('continuation extends the ORIGINAL assistant message (same id, no duplicate)', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'long answer please')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // First turn hits the provider output cap (length).
    latest!.onEvent({ type: 'delta', text: 'The first part ' })
    latest!.onEvent({ type: 'delta', text: 'of the answer.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'The first part of the answer.', finish_reason: 'length' })
    // The truncated message is persisted under ONE assistant id.
    const accountId = '7'
    let originalId = ''
    await waitFor(async () => {
      const convs0 = await conv.listConversations(accountId)
      const rows0 = await msgs.listMessages(accountId, convs0[0].id)
      expect(rows0.filter((m) => m.role === 'assistant')).toHaveLength(1)
      originalId = String(rows0.find((m) => m.role === 'assistant')!.id)
    })

    // Click Continue → a NEW inference fires with the SAME assistant id.
    const firstRequest = latest!
    await user.click(screen.getByRole('button', { name: /continue generating/i }))
    await waitFor(() => expect(inferCalls.length).toBe(2))
    act(() => {
      // The previous request shares this bubble id, but owns a different stream.
      firstRequest.onError(new Error('late abort from prior continuation'))
      firstRequest.onEvent({ type: 'delta', text: ' STALE OLD TEXT' })
      latest!.onEvent({ type: 'delta', text: ' Superseded draft.' })
      latest!.onEvent({ type: 'answer_reset' })
    })
    expect(screen.getByTestId('md')).toHaveTextContent('The first part of the answer.')
    latest!.onEvent({ type: 'delta', text: ' And the rest.' })
    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('The first part of the answer. And the rest.'))
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: ' And the rest.', finish_reason: 'length' }))

    // Still exactly ONE assistant message, with the SAME id and the combined text.
    await waitFor(async () => {
      const convs2 = await conv.listConversations(accountId)
      const rows2 = await msgs.listMessages(accountId, convs2[0].id)
      const asst = rows2.filter((m) => m.role === 'assistant')
      expect(asst).toHaveLength(1)
      expect(String(asst[0].id)).toBe(originalId)
      expect(asst[0].content).toBe('The first part of the answer. And the rest.')
    })
    expect(screen.getByTestId('md')).toHaveTextContent('The first part of the answer. And the rest.')

    // An empty continuation must leave the accumulated answer recoverable.
    await user.click(screen.getByRole('button', { name: /continue generating/i }))
    await waitFor(() => expect(inferCalls.length).toBe(3))
    act(() => latest!.onEvent({ type: 'done', status: 'empty', content: '' }))
    await waitFor(async () => {
      const row = await msgs.getMessage(accountId, originalId)
      expect(row?.content).toBe('The first part of the answer. And the rest.')
      expect(row?.generation).toMatchObject({ pending: false, truncated: true })
    })

    // A later continuation may finish without deltas. The terminal payload is
    // still only this request's addition, never a replacement for earlier turns.
    await user.click(screen.getByRole('button', { name: /continue generating/i }))
    await waitFor(() => expect(inferCalls.length).toBe(4))
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: ' Finally done.', finish_reason: 'stop' }))
    await waitFor(async () => {
      const rows = await msgs.listMessages(accountId, inferCalls[0].convId)
      const asst = rows.filter((m) => m.role === 'assistant')
      expect(asst).toHaveLength(1)
      expect(asst[0].content).toBe('The first part of the answer. And the rest. Finally done.')
    })
  })

  it('shows a unified activity timeline for a tool-using response and completes it', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'search the web')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // A web_search tool run surfaces a human-readable activity stage.
    act(() => {
      latest!.onEvent({ type: 'tool', tool: { id: 'w1', name: 'web_search', status: 'start' } })
      latest!.onEvent({ type: 'delta', text: 'Here is the answer.' })
      latest!.onEvent({ type: 'tool', tool: { id: 'w1', name: 'web_search', status: 'success' } })
    })
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Here is the answer.' }))
    // The final disclosure restores the named operation, with one copy of the answer.
    await showProgress(user)
    expect(await screen.findByText('Searching the web')).toBeInTheDocument()
    expect(screen.queryByText(/steps? . done/)).not.toBeInTheDocument()
    expect(screen.getByText('Here is the answer.')).toBeInTheDocument()
  })


  it('restores the usage ring for a running chat after a parallel reply', async () => {
    const user = userEvent.setup()
    vi.mocked(metaApi.models).mockResolvedValueOnce([{ id: 1, display_name: 'Auto', full_id: 'auto', context_window: 16000, input_modalities: ['text'] }] as Awaited<ReturnType<typeof metaApi.models>>)
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'First prompt{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    const first = latest!
    const usage = () => screen.getByRole('button', { name: /Context usage/ }).getAttribute('aria-label')
    const before = usage()
    expect(before).toContain('%')
    await user.click(screen.getByRole('button', { name: /New chat/i }))
    await user.type(screen.getByLabelText('Message Sing AI'), 'Second prompt{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Done.', input_tokens: 8000, input_usage_source: 'provider' }))
    await screen.findByRole('button', { name: /Context usage.*50%/ })
    await user.click(screen.getByRole('button', { name: 'First prompt' }))
    await screen.findByTitle('Stop generating')
    expect(usage()).toBe(before)
    act(() => first.onEvent({ type: 'done', status: 'success', content: 'One.' }))
  })

  it('uses the composer ring to compact a finished turn and refresh the reported usage', async () => {
    const user = userEvent.setup()
    vi.mocked(metaApi.models).mockResolvedValueOnce([{ id: 1, display_name: 'Auto', full_id: 'auto', context_window: 16000, input_modalities: ['text'] }] as Awaited<ReturnType<typeof metaApi.models>>)
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Remember the blue door{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    await user.click(screen.getByRole('button', { name: /Context usage/ }))
    expect(screen.getByText('Compact now')).toBeDisabled()
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Got it.', input_tokens: 8000, input_usage_source: 'provider' }))
    await screen.findByRole('button', { name: /Context usage.*50%/ })
    await user.click(screen.getByText('Compact now'))
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    expect(inferCalls[1].context[0].content).toBe('Remember the blue door')
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Blue door.' }))
    expect(await screen.findByText('Summarized')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Context usage.*50%/ })).toBeNull()
    expect((await msgs.listMessages('7', inferCalls[0].convId)).map((m) => m.content)).toEqual(['Remember the blue door', 'Got it.'])
  })

  it('previews the actual shell failure in a live row and keeps the full diagnostics expandable', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Run the script{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    const call = { id: 'cmd-1', name: 'run_command', args: { command: 'python -' } }
    act(() => latest!.onEvent({ type: 'tool', tool: { ...call, status: 'start' } }))
    expect(screen.getByText('python -', { selector: 'code' })).toBeVisible()
    const result = JSON.stringify({ change_tracking: 'outside review', ok: false, exit_code: 1, stderr: 'File "<stdin>", line 1\nSyntaxError: unterminated string literal' })
    act(() => latest!.onEvent({ type: 'tool', tool: { ...call, status: 'error', result, display_result: result } }))
    expect(screen.getByText('SyntaxError: unterminated string literal')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Running: python/ }))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('line 1')
    expect(screen.queryByText(/change_tracking/)).toBeNull()
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Stopped.' }))
  })

  it('shows a project file name, exact returned line window, and source when the result arrives', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'read the project file')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    act(() => latest!.onEvent({ type: 'tool', tool: {
      id: 'read-1', name: 'read_project_file_page', status: 'start',
      args: { path: 'src/page.ts', start_line: 240, end_line: 300 },
    } }))
    expect(screen.getByText('src/page.ts', { selector: 'code' })).toBeInTheDocument()
    act(() => latest!.onEvent({ type: 'tool', tool: {
      id: 'read-1', name: 'read_project_file_page', status: 'success',
      args: { path: 'src/page.ts', start_line: 240, end_line: 300 },
      result: JSON.stringify({ ok: true, result: { file: 'src/page.ts', start_line: 240, end_line: 241, total_lines: 980, truncated: true, lines: ['const first = 1', 'const second = 2'] } }),
    } }))
    expect(screen.getByText('Lines 240–241 of 980 (truncated)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Reading src\/page\.ts/ }))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('240: const first = 1')
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('241: const second = 2')
    expect(screen.queryByText(/\+0 −0/)).not.toBeInTheDocument()

    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Done.' }))
  })

  it('switches the live thinking topic to the latest Responses summary paragraph', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'review the output')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    act(() => latest!.onEvent({ type: 'thinking_start' }))
    expect(screen.getByTestId('turn-footer')).toHaveTextContent('Thinking')
    expect(screen.getByTestId('turn-footer')).not.toHaveTextContent(/request|review the output/i)
    act(() => latest!.onEvent({ type: 'thinking', text: '**' }))
    expect(screen.getByTestId('turn-footer')).not.toHaveTextContent(/request|review the output/i)
    act(() => latest!.onEvent({ type: 'thinking', text: 'Preparing frontend review**' }))
    expect(screen.queryByTestId('thinking-text')).not.toBeInTheDocument()
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Preparing frontend review')
    act(() => latest!.onEvent({ type: 'thinking', text: '\n\n**Capturing command output**' }))
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Capturing command output')
    expect(screen.getByTestId('thinking-topic')).not.toHaveTextContent('Preparing frontend review')
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Done.' }))
  })

  it('ULTRA verification/review stages surface as one review stage and never duplicate the answer', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'verify this thoroughly')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    // Execute stage streams the answer once.
    act(() => latest!.onEvent({ type: 'delta', text: 'The verified answer.' }))
    // ULTRA verification + review announce themselves as static stage labels.
    act(() => {
      latest!.onEvent({ type: 'activity', activity: 'Verifying the answer' })
      latest!.onEvent({ type: 'activity', activity: 'Reviewing the answer' })
      latest!.onEvent({ type: 'activity', activity: 'Reviewing the answer' })
    })
    // The terminal carries the single final answer (no appended stage copies).
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'The verified answer.' }))

    // Exactly ONE copy of the answer is rendered.
    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('The verified answer.'))
    expect(screen.getAllByText('The verified answer.')).toHaveLength(1)
    // The review stages surface in the streamlined timeline (one entry - never
    // one per pass) and stay readable after completion.
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'The verified answer.' }))
    await showProgress(user)
    expect((await screen.findAllByText('Reviewing the answer')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/steps? . done/)).not.toBeInTheDocument()
  })

  it('clears active activity (no stale spinner) when the stream errors', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'do a failing tool')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    act(() => {
      latest!.onEvent({ type: 'tool', tool: { id: 'f1', name: 'web_search', status: 'start' } })
      latest!.onEvent({ type: 'tool_progress', progress: { index: 1, name: 'run_command' } })
    })
    expect(screen.getByTestId('tool-progress')).toHaveTextContent('Running command')
    // The stream errors mid-tool → all running activities settle (no frozen spinner).
    act(() => latest!.onError(new Error('boom')))
    await waitFor(() => {
      // The error path clears the streaming indicator; no stale active state remains.
      expect(screen.queryByTitle(/Stop generating/i)).toBeNull()
      expect(screen.queryByTestId('tool-progress')).toBeNull()
    })
  })

  it('a normal successful turn never flags a false incomplete-execution state', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'answer directly')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // A normal (non-execution) answer completing cleanly must NOT show the
    // "work was started but not finished" banner (no execution contract was set).
    latest!.onEvent({ type: 'delta', text: 'A normal answer.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'A normal answer.', finish_reason: 'stop' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect(screen.queryByTestId('incomplete-execution')).not.toBeInTheDocument()
  })

  it('flags a declared execution that stops mid-plan with only a LONG announcement and no real task progress', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'execute my task plan')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    const convId = inferCalls[0].convId
    const accountId = '7'
    // Seed a real plan with READY work into the active conversation's IndexedDB.
    const created = await executeLocalTool(accountId, convId, {
      request_id: 'seed',
      tool_id: 'create_task_plan',
      args: { title: 'Ship', objective: 'do it', tasks: [{ title: 'Task one' }, { title: 'Task two' }] },
    }) as { ok?: boolean; plan?: { id: string } }
    expect(created.ok).toBe(true)
    // The model DECLARES an execution contract via begin_task_execution...
    latest!.onEvent({ type: 'tool', tool: { id: 'e1', name: 'begin_task_execution', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'e1', name: 'begin_task_execution', status: 'success' } })
    // ...but then stops mid-execution with only a long announcement and NO
    // actual task executed (no update_task/complete_task SUCCESS event). This is
    // the exact regression the audit flagged: a >=60-char promise previously
    // bypassed the guard because it measured PROSE LENGTH, not real progress.
    latest!.onEvent({
      type: 'delta',
      text: 'I have activated the plan and will now compute each statistic carefully, then write up the full results for every task in the outline, keeping everything organized and complete.',
    })
    latest!.onEvent({
      type: 'done',
      status: 'success',
      content: 'I have activated the plan and will now compute each statistic carefully, then write up the full results for every task in the outline, keeping everything organized and complete.',
      finish_reason: 'stop',
    })
    // The harness must NOT accept this as a clean success even though the prose is
    // long: since NO task actually advanced this turn, an incomplete-execution
    // state surfaces with a Continue action.
    await waitFor(() => expect(screen.getByTestId('incomplete-execution')).toBeInTheDocument(), { timeout: 4000 })
    expect(screen.getByRole('button', { name: /continue executing/i })).toBeInTheDocument()

    const original = (await msgs.listMessages(accountId, convId)).find((m) => m.role === 'assistant')!
    await user.click(screen.getByRole('button', { name: /continue executing/i }))
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    act(() => {
      latest!.onEvent({ type: 'answer_reset' })
      latest!.onEvent({ type: 'delta', text: ' The first task is now complete.' })
      latest!.onEvent({ type: 'done', status: 'success', content: ' The first task is now complete.', finish_reason: 'stop' })
    })
    await waitFor(async () => {
      const rows = await msgs.listMessages(accountId, convId)
      const asst = rows.filter((m) => m.role === 'assistant')
      expect(asst).toHaveLength(1)
      expect(asst[0].id).toBe(original.id)
      expect(asst[0].content).toBe(original.content + ' The first task is now complete.')
    })
  })

  it('keeps Continue available when task execution makes progress but leaves work outstanding', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'create and run a task plan')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    const convId = inferCalls[0].convId
    const accountId = '7'
    // Seed a real plan with actionable work (like the user's failing scenario).
    const created = await executeLocalTool(accountId, convId, {
      request_id: 'seed',
      tool_id: 'create_task_plan',
      args: { title: 'Ship', objective: 'do it', tasks: [{ title: 'Task one' }, { title: 'Task two' }] },
    }) as { plan: { id: string; tasks: Array<{ id: string }> } }
    const update = (tool_id: string, args: Record<string, unknown>) => executeLocalTool(accountId, convId, { request_id: 'progress', tool_id, args })
    await update('update_task', { plan_id: created.plan.id, task_id: created.plan.tasks[0].id, to: 'in_progress' })
    await update('complete_task', { plan_id: created.plan.id, task_id: created.plan.tasks[0].id, summary: 'Verified first result.' })
    await update('update_task', { plan_id: created.plan.id, task_id: created.plan.tasks[1].id, to: 'in_progress' })
    // The model genuinely works: it registers the execution contract, runs
    // update_task, and DELIVERS a substantive final answer describing the work done
    // (scenario C — real progress with honest remaining tasks in the TaskPanel).
    latest!.onEvent({ type: 'tool', tool: { id: 'c1', name: 'begin_task_execution', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'c1', name: 'begin_task_execution', status: 'success' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'c4', name: 'update_task', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'c4', name: 'update_task', status: 'success' } })
    latest!.onEvent({
      type: 'delta',
      text: 'I completed task one and started task two; the remaining queue is reflected in the panel and will continue from here in full detail.',
    })
    latest!.onEvent({
      type: 'done',
      status: 'success',
      content: 'I completed task one and started task two; the remaining queue is reflected in the panel and will continue from here in full detail.',
      finish_reason: 'stop',
    })
    // Partial progress must not hide the remaining task or its recovery action.
    await waitFor(() => expect(screen.getByTestId('incomplete-execution')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /continue executing/i })).toBeInTheDocument()
  })

  it('does NOT show "finished without generating a response" when task tools ran (empty final text but real work)', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'test creating tasks')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    // The model creates the task plan (a real tool event), then the turn ends with
    // NO visible answer text. Because work actually happened, this must NOT be
    // mislabeled as an empty response.
    latest!.onEvent({ type: 'tool', tool: { id: 't1', name: 'create_task_plan', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 't1', name: 'create_task_plan', status: 'success' } })
    latest!.onEvent({ type: 'done', status: 'success', content: '', finish_reason: 'stop' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    // The empty-response banner must NOT appear.
    expect(screen.queryByText(/finished without generating a response/i)).not.toBeInTheDocument()
  })

  it('does not synthesize a terminal summary when a tool-work turn ends with NO final text', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'create and run tasks')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    const convId = inferCalls[0].convId
    const accountId = '7'
    // Seed a REAL plan into IndexedDB for this conversation.
    await executeLocalTool(accountId, convId, {
      request_id: 'seed',
      tool_id: 'create_task_plan',
      args: { title: 'Demo', objective: 'do it', tasks: [{ title: 'T1' }, { title: 'T2' }] },
    })
    // The model runs the plan tools (creates plan, declares execution, updates a
    // task) but the turn ends with NO visible answer text — the "did steps but never
    // produced output" case.
    latest!.onEvent({ type: 'tool', tool: { id: 'p1', name: 'create_task_plan', status: 'start' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'p1', name: 'create_task_plan', status: 'success' } })
    latest!.onEvent({ type: 'tool', tool: { id: 'p2', name: 'begin_task_execution', status: 'success' } })
    latest!.onEvent({ type: 'done', status: 'success', content: '', finish_reason: 'stop' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    // Endpoint completion is authoritative: no task-state-derived summary is
    // fabricated. The outstanding work is surfaced from the real plan instead.
    expect(screen.queryByText(/tasks done.*remaining/i)).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('incomplete-execution')).toBeInTheDocument())
    // Tool work happened, so this is never mislabeled as an empty response.
    expect(screen.queryByText(/finished without generating a response/i)).not.toBeInTheDocument()
  })

  it('accepts a clean stop even when the answer ends with a trailing colon', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'test subagents')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // A real answer streams, then the provider stops with a trailing colon but a
    // clean `stop`. Finality comes from the endpoint, not from prose shape, so
    // this must NOT be flagged as interrupted or offered Continue.
    latest!.onEvent({
      type: 'delta',
      text: 'Let me retry that one to see if it works on a second attempt:',
    })
    latest!.onEvent({
      type: 'done',
      status: 'success',
      content: 'Let me retry that one to see if it works on a second attempt:',
      finish_reason: 'stop',
    })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect(screen.queryByText(/answer was interrupted and is incomplete/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /continue generating/i })).not.toBeInTheDocument()
  })

  it('does NOT flag a complete question-mark-ended answer as interrupted', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'subagent test')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    // A complete answer ending in a question mark (e.g. "…would you like me to try a more
    // complex task, like chaining agents together?") is a legitimate terminal — never the
    // "answer was interrupted" banner.
    latest!.onEvent({
      type: 'delta',
      text: 'The subagent system is functioning. Would you like me to try a more complex task, like chaining agents together?',
    })
    latest!.onEvent({
      type: 'done',
      status: 'success',
      content: 'The subagent system is functioning. Would you like me to try a more complex task, like chaining agents together?',
      finish_reason: 'stop',
    })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect(screen.queryByText(/answer was interrupted and is incomplete/i)).not.toBeInTheDocument()
  })

  it.each(['success', 'error'])('editing an earlier message keeps an undo action after %s', async (outcome) => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    // First turn.
    await user.type(textarea, 'First question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'delta', text: 'First answer' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'First answer' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    // Second turn.
    await user.type(textarea, 'Second question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(2))
    latest!.onEvent({ type: 'delta', text: 'Second answer' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Second answer' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())

    // Edit the FIRST user message via its edit control (the first Edit button).
    await waitFor(() => expect(screen.getAllByTitle('Edit message').length).toBeGreaterThan(0))
    await user.click(screen.getAllByTitle('Edit message')[0])
    await user.clear(screen.getByTestId('edit-textarea'))
    await user.type(screen.getByTestId('edit-textarea'), 'First question (edited)')
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(document.activeElement).toHaveTextContent('Cancel')
    await user.keyboard('{Escape}')
    expect(screen.getByText('Second question')).toBeInTheDocument()
    expect(inferCalls).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: /save/i }))
    await user.click(await screen.findByRole('button', { name: 'Replace messages' }))

    // Thread reverts to the edited message (second question + its answer gone),
    // and a new inference fires to regenerate from the edit.
    await waitFor(() => expect(inferCalls.length).toBe(3))
    await waitFor(() => expect(screen.queryByText('Second question')).not.toBeInTheDocument())
    act(() => {
      if (outcome === 'error') latest!.onError(new Error('Regeneration interrupted'))
      else latest!.onEvent({ type: 'done', status: 'success', content: 'Revised answer' })
    })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    await user.click(await screen.findByTestId('revert-undo'))
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText('Second question')
    expect(inferCalls).toHaveLength(3)
  })

  it('regenerating sends the last user turn exactly once (no duplicated prompt)', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'Only question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'delta', text: 'First answer' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'First answer' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())

    // Regenerate: the same user text is re-sent WITHOUT appending a new user
    // message, so it must appear exactly once in the context (as the current
    // turn) rather than twice (stored row + current turn).
    await user.click(screen.getByTitle(/Regenerate/i))
    await waitFor(() => expect(inferCalls.length).toBe(2))
    const occurrences = inferCalls[1].context.filter((c) => c.content === 'Only question').length
    expect(occurrences).toBe(1)
    expect(inferCalls[1].content).toBe('Only question')
  })

  it('reverts an assistant reply and restores it with Undo', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'Question to revert')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'delta', text: 'Reply to revert' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Reply to revert' })
    await screen.findByText('Reply to revert')

    await user.click(screen.getByTestId('message-revert'))
    await user.click(await screen.findByRole('button', { name: 'Revert response' }))
    await waitFor(() => expect(screen.queryByText('Reply to revert')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText('Reply to revert')
  })

  it('forks the transcript through the selected assistant reply', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'Question to branch')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    await act(async () => {
      latest!.onEvent({ type: 'delta', text: 'Branch answer' })
      latest!.onEvent({ type: 'done', status: 'success', content: 'Branch answer' })
    })
    await screen.findByText('Branch answer')

    await user.click(screen.getByTestId('message-fork'))
    await screen.findByText('Fork created')
    const conversations = await conv.listConversations('7')
    expect(conversations).toHaveLength(2)
    const fork = conversations.find((conversation) => conversation.title.startsWith('Fork:'))
    expect(fork).toBeDefined()
    const forkMessages = await msgs.listMessages('7', fork!.id)
    expect(forkMessages.map((message) => message.content)).toEqual(['Question to branch', 'Branch answer'])
  })

  it.each([['success', 'Both versions.'], ['success', ''], ['empty', '']] as const)('keeps images and edit ancestry when forking an immediate %s completion with caption %j', async (status, content) => {
    const user = userEvent.setup()
    renderPage()
    // jsdom has no object URL implementation. Exercise the lazy gallery
    // with a browser-like URL registry, including cleanup after switching.
    const revoke = vi.fn()
    const OriginalURL = globalThis.URL
    vi.stubGlobal('URL', class extends OriginalURL {
      static createObjectURL = vi.fn(() => `blob:local/${crypto.randomUUID()}`)
      static revokeObjectURL = revoke
    })
    try {
      await user.type(screen.getByLabelText('Message Sing AI'), 'Paint a sky{Enter}')
      await waitFor(() => expect(inferCalls).toHaveLength(1))
      act(() => {
        latest!.onEvent({ type: 'image', image: 'data:image/png;base64,AQID' })
        latest!.onEvent({ type: 'image', image: 'data:image/png;base64,BAUG' })
        latest!.onEvent({ type: 'done', status, content })
      })
      await user.click(screen.getByTestId('message-fork'))
      await screen.findByText('Fork created')
      const fork = (await conv.listConversations('7')).find(c => c.title.startsWith('Fork:'))!
      const rows = await msgs.listMessages('7', fork.id)
      const ids = rows[1].outputMediaIds!
      expect(ids).toHaveLength(2)
      const copies = await att.listConversationAttachments('7', fork.id)
      expect(copies).toHaveLength(2)
      expect(copies.every(m => m.messageId === rows[1].id && m.size === 3)).toBe(true)
      expect(copies.find(m => m.id === ids[1])?.parentMediaId).toBe(ids[0])
      await waitFor(() => expect(document.querySelectorAll('img[src^="blob:"]')).toHaveLength(2))
      await user.click(screen.getByRole('button', { name: 'New chat' }))
      expect(revoke).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })

  it('switching chats while a turn streams leaves the other chat input usable', async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByLabelText('Message Sing AI')
    await user.type(textarea, 'Streaming question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    // The turn is in flight: the composer shows Stop.
    await waitFor(() => expect(screen.getByTitle(/Stop generating/i)).toBeInTheDocument())

    // Start a new chat while the first is still generating.
    await user.click(screen.getByRole('button', { name: /New chat/i }))

    const first = latest!
    expect(screen.queryByTitle(/Stop generating/i)).toBeNull()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Another question{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    const second = latest!
    expect(inferCalls[0].convId).not.toBe(inferCalls[1].convId)
    expect(inferCalls[1].context).not.toContainEqual(expect.objectContaining({ content: 'Streaming question' }))
    expect(screen.getAllByLabelText('Generating')).toHaveLength(2)
    const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    try {
      await first.toolHandler!({ request_id: 'f1', tool_id: 'create_document', args: { name: 'background.md', kind: 'markdown', content: 'Original project' } })
      expect((await getDocument('7', 'background.md', inferCalls[0].convId))?.content).toBe('Original project')
      expect(await getDocument('7', 'background.md', inferCalls[1].convId)).toBeUndefined()
    } finally { post.mockRestore() }
    act(() => {
      first.onEvent({ type: 'tool', tool: { name: 'create_document', status: 'success' } })
      first.onEvent({ type: 'delta', text: 'First answer' })
      second.onEvent({ type: 'delta', text: 'Other answer' })
    })
    await screen.findByText('Other answer')
    expect(screen.queryByText('First answer')).toBeNull()
    expect(screen.queryByTestId('artifact-card')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Streaming question' }))
    await screen.findByText('First answer')
    expect(screen.queryByText('Other answer')).toBeNull()
    act(() => second.onEvent({ type: 'done', status: 'success', content: 'Other answer' }))
    await screen.findByLabelText('Unread reply')
    expect(screen.getByTitle('Stop generating')).toBeInTheDocument()
    await user.click(screen.getByTitle('Stop generating'))
    act(() => first.onEvent({ type: 'done', status: 'success', content: 'Late' }))
    await waitFor(async () => {
      expect((await msgs.listMessages('7', inferCalls[0].convId)).map(m => m.content)).toEqual(['Streaming question', 'First answer'])
      expect((await msgs.listMessages('7', inferCalls[1].convId)).map(m => m.content)).toEqual(['Another question', 'Other answer'])
    })
  })

  it('queues several turns, removes an item and waits for the prior final write', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'First{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    await user.type(input, 'Second{Enter}Discard{Enter}Third')
    await user.click(screen.getByRole('button', { name: 'Queue message' }))
    expect(screen.getByLabelText('Queued messages')).toHaveTextContent('3 queued')
    await user.click(screen.getByLabelText('Remove queued message 2'))
    expect(inferCalls).toHaveLength(1)
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'A1' }))
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    expect(inferCalls[1].context).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'A1' }))
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'A2' }))
    await waitFor(() => expect(inferCalls.map(c => c.content)).toEqual(['First', 'Second', 'Third']))
    expect(screen.queryByLabelText('Queued messages')).toBeNull()
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'A3' }))
    await waitFor(async () => expect((await msgs.listMessages('7', inferCalls[0].convId)).map(m => m.content)).toEqual(['First', 'A1', 'Second', 'A2', 'Third', 'A3']))
  })

  it('steers a live turn first, saves unpainted text and pauses the rest after an error', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'Begin{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    const first = latest!
    await user.type(input, 'Later{Enter}Change direction')
    act(() => first.onEvent({ type: 'delta', text: 'Partial response' }))
    await user.click(screen.getByRole('button', { name: 'Steer' }))
    await waitFor(() => expect(inferCalls.map(c => c.content)).toEqual(['Begin', 'Change direction']))
    expect(inferCalls[1].context).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Partial response' }))
    expect(screen.getByText('Partial response')).toBeInTheDocument()
    act(() => { first.onError(new Error('old')); latest!.onError(new Error('interrupted')) })
    await user.click(await screen.findByRole('button', { name: 'Resume queue' }))
    await waitFor(() => expect(inferCalls[2]?.content).toEqual('Later'))
    act(() => latest!.onEvent({ type: 'done', status: 'success', content: 'Final response' }))
    await screen.findByText('Final response')
  })

  it('keeps parallel searches distinct through out-of-order starts and saves only timed execution rows', async () => {
    renderPage()
    await userEvent.type(screen.getByLabelText('Message Sing AI'), 'Compare routes{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    const { onEvent } = latest!
    const first = { id: 'first', name: 'web_search', args: { query: 'Gorge trail' } }
    const second = { id: 'second', name: 'web_search', args: { query: 'River trail' } }
    // Simulate time spent streaming arguments without sleeping or changing scheduler timers.
    const startedAt = Date.now() - 5000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt)
    try {
      act(() => onEvent({ type: 'tool_progress', progress: { index: 0, name: 'web_search' } }))
    } finally {
      clock.mockRestore()
    }
    expect(screen.getByTestId('tool-progress')).toHaveTextContent('Searching the web')
    act(() => {
      onEvent({ type: 'tool_progress', progress: { index: 0, name: first.name, ...first.args } })
      onEvent({ type: 'tool_progress', progress: { index: 1, name: second.name, ...second.args } })
    })
    await waitFor(() => expect(screen.getAllByTestId('tool-progress')).toHaveLength(2))
    act(() => onEvent({ type: 'tool', tool: { ...second, status: 'start' } }))
    expect(screen.getByTestId('tool-progress')).toHaveTextContent('Gorge trail')
    expect(screen.getAllByText(/River trail/)).toHaveLength(1)
    act(() => onEvent({ type: 'tool', tool: { ...first, status: 'start' } }))
    expect(screen.queryByTestId('tool-progress')).toBeNull()
    expect(screen.getAllByText(/Gorge trail/)).toHaveLength(1)
    act(() => {
      onEvent({ type: 'tool', tool: { id: first.id, name: first.name, status: 'success' } })
      onEvent({ type: 'tool', tool: { id: second.id, name: second.name, status: 'error', result: 'Unavailable' } })
      onEvent({ type: 'done', status: 'success', content: 'One route found.' })
    })
    await screen.findByText('One route found.')
    await waitFor(async () => {
      const rows = await msgs.listMessages('7', inferCalls[0].convId)
      const activities = rows.find(m => m.role === 'assistant')?.trace?.activities
      const searches = activities?.filter(a => a.label.startsWith('Searching the web'))
      expect(searches).toHaveLength(2)
      expect(searches).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Searching the web for "Gorge trail"', status: 'completed', startedAt }),
        expect.objectContaining({ label: 'Searching the web for "River trail"', status: 'failed' }),
      ]))
    })
  })

  it('persists one timed 354-line file action across empty thinking phases and a batched handoff', async () => {
    renderPage()
    await userEvent.type(screen.getByLabelText('Message Sing AI'), 'Build the page{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    const { onEvent } = latest!
    const name = 'create_artifact'
    const file = 'index.html'
    const tool = { id: 'page', name, args: { name: file } }
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      act(() => onEvent({ type: 'thinking_start' }))
      clock.mockReturnValue(now + 38_000)
      act(() => {
        onEvent({ type: 'tool_progress', progress: { index: 0, name, file } })
        onEvent({ type: 'tool_progress', progress: { index: 0, name, id: tool.id, lines: 354 } })
        onEvent({ type: 'tool', tool: { ...tool, status: 'start', preparationMs: 37_000 } })
        onEvent({ type: 'tool', tool: { ...tool, status: 'success' } })
        onEvent({ type: 'thinking_start' })
        onEvent({ type: 'delta', text: 'Saved.' })
        onEvent({ type: 'done', status: 'success', content: 'Saved.' })
      })
      await screen.findByText('Saved.')
      await waitFor(async () => {
        const messages = await msgs.listMessages('7', inferCalls[0].convId)
        const trace = messages.find(m => m.role === 'assistant')?.trace
        const rows = trace?.activities ?? []
        expect(rows.some(a => a.kind === 'thinking')).toBe(false)
        expect(rows.filter(a => a.label.includes(file))).toEqual([
          expect.objectContaining({ detail: '354 lines', status: 'completed', startedAt: now + 1000, endedAt: now + 38_000 }),
        ])
        expect(trace?.elapsedMs).toBeGreaterThanOrEqual(38_000)
      })
      expect(screen.getByTestId('turn-summary')).toHaveTextContent(/Completed 1 step in 38s/)
    } finally {
      clock.mockRestore()
    }
  })

  it('shows real 8 to 9 line progress, with no website filler or stale draft on completion', async () => {
    renderPage()
    await userEvent.type(screen.getByLabelText('Message Sing AI'), 'Make a website{Enter}')
    await waitFor(() => expect(inferCalls).toHaveLength(1))
    expect(screen.getByTestId('turn-progress')).toHaveTextContent('Thinking')
    expect(document.body.textContent).not.toMatch(/waiting for a response|draft your site|writing the website/i)
    const intro = 'Here is the file.'
    act(() => latest!.onEvent({ type: 'delta', text: intro }))
    await screen.findByText(intro)
    expect(screen.queryByText('Responding')).toBeNull()
    act(() => latest!.onEvent({ type: 'tool_progress', progress: { name: 'edit_document', index: 0 } }))
    expect(screen.getByTestId('tool-progress')).toHaveTextContent('Editing document')
    expect(screen.getAllByText(intro)).toHaveLength(1)
    const progress = (lines: number) => latest!.onEvent({ type: 'tool_progress', progress: { index: 0, name: 'edit_document', file: 'index.html', lines } })
    act(() => progress(8))
    await waitFor(() => expect(screen.getByTestId('tool-progress')).toHaveTextContent(/index\.html.*8 lines/))
    act(() => progress(9))
    await waitFor(() => expect(screen.getByTestId('tool-progress')).toHaveTextContent('9 lines'))
    act(() => { progress(10); latest!.onEvent({ type: 'done', status: 'success', content: 'Edit complete' }) })
    await screen.findByText('Edit complete')
    expect(screen.queryByTestId('tool-progress')).toBeNull()
  })
})

describe('ChatPageLocal — LIVE context indicator recomputes from stored history', () => {
  // This conversation has messages but NO send happens — the context indicator is
  // fed solely by the live recompute effect (not sendIn), proving it stays fresh
  // as the conversation grows instead of only updating at send time.
  it('renders the context ring after seeding history using the live recompute', async () => {
    vi.mocked(metaApi.models).mockResolvedValueOnce([
      { id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'], context_window: 128_000 },
    ])
    await conv.putConversation('7', {
      id: 'c-live',
      accountId: '7',
      title: 'Live',
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    })
    // A realistic history of messages so estimation counts them.
    for (let i = 0; i < 20; i++) {
      await msgs.putMessage('7', {
        id: `u-${i}`,
        accountId: '7',
        conversationId: 'c-live',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message number ${i} with a moderately sized body of text to build up the conversation.`,
        createdAt: i + 1,
      })
    }
    // Mark it active BEFORE mount so the load effect targets it.
    localStorage.setItem('singai:localactive:7', 'c-live')
    renderPage()
    // The last assistant message is NOT pending, so no reconnect banner.
    expect(screen.queryByTestId('reconnect-continue')).not.toBeInTheDocument()
    // The LIVE recompute effect fires (debounced ~350ms) and sets contextInfo.
    await waitFor(
      () => expect(screen.getByRole('button', { name: /Context usage.*[1-9]\d*% used/ })).toBeVisible(),
      { timeout: 3000 },
    )
  })
})

describe('ChatPageLocal — reconnect after a mid-stream refresh (generation.pending)', () => {
  // Seed a conversation + an assistant message whose row was persisted WHILE still
  // streaming (`generation.pending:true`), set it active, then mount — the app
  // must reconcile it into a "Continue" affordance instead of silently dropping it.
  async function seedPendingThenMount(partial: string) {
    const convId = 'c-reconnect'
    await conv.putConversation('7', {
      id: convId,
      accountId: '7',
      title: 'Reconnect',
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    })
    await msgs.putMessage('7', {
      id: 'a-reconnect',
      accountId: '7',
      conversationId: convId,
      role: 'assistant',
      content: partial,
      createdAt: 1,
      generation: { pending: true },
    })
    localStorage.setItem('singai:localactive:7', convId)
    renderPage()
    return convId
  }

  it('shows a Continue banner for a persisted in-flight turn and resumes it in the same bubble', async () => {
    const user = userEvent.setup()
    await seedPendingThenMount('Partial answer still streaming...')

    // The reconnect banner reconciles the interrupted turn.
    await waitFor(() => expect(screen.getByTestId('reconnect-continue')).toBeInTheDocument())
    expect(screen.getByTestId('reconnect-continue-btn')).toBeInTheDocument()

    // Click Continue → a new inference resumes it (appendUser:false, same bubble).
    await user.click(screen.getByTestId('reconnect-continue-btn'))
    await waitFor(() => expect(inferCalls.length).toBe(1))
    // It must NOT duplicate the user's message as a new turn (appendUser:false):
    // the context should carry the assistant partial, and the send uses content
    // that asks to continue without repeating.
    expect(inferCalls[0].content).toMatch(/continue/i)
    expect(inferCalls[0].context.some((c) => c.role === 'assistant' && c.content.includes('Partial answer'))).toBe(true)
    // Banner clears once it's resumed.
    await waitFor(() => expect(screen.queryByTestId('reconnect-continue')).not.toBeInTheDocument())
    act(() => {
      latest!.onEvent({ type: 'answer_reset' })
      latest!.onEvent({ type: 'delta', text: ' The rest is here.' })
      latest!.onEvent({ type: 'done', status: 'success', content: ' The rest is here.', finish_reason: 'stop' })
    })
    await waitFor(async () => {
      const row = await msgs.getMessage('7', 'a-reconnect')
      expect(row?.content).toBe('Partial answer still streaming... The rest is here.')
      expect(row?.generation?.pending).toBe(false)
    })
  })

  it('does NOT show the banner when the last assistant turn is finished (pending:false)', async () => {
    await (async () => {
      const convId = 'c-finished'
      await conv.putConversation('7', {
        id: convId,
        accountId: '7',
        title: 'Finished',
        pinned: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      })
      await msgs.putMessage('7', {
        id: 'a-finished',
        accountId: '7',
        conversationId: convId,
        role: 'assistant',
        content: 'A complete answer.',
        createdAt: 1,
        generation: { pending: false, truncated: false },
      })
      localStorage.setItem('singai:localactive:7', convId)
      renderPage()
      await waitFor(() => expect(screen.getByText('A complete answer.')).toBeInTheDocument())
      expect(screen.queryByTestId('reconnect-continue')).not.toBeInTheDocument()
    })()
  })

  it('does NOT show the banner while the turn is still streaming in this session (chat switch)', async () => {
    // Regression: switching chats mid-stream keeps the stream alive, so the
    // persisted `pending` marker is expected. Returning to the chat must NOT
    // claim "your last response was still being written when this page refreshed".
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'first question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    const firstConv = inferCalls[0].convId

    // Stream some text (the row is persisted with generation.pending).
    latest!.onEvent({ type: 'delta', text: 'Streaming answer so far' })
    await waitFor(() => expect(screen.getByText(/Streaming answer so far/)).toBeInTheDocument())

    // Switch to a new chat, then back to the streaming one. The conversation is
    // titled from its first user message once the turn completes, so finish the
    // turn first (the stream stays live until then).
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(screen.queryByText(/Streaming answer so far/)).not.toBeInTheDocument())
    // The stream is still live: no resume banner may appear for the new chat.
    expect(screen.queryByTestId('reconnect-continue')).not.toBeInTheDocument()
    // Return to the streaming conversation via the sidebar (its row is the only
    // conversation entry; the title is derived from the first message).
    const rows = screen.getAllByText(/first question/)
    await user.click(rows[rows.length - 1])
    await waitFor(() => expect(screen.getByText(/Streaming answer so far/)).toBeInTheDocument())

    // The stream is still live here, so no "resume" banner may appear.
    expect(screen.queryByTestId('reconnect-continue')).not.toBeInTheDocument()
    void firstConv
  })
})

describe('ChatPageLocal — persistent document workspace (open/edit/delete)', () => {
  // Seed a document through the same bridge executor the local-data pipeline uses,
  // then trigger the activity-tool refresh the page fires on a create_document
  // event so the documents panel appears.
  async function createDocViaBridge(user: ReturnType<typeof userEvent.setup>) {
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'make a report')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    const convId = inferCalls[0].convId
    const res = await executeLocalTool('7', convId, {
      request_id: 'req-1',
      tool_id: 'create_document',
      args: { name: 'report.html', kind: 'html', content: 'TITLE placeholder paragraph.' },
    })
    expect((res as { ok: boolean }).ok).toBe(true)
    // The streaming tool event drives the page's refreshDocs(convId).
    act(() => latest!.onEvent({ type: 'tool', tool: { name: 'create_document', status: 'success' } }))
    await screen.findByTestId('artifact-preview')
    expect(screen.getByTestId('artifact-card')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('preview-close'))
    await user.click(screen.getByRole('button', { name: 'Workspace' }))
    await waitFor(() => expect(screen.getByTestId('documents-panel')).toBeInTheDocument())
    return convId
  }

  it('shows the document and opens the (bigger) preview popup with an onClose + delete button', async () => {
    const user = userEvent.setup()
    await createDocViaBridge(user)

    const panel = screen.getByTestId('documents-panel')
    const composer = screen.getByLabelText('Message Sing AI')
    expect(composer.closest('main')).not.toContainElement(panel)
    expect(screen.getByTestId('workspace-panel')).toContainElement(panel)

    // The workspace row names the file; Preview/Edit/Delete are available.
    expect(within(panel).getByText('report.html')).toBeInTheDocument()
    const preview = screen.getByTestId('preview-report.html')
    await user.click(preview)

    // Bigger preview dialog opens with correct content and a delete action.
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
    expect(screen.getByTestId('preview-delete')).toBeInTheDocument()
    // Close it without deleting.
    await user.click(screen.getByTestId('preview-close'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it("inline-edit a document's contents and save updates the stored content", async () => {
    const user = userEvent.setup()
    const convId = await createDocViaBridge(user)

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await waitFor(() => expect(screen.getByTestId('doc-editor-textarea')).toBeInTheDocument())
    const ta = screen.getByTestId('doc-editor-textarea') as HTMLTextAreaElement
    expect(ta.value).toContain('placeholder')
    // Replace the whole text, then save.
    await user.clear(ta)
    await user.type(ta, 'Updated full report content.')
    await user.click(screen.getByTestId('doc-save'))

    // Editor closes and the persisted copy reflects the edit.
    await waitFor(() => expect(screen.queryByTestId('doc-editor-textarea')).not.toBeInTheDocument())
    const stored = await (await import('../../lib/storage/documents')).getDocument('7', 'report.html', convId)
    expect(stored?.content).toBe('Updated full report content.')
  })

  it('delete removes the document from the workspace and from storage; preview delete also cleans up', async () => {
    const user = userEvent.setup()
    const convId = await createDocViaBridge(user)

    await user.click(screen.getByTestId('delete-report.html'))
    await waitFor(() => expect(screen.queryByText('report.html')).not.toBeInTheDocument())
    expect(await (await import('../../lib/storage/documents')).getDocument('7', 'report.html', convId)).toBeUndefined()
  })

  it('deleting from the preview modal closes the popup', async () => {
    const user = userEvent.setup()
    const convId = await createDocViaBridge(user)

    await user.click(screen.getByTestId('preview-report.html'))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
    await user.click(screen.getByTestId('preview-delete'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await (await import('../../lib/storage/documents')).getDocument('7', 'report.html', convId)).toBeUndefined()
  })

  it('documents stay per chat: creating a new chat hides the panel and switching back restores that chat’s docs', async () => {
    const user = userEvent.setup()
    const { getDocument, listConversationDocuments } = await import('../../lib/storage/documents')
    const firstConv = await createDocViaBridge(user)
    expect(screen.getByTestId('documents-panel')).toBeInTheDocument()

    // Open the preview so we can prove the popup also resets on switch.
    await user.click(screen.getByTestId('preview-report.html'))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())

    // New chat → welcome empty state; the previous chat's documents (panel AND
    // preview popup) must hide immediately.
    await user.click(screen.getByLabelText('Open sidebar'))
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(screen.queryByTestId('documents-panel')).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // The doc still exists, scoped to its own conversation.
    expect(await getDocument('7', 'report.html', firstConv)).toBeDefined()

    // Switch back to the original conversation via the sidebar → its docs return.
    // Finish the first turn so the title is derived, then find it in the sidebar.
    latest!.onEvent({ type: 'done', status: 'success', content: 'Report created.' })
    await waitFor(() => expect(screen.getAllByText('make a report').length).toBeGreaterThan(0))
    const sidebarItem = screen.getAllByText('make a report').pop()!
    await user.click(sidebarItem.closest('button') ?? sidebarItem)
    expect(screen.queryByTestId('workspace-panel')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Workspace' }))
    await waitFor(() => expect(screen.getByTestId('documents-panel')).toBeInTheDocument())
    const scoped = await listConversationDocuments('7', firstConv)
    expect(scoped.map((d) => d.name)).toContain('report.html')

    // And a brand-new docless conversation shows no panel.
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'a docless question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(2))
    latest!.onEvent({ type: 'done', status: 'success', content: 'ok' })
    await waitFor(() => expect(screen.queryByTestId('documents-panel')).not.toBeInTheDocument())
  })
})

describe('ChatPageLocal — Auto mode resolved-model secrecy', () => {
  it('never displays the resolved model name in the frontend', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'help me')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))

    // The backend emits a `model` event with the resolved name; the frontend must
    // drop it — no chip, no friendly name, no provider id anywhere.
    latest!.onEvent({ type: 'model', display: 'my-fast-model' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).not.toBeNull())
    expect(screen.queryByTestId('auto-resolved-model')).not.toBeInTheDocument()
    expect(screen.queryByText(/Auto · using/)).not.toBeInTheDocument()
    expect(screen.queryByText('my-fast-model')).not.toBeInTheDocument()

    // Complete the turn cleanly.
    latest!.onEvent({ type: 'delta', text: 'Done.' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'Done.', finish_reason: 'stop' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
  })

  it('shows no resolved-model indicator at all', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'hello')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(inferCalls.length).toBe(1))
    latest!.onEvent({ type: 'delta', text: 'hi' })
    latest!.onEvent({ type: 'done', status: 'success', content: 'hi', finish_reason: 'stop' })
    await waitFor(() => expect(screen.queryByTitle(/Stop generating/i)).toBeNull())
    expect(screen.queryByTestId('auto-resolved-model')).not.toBeInTheDocument()
  })
})


it('resumes the last conversation from a new chat and recovers a deleted conversation', async () => {
  await conv.putConversation('7', { accountId: '7', id: 'recover', title: 'Recoverable', archived: false, pinned: false, createdAt: 1, updatedAt: 1 })
  await msgs.putMessage('7', { accountId: '7', conversationId: 'recover', id: 'original', role: 'user', content: 'Retained question', createdAt: 1 })
  localStorage.setItem('singai:localactive:7', 'recover')
  window.history.replaceState(null, '', '/')
  renderPage()
  await screen.findByText('Retained question')
  expect(screen.getByTestId('session-continuity')).toHaveTextContent('Recoverable')
  await userEvent.click(screen.getByRole('button', { name: 'New chat' }))
  expect(screen.queryByRole('button', { name: /Resume conversation/ })).toBeNull()
  expect(screen.getByRole('button', { name: /^Recent chats/ })).toHaveAttribute('aria-expanded', 'true')
  await userEvent.click(screen.getByRole('button', { name: 'Recoverable' }))
  await screen.findByText('Retained question')
  await userEvent.click(screen.getByRole('button', { name: 'Actions for Recoverable' }))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
  await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete', exact: true }))
  await screen.findByRole('button', { name: 'Undo delete' })
  expect(await conv.listConversations('7')).toHaveLength(0)
  expect(await msgs.listMessages('7', 'recover')).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Undo delete' }))
  await screen.findByText('Retained question')
  expect(await conv.listConversations('7')).toHaveLength(1)
  expect(inferCalls).toHaveLength(0)
})


it('shows one recovery card and persists its reason without duplicate toast or page errors', async () => {
  renderPage()
  await userEvent.type(screen.getByLabelText('Message Sing AI'), 'Please respond{Enter}')
  await waitFor(() => expect(latest).not.toBeNull())
  act(() => latest!.onEvent({ type: 'error', status: 'tools_unavailable', message: 'Tools are unavailable for this request.' }))
  expect(await screen.findAllByTestId('recovery-notice')).toHaveLength(1)
  expect(screen.queryByRole('alert')).toBeNull()
  await waitFor(async () => {
    const [conversation] = await conv.listConversations('7')
    const messages = await msgs.listMessages('7', conversation.id)
    expect(messages.find((message) => message.role === 'assistant')?.generation).toMatchObject({ failed: true, errorCode: 'tools_unavailable', errorMessage: 'Tools are unavailable for this request.' })
  })
})
