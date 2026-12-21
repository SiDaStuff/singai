import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthShell as WebAuthShell } from '../AuthShell'
import { AuthShell as WorkspaceAuthShell } from '../../../../workspace/src/components/AuthShell'
import { Sidebar as WebSidebar } from '../Sidebar'
import { Sidebar as WorkspaceSidebar } from '../../../../workspace/src/components/Sidebar'
import { CameraCaptureModal as WebCamera } from '../CameraCaptureModal'
import { CameraCaptureModal as WorkspaceCamera } from '../../../../workspace/src/components/CameraCaptureModal'
import { ThemeProvider as WebTheme } from '../../lib/theme'
import { ThemeProvider as WorkspaceTheme } from '../../../../workspace/src/lib/theme'
import { ToastProvider as WebToast } from '../../lib/toast'
import { ToastProvider as WorkspaceToast } from '../../../../workspace/src/lib/toast'
import { ConfirmProvider as WebConfirm } from '../../lib/confirm'
import { ConfirmProvider as WorkspaceConfirm } from '../../../../workspace/src/lib/confirm'

vi.mock('../../lib/auth', () => ({ useAuth: () => ({ user: { email: 'fixture@test.dev', role: 'user' }, logout: vi.fn() }) }))
vi.mock('../../../../workspace/src/lib/auth', () => ({ useAuth: () => ({ user: { email: 'fixture@test.dev', role: 'user' }, logout: vi.fn() }) }))

beforeEach(() => localStorage.clear())
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

for (const [name, AuthShell, Sidebar, Camera, Theme, Toast, Confirm] of [
  ['web', WebAuthShell, WebSidebar, WebCamera, WebTheme, WebToast, WebConfirm],
  ['workspace', WorkspaceAuthShell, WorkspaceSidebar, WorkspaceCamera, WorkspaceTheme, WorkspaceToast, WorkspaceConfirm],
] as const) {
  describe(`${name} shared controls`, () => {
    it('offers a working theme toggle on sign-in pages and keeps legal links in-app', () => {
      localStorage.setItem('sing-ai-theme', 'light')
      render(<Theme><Toast><AuthShell title="Sign in" subtitle="Welcome" footer={null}>Form</AuthShell></Toast></Theme>)
      fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }))
      expect(localStorage.getItem('sing-ai-theme')).toBe('dark')
      expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '#/terms')
      expect(screen.getByRole('link', { name: 'Terms' })).not.toHaveAttribute('target')
    })

    it('keeps support and appearance controls in the sidebar without adding project tools', () => {
      localStorage.setItem('sing-ai-theme', 'light')
      render(<Theme><Toast><Confirm><Sidebar open onClose={() => {}} conversations={[]} activeId={null} onSelect={() => {}} onNew={() => {}} onDeleted={() => {}} onRenamed={() => {}} onOpenSettings={() => {}} /></Confirm></Toast></Theme>)
      expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '#/support')
      fireEvent.click(screen.getByRole('button', { name: /fixture@test.dev/ }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Dark' }))
      expect(localStorage.getItem('sing-ai-theme')).toBe('dark')
      expect(screen.queryByRole('button', { name: 'Project files' })).not.toBeInTheDocument()
    })

    it('keeps the camera overlay scrollable and its controls touch-accessible', async () => {
      const stop = vi.fn()
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) } })
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
      const { unmount } = render(<Camera open onClose={() => {}} onCapture={() => {}} />)
      const preview = screen.getByTestId('camera-preview') as HTMLVideoElement
      await waitFor(() => expect(preview.srcObject).toBeTruthy())
      expect(screen.getByTestId('camera-modal')).toHaveClass('safe-overlay', 'overflow-y-auto')
      expect(screen.getByRole('button', { name: 'Switch camera' })).toHaveClass('min-h-12', 'min-w-12')
      expect(screen.getByRole('button', { name: 'Close camera' })).toHaveClass('min-h-12', 'min-w-12')
      unmount()
      expect(stop).toHaveBeenCalledOnce()
    })
  })
}

it('preserves the Workspace-only project explorer action', () => {
  const onOpenProject = vi.fn()
  render(<WorkspaceTheme><WorkspaceToast><WorkspaceConfirm><WorkspaceSidebar open onClose={() => {}} conversations={[]} activeId={null} onSelect={() => {}} onNew={() => {}} onDeleted={() => {}} onRenamed={() => {}} onOpenSettings={() => {}} onOpenProject={onOpenProject} /></WorkspaceConfirm></WorkspaceToast></WorkspaceTheme>)
  fireEvent.click(screen.getByRole('button', { name: 'Project files' }))
  expect(onOpenProject).toHaveBeenCalledOnce()
})
