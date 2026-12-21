import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { ChatPage } from '../ChatPage'

// Mock auth (logged-in normal user).
vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { email: 'me@test.dev', role: 'user' }, logout: vi.fn() }),
}))

// A controllable stub for the streaming request so tests can fire SSE updates.
type StreamHandlers = {
  onEvent: (u: { type: string; text?: string; content?: string; message_id?: number; status?: string }) => void
  onError: (e: Error) => void
  cancel: () => void
}
let latestHandlers: StreamHandlers | null = null

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    convApi: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: 1, title: 'New conversation', created_at: 1, updated_at: 1 }),
      rename: vi.fn(),
      remove: vi.fn(),
      messages: vi.fn().mockResolvedValue([]),
    },
    metaApi: {
      models: vi.fn().mockResolvedValue([{ id: 1, display_name: 'auto', full_id: 'auto' }]),
      limits: vi.fn().mockResolvedValue({ max_concurrent_generations: 1, unlimited: false }),
    },
    streamChat: vi.fn((_cid: number, _model: string, _content: string, onEvent: StreamHandlers['onEvent'], onError: StreamHandlers['onError']): (() => void) => {
      latestHandlers = {
        onEvent,
        onError,
        cancel: () => onError(new Error('The request was aborted')),
      }
      return () => latestHandlers?.cancel()
    }),
  }
})

import { convApi, streamChat } from '../../lib/api'

function renderChat() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <ChatPage />
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>,
  )
}

// Markdown is heavy; keep rendering simple by mocking it to a plain span.
vi.mock('../../components/Markdown', () => ({
  Markdown: ({ content }: { content: string }) => <span data-testid="md">{content}</span>,
}))

beforeEach(() => {
  vi.clearAllMocks()
  latestHandlers = null
})

describe('ChatPage streaming placement', () => {
  it('commits legacy renames and deletes through the API and retains failed deletes', async () => {
    const user = userEvent.setup()
    vi.mocked(convApi.list).mockResolvedValueOnce([{ id: 7, title: 'Legacy', created_at: 1, updated_at: 1 }])
    renderChat()
    await user.click(await screen.findByRole('button', { name: 'Actions for Legacy' }))
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByLabelText('Conversation title')
    await user.clear(field)
    await user.type(field, 'Revised{Enter}')
    expect(convApi.rename).toHaveBeenCalledWith(7, 'Revised')
    vi.mocked(convApi.remove).mockRejectedValueOnce(new Error('Could not delete'))
    await user.click(screen.getByRole('button', { name: 'Actions for Revised' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const failedDeleteDialog = await screen.findByRole('dialog')
    await user.click(within(failedDeleteDialog).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Could not delete')).toBeInTheDocument()
    expect(screen.getByText('Revised')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Actions for Revised' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const deleteDialog = await screen.findByRole('dialog')
    await user.click(within(deleteDialog).getByRole('button', { name: 'Delete' }))
    expect(convApi.remove).toHaveBeenCalledWith(7)
    await waitFor(() => expect(screen.queryByText('Revised')).toBeNull())
  })

  it('creates a separate assistant placeholder when the user submits', async () => {
    const user = userEvent.setup()
    renderChat()

    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Hello there')
    await user.keyboard('{Enter}')

    // User message bubble shows the sent text.
    expect(await screen.findByText('Hello there')).toBeInTheDocument()
    // A "Thinking…" assistant placeholder is present (separate role=assistant).
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()

    // The user message bubble must NOT contain assistant tokens yet.
    const md = screen.queryByTestId('md')
    expect(md).toBeNull()
    expect(streamChat).toHaveBeenCalledTimes(1)
  })

  it('appends the first token only to the assistant bubble and leaves the user message intact', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'My question')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'delta', text: 'Hello' })

    // The assistant bubble now shows the token; the user bubble has the original text.
    expect(await screen.findByText('Hello')).toBeInTheDocument()
    expect(screen.getByText('My question')).toBeInTheDocument()
    // "Thinking…" goes away once a token arrives (pending -> false).
    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument())
  })

  it('keeps appending subsequent tokens to the same assistant message', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'delta', text: 'A' })
    latestHandlers!.onEvent({ type: 'delta', text: 'B' })
    latestHandlers!.onEvent({ type: 'delta', text: 'C' })

    // All three tokens land in one assistant bubble ("ABC"), not three bubbles.
    // While streaming, content is rendered as plain accumulated text.
    await waitFor(() => expect(screen.getByText('ABC')).toBeInTheDocument())
    // Only one assistant content element holds "A", "B" and "C".
    expect(screen.getAllByText(/^[ABC]+$/)).toHaveLength(1)
  })

  it('finalizes the assistant message without duplicating it', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'delta', text: 'Final' })
    latestHandlers!.onEvent({ type: 'done', content: 'Final', message_id: 42, status: 'success' })

    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('Final'))
    // Exactly one assistant bubble, id no longer the temporary one.
    expect(screen.getAllByTestId('md')).toHaveLength(1)
  })

  it('hides the loading indicator after completion and shows actions', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()

    latestHandlers!.onEvent({ type: 'done', content: 'Answer', status: 'success' })

    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument())
    // Regenerate action shows for a completed assistant message.
    expect(screen.getAllByText(/Regenerate/).length).toBeGreaterThan(0)
  })

  it('shows a useful error in the assistant bubble on failure and clears loading', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()

    latestHandlers!.onError(new Error('upstream 500'))

    expect(await screen.findByText('We could not finish this step')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument())
  })

  it('handles an empty stream without a stuck state or a misleading message', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'done', content: '', status: 'success' })

    // A successful-but-empty generation must NOT show "No response was
    // generated" (that only belongs to real failures), and it must not be stuck
    // in a loading state.
    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument())
    expect(screen.queryByText(/No response was generated/)).not.toBeInTheDocument()
  })

  it('does not mark a user-cancelled stream as a failure', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    // Press the Stop button in the composer (sets userCancelledRef and cancels).
    await user.click(await screen.findByRole('button', { name: 'Stop generating' }))

    await waitFor(() => expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument())
    // No failure banner (the abort was user-initiated).
    expect(screen.queryByText(/Sorry, something went wrong/)).not.toBeInTheDocument()
  })

  it('regenerate creates a new assistant response without duplicating the user message or overwriting the previous assistant', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'My question')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'done', content: 'First answer', status: 'success' })
    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('First answer'))

    // Click Regenerate on the completed assistant message.
    const regen = screen.getAllByText(/Regenerate/)[0]
    await user.click(regen)

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(2))
    // A new loading indicator appears.
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()
    // The previous assistant answer is still present and the user message is not duplicated.
    expect(screen.getByText('First answer')).toBeInTheDocument()
    expect(screen.getAllByText('My question')).toHaveLength(1)
  })

  it('streams thinking deltas as a Thinking activity line and never exposes raw reasoning', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Q')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    // Stream reasoning/thinking first.
    latestHandlers!.onEvent({ type: 'thinking', text: 'Let me think' })
    latestHandlers!.onEvent({ type: 'thinking', text: ' about it.' })
    // Thinking surfaces as a single streamlined activity line (never the raw
    // chain-of-thought text, which is deliberately not rendered).
    await waitFor(() => expect(screen.getByText('Thinking')).toBeInTheDocument())
    expect(screen.queryByText(/Let me think about it/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('assistant-loading')).not.toBeInTheDocument()

    // First content token arrives -> the answer streams as plain text.
    latestHandlers!.onEvent({ type: 'delta', text: 'Answer' })
    await waitFor(() => expect(screen.getByText('Answer')).toBeInTheDocument())
  })
  it('"Think" button re-runs the turn with think_more without duplicating the user message', async () => {
    const user = userEvent.setup()
    renderChat()
    const input = screen.getByPlaceholderText(/Message Sing AI/)
    await user.type(input, 'Puzzle question')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(1))
    latestHandlers!.onEvent({ type: 'delta', text: 'First answer' })
    latestHandlers!.onEvent({ type: 'done', content: 'First answer', status: 'success' })
    await waitFor(() => expect(screen.getByTestId('md')).toHaveTextContent('First answer'))

    // Click the Think button on the completed assistant message.
    const think = screen.getAllByText('Think')[0]
    await user.click(think)

    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(2))
    // The second call requested high thinking.
    expect(streamChat).toHaveBeenLastCalledWith(expect.any(Number), expect.any(String), expect.any(String), expect.any(Function), expect.any(Function), expect.objectContaining({ thinking_level: 'high' }))
    // A fresh loading indicator appears and the user message is not duplicated.
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()
    expect(screen.getAllByText('Puzzle question')).toHaveLength(1)
  })
})
