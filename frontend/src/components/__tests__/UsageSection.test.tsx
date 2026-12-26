import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  adminApi, creditAdminApi, formatDateTime, usageApi,
  type AdminBalance, type AdminUserRow, type WalletSummary,
} from '../../lib/api'
import { ConfirmProvider } from '../../lib/confirm'
import { ToastProvider } from '../../lib/toast'
import { UsageSection } from '../UsageSection'
import { UsageTab } from '../AdminUsage'

const C = 1_000_000
const now = Math.floor(Date.now() / 1000)
const summary: WalletSummary = {
  available: 40 * C, reserved: C, credits_remaining: 2 * C, credits_used: 9 * C,
  five_hour: { limit: 10 * C, used: 7 * C, remaining: 2 * C, reserved: C, next_release_at: now + 3600 },
  images: { limit: 10, remaining: 6, reserved: 1, used: 3 },
  weekly_allowance: 20 * C, weekly_issued: 50 * C, weekly_remaining: 40 * C, allowance_enabled: true,
  period_reset_at: now + 86_400, period_key: '2026-12-21', warning_threshold_pct: 80,
  unlimited: false, guest: false, input_tokens: 450, output_tokens: 300, allowance_consumed_pct: 18,
}
const usage = { summary, grants: [], by_model: [] }

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Account credits', () => {
  it('separates spendable, rolling, issued and image balances, including pending work', async () => {
    vi.spyOn(usageApi, 'mine').mockResolvedValue(usage)
    render(<UsageSection />)
    expect(await screen.findByText('2')).toBeVisible()
    expect(screen.getByText(/40 total credits/)).toBeVisible()
    expect(screen.getByRole('meter', { name: 'Weekly chat credits' })).toHaveAttribute('aria-valuetext', '40 of 50 left')
    expect(screen.getByText(/Next allowance is 20 credits/)).toBeVisible()
    expect(screen.getByRole('meter', { name: 'Rolling 5-hour credits' })).toHaveAttribute('aria-valuetext', '2 of 10 left')
    expect(screen.getByText(`Credits start returning ${formatDateTime(now + 3600)}.`)).toBeVisible()
    expect(screen.getByRole('meter', { name: 'Weekly images' })).toHaveAttribute('aria-valuetext', '6 of 10 left')
    expect(screen.getByText(/1 pending/)).toBeVisible()
  })

  it('keeps a previous grant and its own expiry visible without inventing an issued weekly grant', async () => {
    vi.spyOn(usageApi, 'mine').mockResolvedValue({
      ...usage, summary: { ...summary, weekly_issued: 0, weekly_remaining: 0 },
      grants: [{ id: 99, source: 'monthly_allowance', note: 'monthly allowance', original_amount: 80 * C, remaining: 40 * C, expires_at: now + 5000 }],
    })
    render(<UsageSection />)
    expect(await screen.findByText('Previous allowance')).toBeVisible()
    expect(screen.getByText(`40 credits · expires ${formatDateTime(now + 5000)}`)).toBeVisible()
    expect(screen.queryByText(/monthly/i)).toBeNull()
    expect(screen.queryByRole('meter', { name: 'Weekly chat credits' })).toBeNull()
  })

  it('keeps the image cap visible with unlimited chat', async () => {
    vi.spyOn(usageApi, 'mine').mockResolvedValue({ ...usage, summary: { ...summary, unlimited: true } })
    render(<UsageSection />)
    expect(await screen.findByText('Unlimited')).toBeVisible()
    expect(screen.getAllByRole('meter')).toHaveLength(1)
    expect(screen.getByRole('meter', { name: 'Weekly images' })).toBeVisible()
  })

  it('does not promise a guest recurring credits or images', async () => {
    vi.spyOn(usageApi, 'mine').mockResolvedValue({ ...usage, summary: { ...summary, guest: true, available: 2 * C } })
    render(<UsageSection />)
    expect(await screen.findByText(/one-time trial/)).toBeVisible()
    expect(screen.queryByRole('meter')).toBeNull()
    expect(screen.queryByText(/reset/i)).toBeNull()
  })

  it('updates an open panel at the next rolling release and clears its timer on close', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1000)
    const mine = vi.spyOn(usageApi, 'mine').mockResolvedValueOnce({
      ...usage, summary: { ...summary, five_hour: { ...summary.five_hour, next_release_at: now + 2 } },
    }).mockResolvedValue({ ...usage, summary: { ...summary, credits_remaining: 7 * C } })
    const view = render(<UsageSection />)
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByText('7')).toBeVisible()
    view.unmount()
    await vi.advanceTimersByTimeAsync(100_000)
    expect(mine).toHaveBeenCalledTimes(2)
  })
})

function renderAdmin() {
  const config = { default_weekly_allowance: 50 * C, default_five_hour_allowance: 0, default_weekly_images: 10, warning_threshold_pct: 80 }
  const balance: AdminBalance = { ...summary, user_id: 1, weekly_override: null, five_hour_override: 0, weekly_images_override: null }
  vi.spyOn(creditAdminApi, 'config').mockResolvedValue(config)
  vi.spyOn(creditAdminApi, 'initPreview').mockResolvedValue({ period_key: summary.period_key, accounts: 0, amount_per_account: 50 * C })
  vi.spyOn(creditAdminApi, 'rates').mockResolvedValue([])
  vi.spyOn(creditAdminApi, 'overages').mockResolvedValue([])
  vi.spyOn(creditAdminApi, 'usage').mockResolvedValue([])
  vi.spyOn(creditAdminApi, 'ledger').mockResolvedValue([])
  vi.spyOn(creditAdminApi, 'balance').mockImplementation(async id => ({ ...balance, user_id: id, guest: id === 2 }))
  vi.spyOn(adminApi, 'users').mockResolvedValue([
    { id: 1, name: 'Morgan', email: 'm@example.test', role: 'user' },
    { id: 2, name: 'Visitor', email: 'v@example.test', role: 'guest' },
  ] as AdminUserRow[])
  const save = vi.spyOn(creditAdminApi, 'setConfig').mockResolvedValue(config)
  const override = vi.spyOn(creditAdminApi, 'setAllowance').mockResolvedValue(undefined)
  render(<ToastProvider><ConfirmProvider><UsageTab /></ConfirmProvider></ToastProvider>)
  return { save, override, user: userEvent.setup() }
}

describe('Admin credit limits', () => {
  it('converts decimal chat credits to micro-credits, rejects fractional images and submits whole images', async () => {
    const { save, user } = renderAdmin()
    const images = await screen.findByLabelText('Weekly images')
    const rolling = screen.getByLabelText('Rolling 5-hour credits')
    expect(images).toHaveValue(10)
    await user.clear(rolling)
    await user.type(rolling, '5.25')
    await user.clear(images)
    await user.type(images, '3.5')
    await user.click(screen.getByText('Save settings'))
    expect(save).not.toHaveBeenCalled()
    await user.clear(images)
    await user.type(images, '15')
    await user.click(screen.getByText('Save settings'))
    expect(save).toHaveBeenCalledWith({ default_weekly_allowance: 50 * C, default_five_hour_allowance: 5.25 * C, default_weekly_images: 15, warning_threshold_pct: 80 })
  })

  it('preserves inheritance and explicit zeroes and hides recurring limits for guests', async () => {
    const { override, user } = renderAdmin()
    await user.click(await screen.findByText('Morgan'))
    const weekly = await screen.findByLabelText('Weekly chat override')
    expect(weekly).toHaveValue(null)
    expect(screen.getByLabelText('5-hour override')).toHaveValue(0)
    await user.type(screen.getByLabelText('Weekly image override'), '0')
    await user.click(screen.getByText('Save account limits'))
    expect(override).toHaveBeenCalledWith(1, { weekly_amount: null, five_hour_amount: 0, weekly_images: 0, enabled: true })
    await user.clear(screen.getByLabelText('5-hour override'))
    await user.clear(screen.getByLabelText('Weekly image override'))
    await user.type(weekly, '25.5')
    await user.click(screen.getByLabelText('Enable weekly chat grants'))
    await user.click(screen.getByText('Save account limits'))
    expect(override).toHaveBeenLastCalledWith(1, { weekly_amount: 25.5 * C, five_hour_amount: null, weekly_images: null, enabled: false })
    await user.click(screen.getByText('Visitor'))
    expect(await screen.findByText(/Guest trials/)).toBeVisible()
    expect(screen.queryByLabelText('Weekly chat override')).toBeNull()
  })
})
