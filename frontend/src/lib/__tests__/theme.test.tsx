import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as web from '../theme'
import * as workspace from '../../../../workspace/src/lib/theme'

beforeEach(() => {
  localStorage.clear()
  document.documentElement.classList.remove('dark')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.classList.remove('dark')
})

for (const [name, theme] of [['web', web], ['workspace', workspace]] as const) {
  describe(`${name} theme preferences`, () => {
    function Controls() {
      const { mode, theme: resolved, setMode, toggle } = theme.useTheme()
      return <>
        <output>{mode}:{resolved}</output>
        <button onClick={() => setMode('dark')}>Dark</button>
        <button onClick={toggle}>Toggle</button>
      </>
    }

    function media(legacy = false) {
      const mq = {
        matches: false,
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
        addListener: vi.fn(), removeListener: vi.fn(),
      }
      if (legacy) Object.assign(mq, { addEventListener: undefined, removeEventListener: undefined })
      vi.stubGlobal('matchMedia', vi.fn(() => mq))
      return mq
    }
    const mount = () => render(<theme.ThemeProvider><Controls /></theme.ThemeProvider>)

    it('follows system changes with one modern listener and cleans it up', () => {
      const mq = media()
      const { unmount } = mount()
      expect(screen.getByText('system:light')).toBeInTheDocument()
      expect(mq.addEventListener).toHaveBeenCalledOnce()
      expect(mq.addListener).not.toHaveBeenCalled()
      const listener = mq.addEventListener.mock.calls[0][1]
      act(() => { mq.matches = true; listener() })
      expect(screen.getByText('system:dark')).toBeInTheDocument()
      expect(document.documentElement).toHaveClass('dark')
      unmount()
      expect(mq.removeEventListener).toHaveBeenCalledWith('change', listener)
      expect(mq.removeListener).not.toHaveBeenCalled()
    })

    it('uses the legacy listener only when the modern API is absent', () => {
      const mq = media(true)
      const { unmount } = mount()
      expect(mq.addListener).toHaveBeenCalledOnce()
      const listener = mq.addListener.mock.calls[0][0]
      act(() => { mq.matches = true; listener() })
      expect(screen.getByText('system:dark')).toBeInTheDocument()
      unmount()
      expect(mq.removeListener).toHaveBeenCalledWith(listener)
    })

    it('persists an explicit choice, stops following the OS, and toggles it', () => {
      const mq = media()
      mount()
      fireEvent.click(screen.getByText('Dark'))
      expect(screen.getByText('dark:dark')).toBeInTheDocument()
      expect(localStorage.getItem('sing-ai-theme')).toBe('dark')
      expect(mq.removeEventListener).toHaveBeenCalledOnce()
      fireEvent.click(screen.getByText('Toggle'))
      expect(screen.getByText('light:light')).toBeInTheDocument()
      expect(localStorage.getItem('sing-ai-theme')).toBe('light')
    })

    it('still renders and toggles when browser storage is blocked', () => {
      media()
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
      mount()
      expect(screen.getByText('system:light')).toBeInTheDocument()
      fireEvent.click(screen.getByText('Toggle'))
      expect(screen.getByText('dark:dark')).toBeInTheDocument()
    })
  })
}
