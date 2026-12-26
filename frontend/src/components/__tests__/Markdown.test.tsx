import { markdownBlocks } from '../../lib/markdownBlocks'
import { beforeAll, describe, it, expect } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Markdown } from '../Markdown'
import { MarkdownImpl as WorkspaceMarkdown } from '../../../../workspace/src/components/MarkdownImpl'
import { ThemeProvider } from '../../lib/theme'

// Markdown is a lazy wrapper around MarkdownImpl (the heavy react-markdown +
// KaTeX pipeline). Preload the lazy chunk once so tests render it synchronously
// instead of racing the dynamic import — important under parallel jsdom workers
// where the default waitFor timeout can be flaky.
beforeAll(async () => {
  await import('../MarkdownImpl')
})

function renderMd(content: string) {
  return render(
    <ThemeProvider>
      <Markdown content={content} />
    </ThemeProvider>,
  )
}

describe('Markdown', () => {
  for (const [label, Renderer] of [['web', Markdown], ['workspace', WorkspaceMarkdown]] as const) {
    it(`${label} preserves table semantics and alignment in a keyboard-scrollable region`, async () => {
      render(<Renderer content={'| Feature | Result |\n| :--- | ---: |\n| **Media** | `123` |'} />)
      const table = await screen.findByRole('table')
      const region = screen.getByRole('region', { name: 'Table (scroll horizontally)' })
      expect(region).toHaveAttribute('tabindex', '0')
      expect(region).toHaveClass('md-table-scroll')
      expect(region).toContainElement(table)
      expect(screen.getAllByRole('columnheader')).toHaveLength(2)
      expect(screen.getByText('Media').tagName).toBe('STRONG')
      expect(screen.getByRole('cell', { name: '123' })).toHaveStyle({ textAlign: 'right' })
    })

    it(`${label} summarizes and collapses long provider tables`, async () => {
      const rows = Array.from({ length: 9 }, (_, index) => `| Provider ${index + 1} | free |`).join('\n')
      render(<Renderer content={`| Provider | Limit |\n| --- | --- |\n${rows}`} />)
      expect(await screen.findByText('9 providers found')).toBeInTheDocument()
      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('Show table'))
      expect(await screen.findByRole('table')).toBeInTheDocument()
    })
  }

  it('renders paragraphs and bold text', async () => {
    renderMd('Hello **world**.\n\nSecond paragraph.')
    // MarkdownImpl is lazy: wait for the rendered text before asserting.
    await waitFor(() => expect(screen.getByText('world')).toBeInTheDocument())
    const bold = screen.getByText('world')
    expect(bold.tagName).toBe('STRONG')
    expect(screen.getByText('Second paragraph.')).toBeInTheDocument()
    // The sentence is split across inline nodes; match on a fragment.
    expect(screen.getByText(/Second paragraph/)).toBeInTheDocument()
  })

  it('renders fenced code blocks with a Copy button', async () => {
    renderMd('```rust\nfn main() {}\n```')
    // The lazy SyntaxBlock loads async; the copy header is rendered immediately.
    const copyButton = await screen.findByRole('button', { name: /copy/i })
    expect(copyButton).toBeInTheDocument()
    expect(screen.getByText('rust')).toBeInTheDocument()
    // The code text should appear once the lazy chunk loads.
    await waitFor(() => expect(screen.getByText(/fn main/)).toBeInTheDocument())
  })

  it('renders a link', () => {
    renderMd('Visit [Sing](https://sing.dev) today')
    const link = screen.getByRole('link', { name: 'Sing' })
    expect(link).toHaveAttribute('href', 'https://sing.dev')
  })

  it('renders inline math with $...$ into KaTeX', () => {
    const { container } = renderMd('The energy is $E = mc^2$ here.')
    const katex = container.querySelector('.katex')
    expect(katex).toBeTruthy()
    // The raw LaTeX is gone — it is now rendered math.
    expect(container.textContent).not.toContain('$E = mc^2$')
  })

  it('renders display math in \\[...\\] blocks', () => {
    const { container } = renderMd(
      'Attention formula:\n\n\\[\n\\text{Attention}(Q,K,V)=\\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d}}\\right)V\n\\]',
    )
    // KaTeX renders display math inside a .katex-display wrapper.
    expect(container.querySelector('.katex-display')).toBeTruthy()
    const katex = container.querySelector('.katex')
    expect(katex).toBeTruthy()
  })

  it('renders display math with $$...$$ on their own lines', () => {
    const { container } = renderMd('$$\n\\int_0^1 x^2\\,dx = \\tfrac{1}{3}\n$$')
    expect(container.querySelector('.katex-display')).toBeTruthy()
  })

  it('keeps fenced HTML as source code (never executed as page HTML)', async () => {
    const { container } = renderMd('```html\n<div class="x" onclick="alert(1)">hi &amp; bye</div>\n```')
    await waitFor(() => expect(screen.getByText(/fn main|div|onclick|alert/)).toBeTruthy())
    // The output must NOT contain an active <div> from the model.
    expect(container.querySelector('div[class="x"]')).toBeNull()
    // The raw source is present, verbatim.
    expect(container.textContent).toContain('onclick="alert(1)"')
    expect(container.textContent).toContain('&amp;')
  })

  it('presents an unfenced HTML document as escaped code, not active HTML', () => {
    const { container, rerender } = renderMd('<!doctype html>\n<html><head><title>Page</title></head><body><p>Hey</p></body></html>')
    expect(container.querySelector('title')).toBeNull() // not a live <title>
    expect(rerender).toBeTruthy()
    expect(container.textContent).toContain('<title>Page</title>')
  })

  it('does not mangle an unclosed fenced block mid-stream', async () => {
    const partial = 'Here is the app:\n\n```html\n<div class="a">\n  <p>hi</p>\n  <script>'
    const { container } = renderMd(partial)
    // The still-open tail is rendered as code; the source chars are preserved.
    await waitFor(() => expect(container.textContent).toContain('<div class="a">'))
    expect(container.textContent).toContain('<script>')
    expect(container.textContent).toContain('Here is the app')
  })

  it('escapes inline code so raw HTML is never active', () => {
    const { container } = renderMd('Use `<img src=x onerror=alert(1)>` now.')
    expect(container.querySelector('img')).toBeNull()
  })

  it('syntax highlighting is applied to a complete fenced block', async () => {
    const { container } = renderMd('```js\nconst x = 1;\n```')
    // SyntaxHighlighter injects token spans (Prism) inside the <code>. The
    // lazy chunk + Prism highlight can exceed 1s under full-suite load, so wait
    // generously (this also renders exactly ONE <pre>; see Markdown#components).
    await waitFor(() => expect(container.querySelector('pre code .token, pre code span')).toBeTruthy(), { timeout: 15_000 })
    expect(container.querySelectorAll('pre').length).toBe(1)
    // The raw code text is preserved verbatim.
    expect(container.textContent).toContain('const x = 1;')
  })

  it('long code blocks collapse by default and can expand', async () => {
    const long = '```py\n' + 'line\n'.repeat(3000) + '\n```'
    renderMd(long)
    // The collapse control appears for long blocks (rendered in the header,
    // not behind the lazy SyntaxBlock).
    await waitFor(() => expect(screen.getByText('Collapse')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Download')).toBeInTheDocument())
    expect(screen.getByText('Copy')).toBeInTheDocument()
  })

  // ---- Bug #2 regression: one source HTML block must produce exactly ONE
  // visual box. react-markdown wraps a fenced block in its own <pre>; if our
  // code component returns a <div> (CodeBlock) for block code, that <pre> wraps
  // it too, yielding a second default-styled box. The `pre` override fixes it. ----
  it('a SINGLE fenced HTML block renders exactly ONE box (one <pre>)', async () => {
    const { container } = renderMd('```html\n<div class="x">Hello</div>\n```')
    // The CodeBlock box exists and is NOT wrapped in a bare react-markdown <pre>,
    // and no stray sibling <pre> appears: exactly one box, one <pre> total.
    const boxes = container.querySelectorAll('div.my-2.overflow-hidden.rounded-lg.border')
    const pres = container.querySelectorAll('pre')
    expect(boxes.length).toBe(1)
    expect(pres.length).toBe(1)
    // The box's parent is not a react-markdown <pre> wrapper.
    expect(boxes[0].parentElement?.tagName?.toLowerCase()).not.toBe('pre')
  })

  it('KEEPS two intentionally separate fenced HTML blocks as TWO distinct boxes', async () => {
    const { container } = renderMd(
      '```html\n<div class="a">A</div>\n```\n\n```html\n<div class="b">B</div>\n```',
    )
    const boxes = container.querySelectorAll('div.my-2.overflow-hidden.rounded-lg.border')
    const pres = container.querySelectorAll('pre')
    expect(boxes.length).toBe(2)
    expect(pres.length).toBe(2)
  })

  it('streaming (open fence) and completed rendering are consistent: ONE box after the fence closes', async () => {
    const { container, rerender } = renderMd('Intro\n\n```html\n<div>Hello')
    // Mid-stream the still-open tail is one escaped code box, never double.
    const partialBoxes = container.querySelectorAll('div.my-2.overflow-hidden.rounded-lg.border')
    // Mid-stream the still-open tail is one escaped code box, never a phantom
    // empty box from the trailing opener line.
    expect(partialBoxes.length).toBe(1)
    // Completed: still exactly one box for the whole fenced block.
    rerender(<ThemeProvider><Markdown content={'Intro\n\n```html\n<div>Hello</div>\n```'} /></ThemeProvider>)
    const finalBoxes = container.querySelectorAll('div.my-2.overflow-hidden.rounded-lg.border')
    const finalPres = container.querySelectorAll('pre')
    expect(finalBoxes.length).toBe(1)
    expect(finalPres.length).toBe(1)
  })
})

it('renders long text in stable blocks without dropping or splitting fenced examples and equations', () => {
  const first = 'Preface.\n\n'.repeat(510)
  const code = '~~~ts\n' + 'console.log(1)\n\n'.repeat(410) + '~~~\n\n'
  const math = '$$\n' + 'a+b\n\n'.repeat(950) + '$$\n\n'
  const text = first + code + math + 'After.'
  const blocks = markdownBlocks(text)
  expect(blocks.join('')).toEqual(text)
  expect(blocks.some(block => block.includes(code))).toBe(true)
  expect(blocks.some(block => block.includes(math))).toBe(true)
  expect(markdownBlocks(text + ' next').slice(0, -1)).toEqual(blocks.slice(0, -1))
  expect(markdownBlocks(first + code.slice(0, -5)).at(-1)).toContain(code.slice(0, -5))
})

it('keeps a very large live paste literal, complete and selectable', () => {
  const source = '<a>⚡</a>'.repeat(12000)
  const { container } = render(<Markdown streaming content={source} />)
  expect(container.textContent).toBe(source)
  expect(container.querySelector('a')).toBeNull()
  expect(container.querySelectorAll('*').length).toBeLessThan(8)
})
