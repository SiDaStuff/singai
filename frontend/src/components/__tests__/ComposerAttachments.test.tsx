// Composer attachment rules:
//   * up to 10 files per message (a multi-select beyond the cap is reported),
//   * non-image files (code, docs) are attachable and shown as chips,
//   * attachments render ABOVE the message text,
//   * a file with an empty browser MIME type is resolved from its extension.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Composer } from '../Composer'
import { MAX_FILES_PER_MESSAGE } from '../../lib/attachmentLimits'

const models = [
  { id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text', 'image'] as string[] },
]

function renderComposer(onSend = vi.fn()) {
  render(
    <Composer
      models={models}
      model="auto"
      onModelChange={() => {}}
      onSend={onSend}
      onStop={() => {}}
      streaming={false}
      limits={null}
    />,
  )
  return onSend
}

function attach(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
  fireEvent.change(input, { target: { files } })
}

beforeEach(() => vi.clearAllMocks())

describe('Composer attachments', () => {
  it('accepts up to ten files and reports the overflow', async () => {
    renderComposer()
    const files = Array.from({ length: 12 }, (_, i) => new File([`body ${i}`], `f${i}.txt`, { type: 'text/plain' }))
    attach(files)
    await waitFor(() =>
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(MAX_FILES_PER_MESSAGE),
    )
    expect(screen.getByTestId('attachment-count').textContent).toBe('10/10')
    expect(screen.getByTestId('attachment-error').textContent).toMatch(/only 10 files/i)
  })

  it('attaches a code file whose browser MIME type is empty', async () => {
    renderComposer()
    // Browsers report "" for many code files; the extension decides the type.
    attach([new File(['print(1)'], 'main.py', { type: '' })])
    await waitFor(() => expect(screen.getByText('main.py')).toBeInTheDocument())
    expect(screen.queryByTestId('attachment-error')).toBeNull()
  })

  it('rejects an unsupported binary type with a specific message', async () => {
    renderComposer()
    attach([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' })])
    await waitFor(() =>
      expect(screen.getByTestId('attachment-error').textContent).toMatch(/unsupported type/i),
    )
    expect(screen.queryByTestId('composer-attachment')).toBeNull()
  })

  it('sends the attachments and clears the pending list', async () => {
    const onSend = renderComposer()
    attach([new File(['a,b'], 'rows.csv', { type: 'text/csv' })])
    await waitFor(() => expect(screen.getByText('rows.csv')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Send'))
    await waitFor(() => expect(onSend).toHaveBeenCalled())
    const [, , , sent] = onSend.mock.calls[0]
    expect(sent).toHaveLength(1)
    expect(sent[0].name).toBe('rows.csv')
    expect(sent[0].mime).toBe('text/csv')
    expect(screen.queryByTestId('composer-attachment')).toBeNull()
  })

  it('renders pending attachments above the message textarea', async () => {
    renderComposer()
    attach([new File(['x'], 'notes.md', { type: 'text/markdown' })])
    await waitFor(() => expect(screen.getByTestId('composer-attachments')).toBeInTheDocument())
    const list = screen.getByTestId('composer-attachments')
    const textarea = screen.getByPlaceholderText(/Message Sing AI/)
    // The attachment strip precedes the textarea in document order.
    expect(list.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
