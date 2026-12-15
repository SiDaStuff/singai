import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { Sidebar } from '../Sidebar'

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { email: 'me@test.dev', role: 'user' }, logout: vi.fn() }),
}))

const conversations = [
  { id: 1, title: 'First chat', created_at: 1, updated_at: 1 },
  { id: 2, title: 'Second chat', created_at: 2, updated_at: 2 },
]

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <Sidebar
            open
            onClose={() => {}}
            conversations={overrides.conversations ?? conversations}
            activeId={1}
            onSelect={overrides.onSelect ?? (() => {})}
            onNew={() => {}}
          onDeleted={overrides.onDeleted ?? (() => {})}
          onRenamed={overrides.onRenamed ?? (() => {})}
          onPin={overrides.onPin ?? (() => {})}
          onArchive={overrides.onArchive ?? (() => {})}
          onOpenSettings={() => {}}
        />
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>,
  )
}

beforeEach(() => vi.clearAllMocks())

describe('Sidebar conversation mutations', () => {
  it('separates archived rows and makes title search and activation keyboard accessible', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    renderSidebar({ onSelect, conversations: [conversations[0], { ...conversations[1], archived: true }] })
    expect(screen.queryByText('Second chat')).toBeNull()
    await user.click(screen.getByText('View archive'))
    expect(screen.queryByText('First chat')).toBeNull()
    await user.keyboard('{Control>}k{/Control}')
    expect(screen.getByLabelText('Search conversations')).toHaveFocus()
    await user.keyboard(' first {Tab}{Tab}{Tab}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(1)
  })

  it('delegates a rename to onRenamed with the confirmed title', async () => {
    const onRenamed = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderSidebar({ onRenamed })

    await waitFor(() => screen.getByText('First chat'))
    const renameButtons = screen.getAllByTitle('Rename')
    await user.click(renameButtons[0])
    const input = screen.getByDisplayValue('First chat')
    await user.clear(input)
    await user.type(input, 'Renamed chat')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(1, 'Renamed chat'))
    // Edit mode exits (the inline rename input is gone).
    expect(screen.queryByDisplayValue('Renamed chat')).not.toBeInTheDocument()
  })

  it('delegates a confirmed delete to onDeleted and surfaces its failure', async () => {
    const onDeleted = vi.fn().mockRejectedValue(new Error('server error'))
    const user = userEvent.setup()
    renderSidebar({ onDeleted })

    await waitFor(() => screen.getByText('First chat'))
    const deleteButtons = screen.getAllByTitle('Delete')
    await user.click(deleteButtons[0])
    // Confirm via the custom modal popup.
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(1))
    // The parent's rejection is surfaced as an error toast.
    expect(await screen.findByText('server error')).toBeInTheDocument()
  })

  it('delegates pin + archive to onPin/onArchive', async () => {
    const onPin = vi.fn()
    const onArchive = vi.fn()
    renderSidebar({ onPin, onArchive })

    await waitFor(() => screen.getByText('First chat'))
    // The action buttons are only revealed on hover (opacity); fireEvent bypasses
    // the pointer-events visibility guard to assert the delegation logic.
    screen.getAllByTitle('Pin')[0] && fireEvent.click(screen.getAllByTitle('Pin')[0])
    expect(onPin).toHaveBeenCalledWith(1, true)

    fireEvent.click(screen.getAllByTitle('Archive')[0])
    expect(onArchive).toHaveBeenCalledWith(1, true)
  })
})
describe('Sidebar account popup', () => {
  it('opens the account popup from the username and exposes sign out there', async () => {
    const user = userEvent.setup()
    renderSidebar()

    // The account button shows the user's identity (not a bare email-only label).
    const accountButton = screen.getByRole('button', { name: /me@test\.dev/ })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(accountButton)
    const menu = await screen.findByRole('menu')
    // Sign out lives INSIDE the popup, not on the sidebar itself.
    expect(within(menu).getByRole('menuitem', { name: /Sign out/i })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: /Settings/i })).toBeInTheDocument()

    // Clicking the account button again closes it.
    await user.click(accountButton)
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  })
})
