import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ReturnNudge } from '../ReturnNudge'
import { DEFAULT_CHAT_UI, setChatUi } from '../../lib/chatUi'
const stores = vi.hoisted(() => ({ conversations: vi.fn(), plan: vi.fn() }))
vi.mock('../../lib/storage/conversations', () => ({ listConversations: stores.conversations }))
vi.mock('../../lib/storage/taskPlans', () => ({ latestPlan: stores.plan }))

beforeEach(() => {
  localStorage.clear()
  setChatUi(DEFAULT_CHAT_UI)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 15, 9))
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  stores.conversations.mockReset().mockResolvedValue([{ id: 'chat', title: 'Trip plan', archived: false }])
  stores.plan.mockReset().mockResolvedValue({ status: 'active', tasks: [{ status: 'completed' }, { status: 'ready' }] })
  localStorage.setItem('singai:lastseen:7', String(Date.now() - 60 * 60_000))
})
afterEach(() => { setChatUi(DEFAULT_CHAT_UI); vi.useRealTimers(); vi.restoreAllMocks() })

describe('return nudges', () => {
  it('offers actual unfinished work and continues only after the user chooses it', async () => {
    const onContinue = vi.fn()
    render(<ReturnNudge accountId="7" busy={false} onContinue={onContinue} />)
    expect(await screen.findByLabelText('Continue unfinished work')).toHaveTextContent('1 task remaining')
    expect(stores.conversations).toHaveBeenCalledWith('7')
    expect(stores.plan).toHaveBeenCalledWith('7', 'chat')
    expect(onContinue).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledWith('chat')
    expect(screen.queryByLabelText('Continue unfinished work')).toBeNull()
  })
  it('dismisses suggestions and does not show another one on the same day', async () => {
    const first = render(<ReturnNudge accountId="7" busy={false} onContinue={vi.fn()} />)
    await screen.findByLabelText('Continue unfinished work')
    fireEvent.click(screen.getByLabelText('Dismiss continue suggestion'))
    first.unmount()
    render(<ReturnNudge accountId="7" busy={false} onContinue={vi.fn()} />)
    await act(async () => {})
    expect(screen.queryByLabelText('Continue unfinished work')).toBeNull()
  })
  it('stays quiet for new accounts, busy chats, disabled nudges, and completed plans', async () => {
    const view = render(<ReturnNudge accountId="other-account" busy={false} onContinue={vi.fn()} />)
    await act(async () => {})
    expect(stores.conversations).not.toHaveBeenCalled()
    view.rerender(<ReturnNudge accountId="7" busy onContinue={vi.fn()} />)
    await act(async () => {})
    expect(stores.conversations).not.toHaveBeenCalled()
    act(() => setChatUi({ continuationNudges: false }))
    view.rerender(<ReturnNudge accountId="7" busy={false} onContinue={vi.fn()} />)
    await act(async () => {})
    expect(stores.conversations).not.toHaveBeenCalled()
    stores.plan.mockResolvedValue({ status: 'completed', tasks: [{ status: 'completed' }] })
    act(() => setChatUi({ continuationNudges: true }))
    await waitFor(() => expect(stores.plan).toHaveBeenCalled())
    expect(screen.queryByLabelText('Continue unfinished work')).toBeNull()
  })
})
