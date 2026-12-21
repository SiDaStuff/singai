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

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}, sectionsOpen = true) {
  window.localStorage.setItem('singai:sidebar-sections-open', String(sectionsOpen))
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
  it('starts with chat sections collapsed until the user opens them', () => {
    renderSidebar({}, false)
    expect(screen.getByRole('button', { name: /Recent chats/ })).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('nav[aria-label="Conversations"]')).toHaveAttribute('hidden')
  })

  it('separates archived rows and makes title search and activation keyboard accessible', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    renderSidebar({ onSelect, conversations: [conversations[0], { ...conversations[1], archived: true }] })
    expect(screen.queryByText('Second chat')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'View archived chats' }))
    expect(screen.queryByText('First chat')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show recent chats' }))
    const paletteRequested = vi.fn()
    window.addEventListener('sing:open-command-palette', paletteRequested, { once: true })
    await user.keyboard('{Control>}k{/Control}')
    expect(paletteRequested).toHaveBeenCalledOnce()
    const search = screen.getByLabelText('Search conversations')
    await user.type(search, 'first')
    await user.click(screen.getByRole('button', { name: 'First chat' }))
    expect(onSelect).toHaveBeenCalledWith(1)
  })

  it('delegates a rename to onRenamed with the confirmed title', async () => {
    const onRenamed = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderSidebar({ onRenamed })

    await waitFor(() => screen.getByText('First chat'))
    await user.click(screen.getByRole('button', { name: 'Actions for First chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }))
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
    await user.click(screen.getByRole('button', { name: 'Actions for First chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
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
    await userEvent.setup().click(screen.getByRole('button', { name: 'Actions for First chat' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin chat' }))
    expect(onPin).toHaveBeenCalledWith(1, true)

    fireEvent.click(screen.getByRole('button', { name: 'Actions for First chat' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive chat' }))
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
