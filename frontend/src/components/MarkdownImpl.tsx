// Heavy Markdown renderer — split from Markdown.tsx so react-markdown,
// remark-gfm/math, rehype-katex and KaTeX load lazily on first message render.
// See Markdown.tsx for the why.
import { memo, useMemo, useState, Suspense, lazy } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { Check, Copy, Download, ChevronDown, ChevronUp } from 'lucide-react'
import { saveTextFile } from '../lib/nativeSave'

// Module-level plugin arrays: a NEW array each render would make react-markdown
// re-run the whole pipeline. Stable identities let it skip unchanged processing.
const REMARK_PLUGINS = [remarkGfm, remarkMath]
const REHYPE_PLUGINS = [rehypeKatex]

// The syntax-highlighter dependency is large; load it only when a code block is
// on screen so the initial chat bundle stays small.
const SyntaxBlock = lazy(() =>
  import('./SyntaxBlock').then((m) => ({ default: m.SyntaxBlock })),
)

// Cap on characters before a code block is collapsed by default.
const AUTO_COLLAPSE_CHARS = 6000

function CodeBlock({
  className,
  children,
  lang: forcedLang,
}: {
  className?: string
  children?: React.ReactNode
  lang?: string
}) {
  const [copied, setCopied] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const match = /language-([\w+-]+)/.exec(className ?? '')
  const lang = (forcedLang ?? (match ? match[1] : '')) || 'text'
  // Raw source, verbatim (react-markdown preserves fenced-code content; SyntaxHighlighter
  // re-escapes it for highlighting). Never run it as HTML.
  const code = String(children ?? '').replace(/\n$/, '')
  const long = code.length > AUTO_COLLAPSE_CHARS

  const copy = () => {
    navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  const download = () => {
    void saveTextFile(code, lang ? `snippet.${lang}` : 'snippet.txt', 'text/plain')
  }

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-surface-3">
      <div className="flex items-center justify-between gap-2 bg-surface-2 px-3 py-1 text-[11px] text-ink-500">
        <span className="font-mono uppercase tracking-wide">{lang}</span>
        <div className="flex items-center gap-0.5">
          {long && (
            <button
              onClick={() => setCollapsed((c) => !c)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-500 hover:bg-surface-3 hover:text-ink-700"
              title={collapsed ? 'Expand' : 'Collapse'}
            >
              {collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
              {collapsed ? 'Expand' : 'Collapse'}
            </button>
          )}
          <button
            onClick={download}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-500 hover:bg-surface-3 hover:text-ink-700"
            title="Download code"
          >
            <Download size={12} />
            <span>Download</span>
          </button>
          <button
            onClick={copy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-500 hover:bg-surface-3 hover:text-ink-700"
            title="Copy code"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>
      <div className={`overflow-x-auto ${long && collapsed ? 'max-h-40 overflow-hidden' : ''}`}>
        <Suspense
          fallback={
            <pre className="m-0 bg-surface-1 p-3 text-[0.85rem] text-ink-700 [overflow-wrap:anywhere]">
              <code>{code}</code>
            </pre>
          }
        >
          <SyntaxBlock lang={lang} code={code} />
        </Suspense>
      </div>
    </div>
  )
}

/**
 * Identify a fenced code block that has NOT yet been closed (partial/streaming).
 * Returns `{ language, content }` when the last fence is open; the tail literal
 * is rendered as plain code so an incomplete fence never mangles into Markdown.
 */
function detectUnclosedFence(md: string): { before: string; language: string; content: string } | null {
  // A code fence is a line that begins (possibly indented ≤3 spaces) with ``` or ~~~.
  const fenceLines = md.split('\n')
  let inFence = false
  let openerLang = ''
  let lastIdx = -1
  for (let i = 0; i < fenceLines.length; i++) {
    const line = fenceLines[i]
    const m = /^\s{0,3}(```|~~~)/.exec(line)
    if (!m) continue
    if (!inFence) {
      inFence = true
      openerLang = line.slice(m[0].length).trim()
      lastIdx = i
    } else {
      inFence = false
    }
  }
  if (!inFence) return null // all fences balanced
  const language = openerLang || 'text'
  // Everything BEFORE the still-open opener line (the opener itself is excluded —
  // it may carry a language tag like ```html, which a simple trailing ``` replace
  // would fail to strip, leaving a phantom open fence that rendered an extra empty
  // box during streaming).
  const before = fenceLines.slice(0, lastIdx).join('\n')
  const content = fenceLines.slice(lastIdx + 1).join('\n')
  return { before, language, content }
}

/** Detect an unfenced complete/near-complete HTML document and present it as code. */
function looksLikeUnfencedHtmlDocument(md: string): { language: string; content: string } | null {
  const trimmed = md.trimStart()
  if (!/^(<!doctype html|<!DOCTYPE html|<html)/.test(trimmed)) return null
  // Only treat as a document when it has little Markdown markup (mostly HTML).
  const hash = trimmed.replace(/<[^>]*>/g, '')
  const markup = (trimmed.match(/<[^>]*>/g) ?? []).length
  const textLen = hash.replace(/\s+/g, '').length
  if (markup < 3 || textLen > markup * 30) return null
  return { language: 'html', content: trimmed }
}

function MarkdownInner({ content }: { content: string }) {
  // 1. An unclosed fence (streaming): render everything before the last opener as
  //    Markdown, and the still-open tail as plain code so it never mangles.
  // 2. An unfenced HTML document: present it as an escaped code block.
  const openFence = useMemo(() => detectUnclosedFence(content), [content])
  const htmlDoc = useMemo(() => (openFence ? null : looksLikeUnfencedHtmlDocument(content)), [content, openFence])

  // Shared component overrides. Overriding BOTH `pre` and `code` is what makes a
  // fenced block render as EXACTLY ONE visual box: react-markdown v9+ wraps a
  // fenced code block in its own <pre> around our <code> component. If we only
  // override `code` (and return a <div class="box"> for it), react-markdown's
  // <pre> wraps that box too, yielding a default-styled <pre> box BESIDE ours —
  // the "HTML appears in two boxes" duplication. So `pre` renders the single
  // CodeBlock and `code` never produces a second block container.
  const components = useMemo<import('react-markdown').Components>(() => ({
    // Links open in a new tab (web) / the system browser (desktop & Android
    // intercept _blank externally). Without this a link navigated the whole app
    // away or was blocked in the webview.
    a({ href, children, ...props }) {
      return (
        <a
          {...props}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-brand-600 underline underline-offset-2 hover:text-brand-500"
        >
          {children}
        </a>
      )
    },
    table({ children, node: _node, ...props }) {
      return (
        <div className="md-table-scroll" role="region" aria-label="Table (scroll horizontally)" tabIndex={0}>
          <table {...props}>{children}</table>
        </div>
      )
    },
    pre({ children }) {
      // `children` is react-markdown's <code> element; pull its className
      // (language-*) and raw text so CodeBlock (which owns the box) can show one
      // block with the right language.
      const node = Array.isArray(children) ? children[0] : children
      const el = node as { props?: { className?: string; children?: unknown } } | undefined
      const className = el?.props?.className
      const raw = String(el?.props?.children ?? '')
      // The trailing newline react-markdown adds to fenced content.
      const code = raw.replace(/\n$/, '')
      return <CodeBlock className={className}>{code}</CodeBlock>
    },
    code({ className, children }) {
      // Inline/fallback code is rendered as a React text child, so React escapes
      // it automatically. Do NOT pre-escape: double-escaping would show `<` as the
      // literal text `&lt;`. Block code is owned entirely by the `pre` override.
      return <code className={className}>{String(children ?? '')}</code>
    },
  }), [])

  const body = useMemo(() => {
    if (openFence) {
      return (
        <>
          <ReactMarkdown
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            components={components}
          >
            {normalizeMath(openFence.before || ' ')}
          </ReactMarkdown>
          <CodeBlock lang={openFence.language} className={`language-${openFence.language}`}>
            {openFence.content}
          </CodeBlock>
        </>
      )
    }
    if (htmlDoc) {
      return (
        <CodeBlock lang={htmlDoc.language} className={`language-${htmlDoc.language}`}>
          {htmlDoc.content}
        </CodeBlock>
      )
    }
    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {normalizeMath(content)}
      </ReactMarkdown>
    )
  }, [components, openFence, htmlDoc, content])

  return body
}

/** Memoized so a parent re-render with the SAME content does not re-run the
 *  markdown/katex pipeline (the dominant cost for long answers). */
export const MarkdownImpl = memo(MarkdownInner)

/**
 * Normalize LaTeX math delimiters into the forms rehype-katex reliably renders.
 * Not all providers emit `$$…$$` / `\(…\)` exactly; convert `\[ … \]` to
 * `$$ … $$` (block) and `\( … \)` to `$ … $` (inline) so formulas like
 * `[ \text{Attention}(Q,K,V)=… ]` always render.
 */
function normalizeMath(md: string): string {
  if (!md.includes('\\[') && !md.includes('\\(')) return md
  let out = md
  // Block math: \[ ... \]
  out = out.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$\n${inner}\n$$`)
  // Inline math: \( ... \)
  out = out.replace(/\\\((.*?)\\\)/g, (_m, inner: string) => ` $${inner}$ `)
  return out
}