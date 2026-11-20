// HtmlPreviewModal: isolated preview popup for an HTML document. Confirms the
// iframe supports normal pages without granting access to the app origin.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ThemeProvider } from '../../lib/theme'
import { HtmlPreviewModal } from '../HtmlPreviewModal'

describe('HtmlPreviewModal', () => {
  it('renders a complete HTML document in a full-size isolated iframe', () => {
    const onClose = vi.fn()
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name="page.html" kind="html" content="<h1>Hi</h1>" onClose={onClose} />
      </ThemeProvider>,
    )
    const iframe = container.querySelector('iframe')
    expect(iframe).not.toBeNull()
    // Scripts can power ordinary pages, but the frame has an opaque origin:
    // agent HTML cannot access the app DOM, storage, or cookies.
    const sandbox = iframe?.getAttribute('sandbox') ?? ''
    expect(sandbox).toContain('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')
    expect(iframe?.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(iframe?.getAttribute('srcDoc')).toContain('<h1>Hi</h1>')
    // Full-size: the frame fills the dialog instead of a small fixed box.
    expect(iframe?.className).toContain('h-full')
    expect(iframe?.className).toContain('w-full')
    expect(screen.getByRole('button', { name: /close preview/i })).toBeInTheDocument()
  })

  it('injects storage shims so ordinary pages do not die on opaque-origin storage', () => {
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name="page.html" kind="html" content="<html><head><title>t</title></head><body><script>localStorage.setItem('a','b')</script></body></html>" onClose={vi.fn()} />
      </ThemeProvider>,
    )
    const srcdoc = container.querySelector('iframe')?.getAttribute('srcDoc') ?? ''
    // The shim is installed before the page's own script.
    const shimAt = srcdoc.indexOf('install(\'localStorage\')')
    const pageScriptAt = srcdoc.indexOf("localStorage.setItem('a','b')")
    expect(shimAt).toBeGreaterThan(-1)
    expect(pageScriptAt).toBeGreaterThan(shimAt)
  })

  it('escapes a non-HTML (text) document so nothing executes', () => {
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name="notes.txt" kind="text" content="<script>alert(1)</script>" onClose={vi.fn()} />
      </ThemeProvider>,
    )
    const iframe = container.querySelector('iframe')
    const srcdoc = iframe?.getAttribute('srcDoc') ?? ''
    // The script tag is escaped, never rendered as live HTML.
    expect(srcdoc).not.toContain('<script>')
    expect(srcdoc).toContain('&lt;script&gt;')
  })
})