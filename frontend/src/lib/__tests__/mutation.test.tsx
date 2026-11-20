import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { ToastProvider } from '../toast'
import { useMutation, errorMessage } from '../mutation'
import { ApiError } from '../api'

/** A small component that exposes useMutation for behavior tests. */
function Harness({
  fn,
  onResult,
  successMessage,
}: {
  fn: (n: number) => Promise<string>
  onResult?: (data: string) => void
  successMessage?: string | false
}) {
  const [count, setCount] = useState(0)
  const [run, pending] = useMutation(fn, { successMessage, onSuccess: onResult })
  return (
    <div>
      <output data-testid="pending">{pending ? 'PENDING' : 'IDLE'}</output>
      <button onClick={() => void run(count)}>Run</button>
      <button onClick={() => setCount((c) => c + 1)}>Bump</button>
    </div>
  )
}

function renderHarness(props: Parameters<typeof Harness>[0]) {
  return render(
    <ToastProvider>
      <Harness {...props} />
    </ToastProvider>,
  )
}

describe('useMutation lifecycle', () => {
  it('shows pending while running, then success toast and calls onSuccess', async () => {
    let resolve!: (v: string) => void
    const cb = vi.fn().mockImplementation(() => new Promise<string>((r) => { resolve = r }))
    const result = vi.fn()
    const user = userEvent.setup()
    renderHarness({ fn: cb, onResult: result, successMessage: 'Saved' })

    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(screen.getByTestId('pending').textContent).toBe('PENDING')

    await act(async () => resolve('ok'))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(screen.getByTestId('pending').textContent).toBe('IDLE')
    expect(result).toHaveBeenCalledWith('ok', expect.any(Array))
  })

  it('shows an error toast and resets pending on a failed mutation', async () => {
    let reject!: (e: Error) => void
    const cb = vi
      .fn()
      .mockImplementation(() => new Promise<string>((_, rj) => { reject = rj }))
    const user = userEvent.setup()
    renderHarness({ fn: cb })

    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(screen.getByTestId('pending').textContent).toBe('PENDING')

    await act(async () => reject(new ApiError(400, 'bad_request', 'Invalid something')))
    expect(await screen.findByText('Invalid something')).toBeInTheDocument()
    expect(screen.getByTestId('pending').textContent).toBe('IDLE')
  })

  it('displays the safe message on a network failure', async () => {
    const cb = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const user = userEvent.setup()
    renderHarness({ fn: cb })

    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(await screen.findByText('Failed to fetch')).toBeInTheDocument()
    expect(screen.getByTestId('pending').textContent).toBe('IDLE')
  })

  it('prevents duplicate submissions while running', async () => {
    let resolve!: (v: string) => void
    const cb = vi.fn().mockImplementation(
      () => new Promise<string>((r) => { resolve = r }),
    )
    const user = userEvent.setup()
    renderHarness({ fn: cb, successMessage: 'Done' })

    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(cb).toHaveBeenCalledTimes(1)

    await act(async () => resolve('ok'))
    expect(screen.getByTestId('pending').textContent).toBe('IDLE')
  })

  it('resets the loading flag via finally even when onSuccess throws', async () => {
    const cb = vi.fn().mockResolvedValue('ok')
    const boom = vi.fn(() => {
      throw new Error('onSuccess boom')
    })
    const user = userEvent.setup()
    // Suppress the generic success toast; use a specific message.
    renderHarness({ fn: cb, onResult: boom, successMessage: 'Done' })

    await user.click(screen.getByRole('button', { name: 'Run' }))
    // onSuccess throws inside the hook; pending must still reset.
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('IDLE'))
  })

  it('surfaces server-provided messages from ApiError', () => {
    expect(errorMessage(new ApiError(500, 'internal_error', 'Internal server error'))).toBe('Internal server error')
    expect(errorMessage('raw')).toBe('raw')
    expect(errorMessage(undefined)).toBe('undefined')
  })
})