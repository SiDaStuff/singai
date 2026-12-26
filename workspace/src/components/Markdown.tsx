import { markdownBlocks } from '../lib/markdownBlocks'
// Markdown renderer entry — kept THIN on purpose.
//
// The real renderer (MarkdownImpl) pulls in react-markdown + remark-gfm +
// remark-math + rehype-katex + KaTeX — the largest dependency group in the
// app (568 kB minified / 168 kB gzip in the production build). Importing
// these eagerly at chat-screen mount delayed first paint and increased memory
// on every launch, including on Android where the webview is limited.
//
// `Markdown` is therefore a lazy wrapper: the heavy pipeline is only fetched
// (and parsed) when the first message actually renders, not when the chat
// screen mounts. The export surface is identical (Memoized `Markdown`), so
// consumers like MessageBubble keep working unchanged.
import { lazy, Suspense, memo } from 'react'
import type { ComponentType } from 'react'

const MarkdownImpl = lazy(() =>
  import('./MarkdownImpl').then((m) => ({ default: m.MarkdownImpl })),
) as ComponentType<{ content: string }>

/** Memoized so a parent re-render with the SAME content does not re-run the
 *  markdown/katex pipeline (the dominant cost for long answers). */
const MarkdownPart = memo(function MarkdownPart({ content, live }: { content: string; live: boolean }) {
  // A single very long paragraph or table can be pathological for inline
  // Markdown parsers. Keep it complete and selectable without blocking input.
  const plain = <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content}</div>
  if ((live && content.length > 8192) || (content.length > 32768 && !/^ {0,3}(?:```|~~~)/.test(content))) return plain
  return <Suspense fallback={plain}><MarkdownImpl content={content} /></Suspense>
})

export const Markdown = memo(function Markdown({ content, streaming = false }: { content: string; streaming?: boolean }) {
  if (content.length <= 8192) return <MarkdownPart content={content} live={streaming} />
  const parts = markdownBlocks(content)
  return parts.map((block, index) => (
    <div className="md-section" key={index}>
      <MarkdownPart content={block} live={streaming && index === parts.length - 1} />
    </div>
  ))
})
