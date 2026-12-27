import { it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastProvider } from '../../lib/toast'
import { adminApi } from '../../lib/api'
import { DownloadsAdmin } from '../AdminDownloads'

vi.mock('../../lib/api', () => ({ adminApi: { getReleases: vi.fn(), setReleases: vi.fn() } }))

it('persists hidden platforms and keeps new platforms eligible for automatic release links', async () => {
  const user = userEvent.setup()
  const windows = {
    platform: 'windows', enabled: true, version: '0.1.4', label: 'Windows',
    url: 'https://example.org/setup.exe', note: '', architectures: [],
  }
  vi.mocked(adminApi.getReleases).mockResolvedValue({ latest_version: '0.1.4', notes: '', platforms: [windows] })
  vi.mocked(adminApi.setReleases).mockImplementation(async (config) => config)
  render(<ToastProvider><DownloadsAdmin /></ToastProvider>)
  await screen.findByDisplayValue(windows.url)
  await user.click(screen.getByRole('checkbox', { name: 'Windows' }))
  await user.click(screen.getByRole('button', { name: 'Save downloads' }))
  expect(adminApi.setReleases).toHaveBeenCalledWith({
    latest_version: '0.1.4', notes: '', platforms: [{ ...windows, enabled: false }],
  })
  expect(screen.getByRole('checkbox', { name: 'Windows' })).not.toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'macOS' })).toBeChecked()
})
