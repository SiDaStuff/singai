// ask_user pause/resume lifecycle driven through the REAL ChatPageLocal wiring
// (fast, deterministic — inferChat is mocked). Verifies: the question renders,
// a PendingQuestion is persisted, a re-render (refresh) restores it, and an
// answer is added exactly once and resumes the generation.

import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { ChatPageLocal } from '../ChatPageLocal'
import { closeDB, openDB, DB_NAME } from '../../lib/storage/database'
import * as msgs from '../../lib/storage/messages'
import * as pq from '../../lib/storage/pendingQuestions'
import { inferChat, postToolResult } from '../../lib/api'

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { id: 9, email: 'ask@test.dev', role: 'user' }, logout: vi.fn() }),
}))

type Handlers = { onEvent: (u: Record<string, unknown>) => void; onError: (e: Error) => void; cancel: () => void }
let latest: Handlers | null = null
const inferCalls: string[] = []

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    postToolResult: vi.fn().mockResolvedValue(true),
    metaApi: {
      models: vi.fn().mockResolvedValue([{ id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] }]),
      limits: vi.fn().mockResolvedValue({ unlimited: true }),
    },
    inferChat: vi.fn((_cid: string, _m: string, content: string, _ctx: unknown[], onEvent: Handlers['onEvent'], onError: Handlers['onError']): (() => void) => {
      inferCalls.push(content)
      latest = { onEvent, onError, cancel: () => onError(new Error('aborted')) }
      return () => latest?.cancel()
    }),
  }
})
vi.mock('../../components/Markdown', () => ({ Markdown: ({ content }: { content: string }) => <span data-testid="md">{content}</span> }))

beforeEach(async () => {
  latest = null
  vi.mocked(inferChat).mockClear()
  inferCalls.length = 0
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

/** First infer call pauses for user; resume calls complete normally. */
let asked = false
function emitAsk() {
  asked = true
  latest!.onEvent({ type: 'ask_user', askUser: { pending_id: 'turn:ask:call', request_id: 'live-question', question: 'Which style?', options: ['Modern', 'Traditional'], allow_free_text: true, conversation_id: 0 } })
}
function emitNormal(final: string) {
  latest!.onEvent({ type: 'done', status: 'success', content: final })
}

describe('ask_user pause/resume through ChatPageLocal', () => {
  it('restores a pending question after a reload and includes its decision only in context', async () => {
    const user = userEvent.setup()
    const page = renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Style my page{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    emitAsk()
    await waitFor(async () => expect(await pq.listPendingQuestions('9')).toHaveLength(1))
    page.unmount()
    const reloaded = renderPage()
    await user.click(await screen.findByRole('button', { name: 'Modern' }))
    await waitFor(() => expect(inferCalls).toHaveLength(2))
    expect(postToolResult).not.toHaveBeenCalled()
    const context = vi.mocked(inferChat).mock.calls[1][3]
    expect(context.filter((item) => item.content.includes('Modern'))).toHaveLength(1)
    expect(screen.queryByText('Modern')).toBeNull()
    emitNormal('Applied it.')
    await screen.findByText('Applied it.')
    reloaded.unmount()
    renderPage()
    await screen.findByText('Applied it.')
    expect(screen.queryByText(/Modern/)).toBeNull()
  })

  it('skips without submitting a draft and keeps the panel available when delivery fails', async () => {
    const user = userEvent.setup()
    vi.mocked(postToolResult).mockResolvedValueOnce(false)
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Choose a style{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    emitAsk()
    const input = await screen.findByLabelText('Answer the question')
    await user.type(input, 'Draft only')
    const skip = screen.getByRole('button', { name: 'Skip' })
    await user.click(skip)
    await screen.findByText(/Could not skip this question/)
    expect(input).toHaveValue('Draft only')
    const [pending] = await pq.listPendingQuestions('9')
    await user.click(skip)
    await waitFor(() => expect(screen.queryByTestId('ask-user-panel')).toBeNull())
    expect(postToolResult).toHaveBeenLastCalledWith('live-question', { skipped: true, answer: null })
    expect(inferCalls).toHaveLength(1)
    const rows = await msgs.listMessages('9', pending.conversationId)
    expect(rows.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))).toEqual([
      { question: 'Which style?', skipped: true, answer: null },
    ])
    expect(await pq.listPendingQuestions('9')).toHaveLength(0)
    emitNormal('Done.')
    await screen.findByText('Done.')
  })

  it('resumes a restored question once without inventing an answer or approval', async () => {
    const user = userEvent.setup()
    const page = renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Choose a style{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    emitAsk()
    await waitFor(async () => expect(await pq.listPendingQuestions('9')).toHaveLength(1))
    page.unmount()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(inferChat).toHaveBeenCalledTimes(2))
    expect(postToolResult).not.toHaveBeenCalled()
    const [, , prompt, context] = vi.mocked(inferChat).mock.calls[1]
    expect(prompt).toMatch(/skipped.*No approval/)
    expect(context.filter((m) => m.content.includes('"skipped":true'))).toHaveLength(1)
    expect(await pq.listPendingQuestions('9')).toHaveLength(0)
    emitNormal('Continued.')
    await screen.findByText('Continued.')
  })

  it('keeps an undelivered answer editable without saving a chat message or restarting the stream', async () => {
    const user = userEvent.setup()
    vi.mocked(postToolResult).mockResolvedValueOnce(false)
    renderPage()
    await user.type(screen.getByLabelText('Message Sing AI'), 'Style my site{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())
    emitAsk()
    const input = await screen.findByLabelText('Answer the question')
    await user.type(input, 'Minimal{Enter}')
    await screen.findByText(/Could not deliver your answer/)
    expect(input).toHaveValue('Minimal')
    const [pending] = await pq.listPendingQuestions('9')
    const rows = await msgs.listMessages('9', pending.conversationId)
    expect(rows.some((m) => m.content.includes('Minimal'))).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(screen.queryByText('Which style?')).toBeNull())
    expect(inferCalls).toHaveLength(1)
    emitNormal('Done.')
  })

  it('renders the question, persists it, and resumes with the answer exactly once', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = screen.getByLabelText('Message Sing AI')
    await user.type(input, 'build my site askme')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(latest).not.toBeNull())

    // The mock pauses for user immediately.
    emitAsk()
    await waitFor(() => expect(screen.getByText('Which style?')).toBeInTheDocument())

    // A PendingQuestion was persisted to IndexedDB.
    const aid = '9'
    await waitFor(async () => expect(await pq.listPendingQuestions(aid)).toHaveLength(1))
    const pending = await pq.listPendingQuestions(aid)
    expect(pending.length).toBe(1)
    expect(pending[0].question).toBe('Which style?')
    const cid = pending[0].conversationId

    // Answer via free text on the question card.
    const free = screen.getByPlaceholderText(/write your answer/i)
    await user.click(free)
    await user.type(free, 'modern & minimal')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(postToolResult).toHaveBeenCalledWith('live-question', { answer: 'modern & minimal' }))
    await waitFor(() => expect(screen.queryByText('Which style?')).not.toBeInTheDocument())
    expect(inferCalls).toHaveLength(1) // same stream, never a replacement request

    // Only the original prompt is a chat message. The decision stays in model context.
    expect(screen.queryByText('modern & minimal')).not.toBeInTheDocument()
    const rows = await msgs.listMessages(aid, cid)
    expect(rows.filter((m) => m.role === 'user')).toHaveLength(1)
    const answers = rows.filter((m) => m.role === 'tool' && JSON.parse(m.content).answer === 'modern & minimal')
    expect(answers.length).toBe(1)
    // The pending question was consumed on answer (no outstanding question remains).
    expect((await pq.listPendingQuestions(aid)).length).toBe(0)

    // Resume completes normally.
    emitNormal('Done. Here is the site.')
    await waitFor(() => expect(screen.getAllByTestId('md').some((el) => el.textContent?.includes('Done. Here is the site.'))).toBe(true))
    void asked
  })
})
