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
export const Markdown = memo(function Markdown({ content }: { content: string }) {
  return (
    <Suspense fallback={<div className="md">{content}</div>}>
      <MarkdownImpl content={content} />
    </Suspense>
  )
})
