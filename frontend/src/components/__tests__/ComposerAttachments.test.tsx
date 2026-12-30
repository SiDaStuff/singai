// Composer attachment rules:
//   * up to 32 files per message (a multi-select beyond the cap is reported),
//   * non-image files (code, docs) are attachable and shown as chips,
//   * attachments render ABOVE the message text,
//   * a file with an empty browser MIME type is resolved from its extension.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Composer } from '../Composer'
import { Composer as WorkspaceComposer } from '../../../../workspace/src/components/Composer'
import { MAX_FILES_PER_MESSAGE, MAX_FILE_BYTES, MAX_TOTAL_BYTES } from '../../lib/attachmentLimits'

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

for (const [label, ChatComposer] of [['web', Composer], ['workspace', WorkspaceComposer]] as const) {
  describe(`${label} clipboard and drag/drop`, () => {
    const mount = (disabled = false) => {
      const onSend = vi.fn()
      const view = render(<ChatComposer models={models} model="auto" onModelChange={() => {}} onSend={onSend} onStop={() => {}} streaming={false} disabled={disabled} limits={null} />)
      return { ...view, onSend, textarea: screen.getByRole('textbox') }
    }
    const transfer = (files: File[], text = '') => ({
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      types: files.length ? ['Files'] : ['text/plain'],
      getData: () => text,
      dropEffect: 'none',
    })
    it('pastes image items once and sends the media', async () => {
      const { textarea, onSend } = mount()
      const data = transfer([new File(['image'], 'screenshot.png', { type: 'image/png' })])
      data.files = []
      expect(fireEvent.paste(textarea, { clipboardData: data })).toBe(false)
      await waitFor(() => expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1))
      await waitFor(() => expect(screen.getByTitle('Send')).toBeEnabled())
      fireEvent.click(screen.getByTitle('Send'))
      expect(onSend.mock.calls[0][3]).toEqual([expect.objectContaining({ name: 'screenshot.png', mime: 'image/png' })])
    })
    it('preserves text and mixed text/media paste defaults', async () => {
      const { textarea } = mount()
      fireEvent.change(textarea, { target: { value: 'draft' } })
      expect(fireEvent.paste(textarea, { clipboardData: transfer([], 'ordinary text') })).toBe(true)
      expect(fireEvent.paste(textarea, { clipboardData: transfer([new File(['a'], 'clip.mp3', { type: 'audio/mpeg' })], 'caption') })).toBe(true)
      await screen.findByText('clip.mp3')
      expect(textarea).toHaveValue('draft')
    })
    it('accepts multiple dropped files and keeps feedback across children', async () => {
      mount()
      const data = transfer([new File(['a'], 'clip.mp4', { type: 'video/mp4' }), new File(['b'], 'notes.txt', { type: 'text/plain' })])
      expect(fireEvent.dragOver(window, { dataTransfer: data })).toBe(false)
      expect(screen.getByText(/Drop files to attach/)).toBeInTheDocument()
      const leave = new Event('dragleave', { bubbles: true })
      Object.defineProperty(leave, 'relatedTarget', { value: screen.getByRole('textbox') })
      fireEvent(document.body, leave)
      expect(screen.getByText(/Drop files to attach/)).toBeInTheDocument()
      expect(fireEvent.drop(window, { dataTransfer: data })).toBe(false)
      await waitFor(() => expect(screen.getAllByTestId('composer-attachment')).toHaveLength(2))
      expect(screen.queryByText(/Drop files to attach/)).toBeNull()
    })
    it('leaves text drags and unrelated paste targets alone', () => {
      mount()
      expect(fireEvent.dragOver(window, { dataTransfer: transfer([], 'text') })).toBe(true)
      expect(fireEvent.drop(window, { dataTransfer: transfer([], 'text') })).toBe(true)
      expect(fireEvent.paste(document.body, { clipboardData: transfer([new File(['a'], 'other.png', { type: 'image/png' })]) })).toBe(true)
      expect(screen.queryByTestId('composer-attachment')).toBeNull()
    })
    it('serializes rapid batches and enforces their combined count', async () => {
      const { textarea } = mount()
      const files = Array.from({ length: MAX_FILES_PER_MESSAGE + 4 }, (_, i) => new File(['a'], `file-${i}.txt`, { type: 'text/plain' }))
      fireEvent.paste(textarea, { clipboardData: transfer(files.slice(0, 7)) })
      fireEvent.drop(window, { dataTransfer: transfer(files.slice(7)) })
      await screen.findByTestId('attachment-error', undefined, { timeout: 5000 })
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(MAX_FILES_PER_MESSAGE)
      expect(screen.getAllByTestId('composer-attachment').map((node) => node.querySelector('button')?.getAttribute('title'))).toEqual(files.slice(0, MAX_FILES_PER_MESSAGE).map((file) => `Remove ${file.name}`))
    })
    it('accepts arbitrary binary uploads and rejects oversized dropped files', async () => {
      mount()
      const huge = new File(['x'], 'huge.mp4', { type: 'video/mp4' })
      Object.defineProperty(huge, 'size', { value: MAX_FILE_BYTES + 1 })
      fireEvent.drop(window, { dataTransfer: transfer([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' }), huge]) })
      await waitFor(() => expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1))
      expect(screen.getByTestId('attachment-error')).toHaveTextContent(/the limit is/)
      expect(screen.getByText('setup.exe')).toBeInTheDocument()
    })
    it('enforces the byte budget across consecutive drops', async () => {
      mount()
      const files = Array.from({ length: 5 }, (_, i) => {
        const file = new File(['test'], `large-${i}.mp4`, { type: 'video/mp4' })
        Object.defineProperty(file, 'size', { value: MAX_TOTAL_BYTES / 4 })
        return file
      })
      fireEvent.drop(window, { dataTransfer: transfer(files.slice(0, 3)) })
      fireEvent.drop(window, { dataTransfer: transfer(files.slice(3)) })
      await screen.findByTestId('attachment-error', undefined, { timeout: 5000 })
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(4)
      expect(screen.getByTestId('attachment-error')).toHaveTextContent(/total limit/)
    })
    it('blocks sending while files are being prepared', async () => {
      const { textarea, onSend } = mount()
      fireEvent.change(textarea, { target: { value: 'draft' } })
      fireEvent.drop(window, { dataTransfer: transfer([new File(['a'], 'pending.txt', { type: 'text/plain' })]) })
      fireEvent.keyDown(textarea, { key: 'Enter' })
      expect(onSend).not.toHaveBeenCalled()
      expect(screen.getByTitle('Send')).toBeDisabled()
      await waitFor(() => expect(screen.getByTitle('Send')).toBeEnabled())
      fireEvent.click(screen.getByTitle('Send'))
      expect(onSend.mock.calls[0][0]).toBe('draft')
      expect(onSend.mock.calls[0][3]).toHaveLength(1)
    })
    it('prevents navigation while disabled and removes listeners on unmount', () => {
      const { unmount } = mount(true)
      const data = transfer([new File(['a'], 'blocked.txt', { type: 'text/plain' })])
      expect(fireEvent.drop(window, { dataTransfer: data })).toBe(false)
      expect(screen.queryByTestId('composer-attachment')).toBeNull()
      unmount()
      expect(fireEvent.drop(window, { dataTransfer: data })).toBe(true)
    })
  })
}

describe('Composer attachments', () => {
  it('accepts up to 32 files and reports the overflow', async () => {
    renderComposer()
    const files = Array.from({ length: MAX_FILES_PER_MESSAGE + 2 }, (_, i) => new File([`body ${i}`], `f${i}.txt`, { type: 'text/plain' }))
    attach(files)
    await waitFor(() =>
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(MAX_FILES_PER_MESSAGE),
    )
    expect(screen.getByTestId('attachment-count').textContent).toBe('32/32')
    expect(screen.getByTestId('attachment-error').textContent).toMatch(/only 32 files/i)
  })

  it('attaches a code file whose browser MIME type is empty', async () => {
    renderComposer()
    // Browsers report "" for many code files; the extension decides the type.
    attach([new File(['print(1)'], 'main.py', { type: '' })])
    await waitFor(() => expect(screen.getByText('main.py')).toBeInTheDocument())
    expect(screen.queryByTestId('attachment-error')).toBeNull()
  })

  it('accepts unknown binary types without interpreting their bytes', async () => {
    const send = renderComposer()
    attach([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' })])
    await waitFor(() => expect(screen.getByText('setup.exe')).toBeInTheDocument())
    expect(screen.queryByTestId('attachment-error')).toBeNull()
    fireEvent.click(screen.getByTitle('Send'))
    expect(send.mock.calls[0][3][0].dataUrl).toBe('data:application/x-msdownload;base64,TVo=')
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
