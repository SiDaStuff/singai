import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EndpointsTab } from '../AdminEndpoints'

const { adminApi, toastSuccess, toastError } = vi.hoisted(() => ({
  adminApi: {
    endpoints: vi.fn(),
    createEndpoint: vi.fn(),
    updateEndpoint: vi.fn(),
    deleteEndpoint: vi.fn(),
    testEndpoint: vi.fn(),
    providerKeys: vi.fn(),
    addProviderKey: vi.fn(),
    deleteProviderKey: vi.fn(),
    setProviderKeyPriority: vi.fn(),
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../lib/api', () => ({ adminApi }))
vi.mock('../../lib/toast', () => ({ useToast: () => ({ success: toastSuccess, error: toastError }) }))
vi.mock('../../lib/confirm', () => ({ useConfirm: () => vi.fn().mockResolvedValue(false) }))

describe('endpoint protocol selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    adminApi.endpoints.mockResolvedValue([])
    adminApi.createEndpoint.mockResolvedValue({ name: 'responses-test' })
    adminApi.updateEndpoint.mockResolvedValue({ name: 'responses-test' })
  })

  it('lets a new endpoint select and save the Responses API protocol', async () => {
    render(<EndpointsTab />)
    await screen.findByText('No endpoints configured.')
    fireEvent.click(screen.getByRole('button', { name: 'New endpoint' }))

    fireEvent.change(screen.getByPlaceholderText('my-endpoint'), { target: { value: 'responses-test' } })
    fireEvent.change(screen.getByPlaceholderText('https://api.example.com/v1'), { target: { value: 'https://api.example.test/v1' } })
    expect(screen.getByText(/POST https:\/\/api\.example\.test\/v1\/images\/generations/)).toBeInTheDocument()
    expect(screen.getByText(/POST https:\/\/api\.example\.test\/v1\/images\/edits/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Chat API protocol'), { target: { value: 'responses' } })
    expect(screen.getByText(/event stream at \/responses/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save endpoint' }))
    await waitFor(() => expect(adminApi.createEndpoint).toHaveBeenCalledWith(expect.objectContaining({
      name: 'responses-test',
      chat_protocol: 'responses',
    })))
  })

  it('shows the saved protocol for configured endpoints', async () => {
    adminApi.endpoints.mockResolvedValue([{
      name: 'my-api', label: 'My API', base_url: 'https://api.example.test/v1',
      default_model: 'model', timeout_seconds: 120, retry_count: 2, enabled: true,
      sort_order: 1, notes: '', extra_headers: '', operation_paths: '', chat_protocol: 'responses',
      api_key_configured: true, configured: true, extra_key_count: 0,
    }])
    render(<EndpointsTab />)
    expect(await screen.findByText('Responses')).toBeInTheDocument()
  })
})
