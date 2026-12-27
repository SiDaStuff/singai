// HtmlPreviewModal: isolated preview popup for an HTML document. Confirms the
// iframe supports normal pages without granting access to the app origin.
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ThemeProvider } from '../../lib/theme'
import { HtmlPreviewModal } from '../HtmlPreviewModal'

vi.mock('../Markdown', () => ({
  Markdown: ({ content }: { content: string }) => <h1>{content.replace(/^#\s*/, '')}</h1>,
}))

const channel = vi.hoisted(() => ({ postMessage: vi.fn(), close: vi.fn(), ready: () => {} }))
vi.mock('../../lib/sandbox', () => ({
  sandboxUrl: () => '/sandbox/index.html',
  connectSandbox: (_frame: HTMLIFrameElement, receive: (data: unknown) => void) => {
    channel.ready = () => receive('ready')
    return channel
  },
}))
function delivered(frame: HTMLIFrameElement | null): string {
  expect(frame?.getAttribute('src')).toBe('/sandbox/index.html')
  expect(frame?.hasAttribute('srcdoc')).toBe(false)
  fireEvent.load(frame!)
  channel.ready()
  return channel.postMessage.mock.lastCall?.[0].html
}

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
    expect(delivered(iframe)).toContain('<h1>Hi</h1>')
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
    const srcdoc = delivered(container.querySelector('iframe'))
    // The shim is installed before the page's own script.
    const shimAt = srcdoc.indexOf('install(\'localStorage\')')
    const pageScriptAt = srcdoc.indexOf("localStorage.setItem('a','b')")
    expect(shimAt).toBeGreaterThan(-1)
    expect(pageScriptAt).toBeGreaterThan(shimAt)
  })

  it.each(['txt', 'py', 'json', 'css', 'js'])('shows %s as the original, inert source', kind => {
    const content = '\n\t<script>alert(1)</script>\r\n  { "x": 12345678901234567890 }\n\n'
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name={`notes.${kind}`} kind={kind} content={content} onClose={vi.fn()} />
      </ThemeProvider>,
    )
    expect(container.querySelector('iframe, script')).toBeNull()
    expect(screen.getByTestId('artifact-source').textContent).toBe(content)
    expect(screen.getByText('5 lines')).toBeInTheDocument()
  })

  it('keeps every line through source, copy, a file update and preview', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      const content = '\r\n' + '\t<!-- a < b -->  \r\n'.repeat(12000) + '<script src="./x.js"></script>\r\n\n'
      const view = (value: string) => <ThemeProvider>
        <HtmlPreviewModal name="page.html" kind="html" content={value} onClose={vi.fn()}
          assets={[{ name: 'x.js', kind: 'js', content: 'window.x = 42' }]} />
      </ThemeProvider>
      const { container, rerender } = render(view(content))
      expect(delivered(container.querySelector('iframe'))).toContain('data:text/javascript')
      fireEvent.click(screen.getByRole('button', { name: 'Source' }))
      expect(screen.getByTestId('artifact-source').textContent).toBe(content)
      expect(container.querySelector('iframe')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Copy source' }))
      await screen.findByText('Copied')
      expect(writeText).toHaveBeenCalledWith(content)
      rerender(view(content + '<p>Last edit</p>\n'))
      expect(screen.getByTestId('artifact-source').textContent).toBe(content + '<p>Last edit</p>\n')
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(delivered(container.querySelector('iframe'))).toContain('Last edit')
    } finally {
      if (old) Object.defineProperty(navigator, 'clipboard', old)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('renders Markdown artifacts with the app Markdown renderer', async () => {
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name="notes.md" kind="md" content="# Artifact notes" onClose={vi.fn()} />
      </ThemeProvider>,
    )
    expect(await screen.findByRole('heading', { name: 'Artifact notes' })).toBeInTheDocument()
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('runs JavaScript only inside the isolated preview iframe', () => {
    const { container } = render(
      <ThemeProvider>
        <HtmlPreviewModal name="demo.js" kind="js" content="console.log('hello')" onClose={vi.fn()} />
      </ThemeProvider>,
    )
    expect(container.querySelector('iframe')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /run/i }))
    const iframe = container.querySelector('iframe')
    const srcdoc = delivered(iframe)
    expect(iframe?.getAttribute('sandbox')).toContain('allow-scripts')
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(srcdoc).toContain("connect-src 'none'")
    expect(srcdoc).toContain("console.log('hello')")
  })
})
