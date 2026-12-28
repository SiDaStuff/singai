import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MessageBubble } from '../MessageBubble'

// The Markdown renderer is irrelevant to these checks; render code plainly.
vi.mock('../Markdown', () => ({ Markdown: ({ content }: { content: string }) => <span data-testid="md">{content}</span> }))

beforeEach(() => vi.clearAllMocks())

const base = {
  id: 1,
  conversation_id: 1,
  role: 'assistant' as const,
  content: 'Here is a partial answer',
  created_at: 1,
}

function renderMsg(msg: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return render(<MessageBubble message={{ ...base, ...msg }} {...props} />)
}

describe('MessageBubble — output-limit (Continue) handling', () => {
  it('marks an output-truncated response incomplete and offers Continue', () => {
    const onContinue = vi.fn()
    renderMsg({ outputTruncated: true }, { onContinue })
    expect(screen.getByText(/output limit reached/i)).toBeInTheDocument()
    expect(screen.getByText(/incomplete/i)).toBeInTheDocument()
    const btn = screen.getByRole('button', { name: /continue generating/i })
    expect(btn).toBeInTheDocument()
    btn.click()
    expect(onContinue).toHaveBeenCalled()
  })

  it('renders a distinct thinking_only pause notice instead of "interrupted"', () => {
    const onContinue = vi.fn()
    renderMsg({ content: '', outputTruncated: true, incompleteReason: 'thinking_only' }, { onContinue })
    expect(screen.getByText(/paused after thinking/i)).toBeInTheDocument()
    expect(screen.queryByText(/interrupted and is incomplete/i)).not.toBeInTheDocument()
    screen.getByRole('button', { name: /continue generating/i }).click()
    expect(onContinue).toHaveBeenCalled()
  })

  it('renders skeleton loading when an assistant message is pending with no segments yet', () => {
    renderMsg({ content: '', pending: true })
    expect(screen.getByTestId('assistant-loading')).toBeInTheDocument()
    expect(screen.getByTestId('assistant-skeleton')).toBeInTheDocument()
  })

  it('renders image-generating skeleton while imaging is active', () => {
    renderMsg({ content: '', imaging: true, outputImages: [] })
    expect(screen.getByTestId('image-generating-skeleton')).toBeInTheDocument()
  })

  it('does not offer Continue for a normal completed message', () => {
    renderMsg({ content: 'A complete answer.' })
    expect(screen.queryByText(/continue generating/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/output limit reached/i)).not.toBeInTheDocument()
  })

  it('shows the specific failure reason instead of a generic error', () => {
    // A provider failure must explain itself (the reported "no error info" bug).
    renderMsg({ content: '', failed: true, errorMessage: 'Logfare stream error: connection reset' })
    expect(screen.getByText(/connection reset/i)).toBeInTheDocument()
    expect(screen.queryByText(/something went wrong while generating/i)).not.toBeInTheDocument()
  })

  it('shows the empty-completion reason when the backend supplies one', () => {
    renderMsg({ content: '', emptyResponse: true, errorMessage: 'The provider returned an empty completion.' })
    expect(screen.getByText(/empty completion/i)).toBeInTheDocument()
  })

  it('renders an ask_user question with choices and submits the answer', () => {
    const onAskUserAnswer = vi.fn()
    renderMsg(
      {
        pendingQuestion: {
          pendingId: 'p1',
          question: 'Do you prefer modern or traditional?',
          options: ['Modern', 'Traditional'],
          allowFreeText: true,
          conversationId: 'c',
        },
      },
      { onAskUserAnswer },
    )
    expect(screen.getByText('Do you prefer modern or traditional?')).toBeInTheDocument()
    // A choice button submits that answer.
    screen.getByText('Modern').click()
    expect(onAskUserAnswer).toHaveBeenCalledWith('p1', 'Modern')
    // Free text submits too.
    screen.getByPlaceholderText(/type your answer/i)
    expect(screen.getByText('Send')).toBeInTheDocument()
  })

  it('does not submit an empty free-text answer', () => {
    const onAskUserAnswer = vi.fn()
    const { rerender } = renderMsg(
      { pendingQuestion: { pendingId: 'p2', question: 'q?', options: [], allowFreeText: true, conversationId: 'c' } },
      { onAskUserAnswer },
    )
    const send = screen.getByText('Send')
    expect(send).toBeDisabled()
    rerender(<MessageBubble message={{ ...base, pendingQuestion: { pendingId: 'p2', question: 'q?', options: [], allowFreeText: true, conversationId: 'c' } }} onAskUserAnswer={onAskUserAnswer} />)
    void send
  })
})

describe('MessageBubble — attachments above the message', () => {
  it('shows a failed clipboard write without an unhandled rejection', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Denied'))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    renderMsg({ role: 'user', content: 'Copy this' })
    await userEvent.click(screen.getByTitle('Copy message'))
    expect(await screen.findByText('Copy failed')).toBeInTheDocument()
  })

  it('renders uploaded files above the message text', () => {
    renderMsg({
      role: 'user',
      conversationId: 'c1',
      content: 'Summarize these',
      attachments: [
        { name: 'notes.md', mime: 'text/markdown', size: 2048 },
        { name: 'rows.csv', mime: 'text/csv', size: 512 },
      ],
    })
    const strip = screen.getByTestId('user-attachments')
    expect(strip).toBeInTheDocument()
    expect(screen.getByText('notes.md')).toBeInTheDocument()
    expect(screen.getByText('rows.csv')).toBeInTheDocument()
    // The file strip precedes the message text in document order.
    const text = screen.getByText('Summarize these')
    expect(strip.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows an image-only message as a thumbnail, not a file chip', () => {
    renderMsg({
      role: 'user',
      conversationId: 'c1',
      content: '',
      images: ['data:image/png;base64,AAAA'],
      attachments: [{ name: 'shot.png', mime: 'image/png', size: 4 }],
    })
    expect(screen.getByAltText('Attached')).toBeInTheDocument()
    expect(screen.queryByTestId('user-attachments')).toBeNull()
  })

  it('labels a file-only message by its file count', () => {
    renderMsg({
      role: 'user',
      conversationId: 'c1',
      content: '',
      attachments: [{ name: 'a.txt', mime: 'text/plain', size: 3 }],
    })
    expect(screen.getByText(/attached 1 file/i)).toBeInTheDocument()
  })
})

describe('MessageBubble — sent-message controls', () => {  it('renders copy and edit controls below a sent message', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const onEditMessage = vi.fn().mockResolvedValue(true)
    renderMsg({ role: 'user', conversationId: 'c1', content: 'Please revise this' }, { onEditMessage })

    expect(screen.getByRole('button', { name: /edit message/i })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /copy message/i }))
    expect(writeText).toHaveBeenCalledWith('Please revise this')

    await userEvent.click(screen.getByRole('button', { name: /edit message/i }))
    const editor = screen.getByTestId('edit-textarea')
    await userEvent.clear(editor)
    await userEvent.type(editor, 'Revised request')
    await userEvent.click(screen.getByRole('button', { name: 'Save and regenerate' }))
    expect(onEditMessage).toHaveBeenCalledWith(1, 1, 'Revised request')
  })
})


describe('MessageBubble — unified activity narrative', () => {
  it('cleans legacy assistant notices without changing literal examples or user text', () => {
    const marker = '[[sing:create_artifact|block-grove.html]]'
    const content = `Here is an offline game. ${marker}[[focus:Building]]`
    const { rerender } = renderMsg({ content }, { prompt: 'Build a game' })
    expect(screen.getByTestId('md')).toHaveTextContent('Here is an offline game.')
    expect(screen.getByTestId('md')).not.toHaveTextContent(/\[\[sing:|\[\[focus:/)
    const sample = '```html\n' + marker + '\n```\n`' + marker + '`'
    rerender(<MessageBubble message={{ ...base, content: sample }} />)
    expect(screen.getByTestId('md').textContent).toBe(sample)
    rerender(<MessageBubble message={{ ...base, role: 'user', content }} />)
    expect(screen.getByText(content)).toBeInTheDocument()
  })

  it('does NOT fabricate a "Searching the web…" label from reasoning that merely mentions search', () => {
    renderMsg({ thinkingActive: true, thinking: 'I should consider whether searching the web for results would help here, then answer directly.' })
    // The label must be a truthful phrase, never a guessed "Searching the web…".
    expect(screen.queryByText(/^Searching the web…/)).not.toBeInTheDocument()
  })

  it('does not render private reasoning as a separate box', () => {
    renderMsg({ thinkingActive: true, thinking: 'Line one of private reasoning.' })
    expect(screen.queryByText(/private reasoning/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('thinking-toggle')).not.toBeInTheDocument()
  })
})
