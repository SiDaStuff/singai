import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { Composer } from '../Composer'

/**
 * Storage policy (Part 2 / Part 9 #5, #6):
 *  - Attachments live only in React (in-memory) state while composing;
 *  - they are never written to localStorage / sessionStorage / IndexedDB;
 *  - no persistent object URLs are created (the flow uses FileReader data URLs,
 *    which do not need revocation), and the pending state is cleared on send.
 */

describe('Composer ephemeral attachment handling', () => {
  let localStorageSetSpy: ReturnType<typeof vi.spyOn>
  let sessionSetSpy: ReturnType<typeof vi.spyOn>
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    localStorageSetSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    sessionSetSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  })

  it('never writes file data to persistent browser storage', async () => {
    const onSend = vi.fn()
    const models = [{ id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text', 'image'] }]
    render(<Composer models={models} model="auto" onModelChange={() => {}} onSend={onSend} onStop={() => {}} streaming={false} limits={null} />)

    // Attach a small text file via a change event on the hidden input (jsdom allows
    // this without pointer visibility checks).
    const file = new File(['hello,world'], 'data.csv', { type: 'text/csv' })
    const hiddenInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    expect(hiddenInput).toBeTruthy()
    fireEvent.change(hiddenInput, { target: { files: [file] } })

    // The attachment shows as a pending chip (no storage writes).
    await waitFor(() => expect(screen.getByText('data.csv')).toBeTruthy())
    expect(localStorageSetSpy).not.toHaveBeenCalled()
    expect(sessionSetSpy).not.toHaveBeenCalled()
    // No object URLs are created (data-URL path is used instead).
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled()

    // Submit clears the pending attachment from state.
    fireEvent.click(screen.getByTitle('Send'))
    await waitFor(() => expect(screen.queryByText('data.csv')).toBeNull())
    // And still nothing persisted.
    expect(localStorageSetSpy).not.toHaveBeenCalled()
  })
})