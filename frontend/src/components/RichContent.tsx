import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { RichContent, localReference, externalSource } from '../lib/richContent'
import { ArrowUpRight, FileText, Play } from 'lucide-react'
import { getDocument } from '../lib/storage/documents'
import { listConversationAttachments } from '../lib/storage/attachments'
import { binarySource } from '../lib/artifactPreview'
import { sandboxUrl } from '../lib/sandbox'
import { saveImageSource } from '../lib/nativeSave'

export function RichLink({ href = '', children }: { href?: string; children?: ReactNode }) {
  const local = localReference(href)
  if (local) return <InlineMedia source={href} label={typeof children === 'string' ? children : local.name} link />
  return <a href={href} target="_blank" rel="noopener noreferrer" className="text-brand-600 underline underline-offset-2 hover:text-brand-500">{children}</a>
}

type MediaKind = 'image' | 'audio' | 'video'
function mediaKind(mime: string, name: string): MediaKind | undefined {
  if (mime.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#]|$)/i.test(name)) return 'image'
  if (mime.startsWith('audio/') || /\.(?:mp3|wav|ogg|flac|m4a|aac|opus)(?:[?#]|$)/i.test(name)) return 'audio'
  if (mime.startsWith('video/') || /\.(?:mp4|webm|mov|mkv)(?:[?#]|$)/i.test(name)) return 'video'
}

/** Only saved, conversation-scoped files and click-to-load external media. */
export function InlineMedia(props: { source: string; label: string; link?: boolean; hint?: MediaKind }) {
  const context = useContext(RichContent)
  return <InlineMediaBody key={JSON.stringify([props.source, context.accountId, context.conversationId, localReference(props.source) ? context.revision : undefined])} {...props} />
}

function InlineMediaBody({ source, label, link = false, hint }: { source: string; label: string; link?: boolean; hint?: MediaKind }) {
  const context = useContext(RichContent)
  const local = useMemo(() => localReference(source), [source])
  const external = externalSource(source)
  const [file, setFile] = useState<{ source: string; url: string; mime: string; name: string }>()
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const accountId = context.accountId
  const conversationId = context.conversationId
  useEffect(() => {
    if (!local || !accountId || !conversationId) return
    let cancelled = false
    let url: string | undefined
    void (async () => {
      let blob: Blob | undefined
      let name = local.name
      if (local.kind === 'attachment') {
        const files = await listConversationAttachments(accountId, conversationId)
        const found = files.find(file => file.id === local.name) ?? files.find(file => file.name === local.name)
        if (found) { blob = found.blob; name = found.name }
      } else {
        const doc = await getDocument(accountId, local.name, conversationId)
        const binary = doc && binarySource(doc)
        if (binary) blob = new Blob([new Uint8Array(binary.bytes)], { type: binary.type })
        else if (doc) blob = new Blob([doc.content], { type: 'text/plain;charset=utf-8' })
      }
      if (cancelled) return
      if (!blob) { setFailed(true); return }
      url = URL.createObjectURL(blob)
      setFile({ source, url, mime: blob.type, name })
    })().catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url) }
  }, [local, source, accountId, conversationId])
  const current = file?.source === source ? file : undefined
  const kind = !link ? hint ?? mediaKind(current?.mime ?? '', current?.name ?? local?.name ?? external?.pathname ?? '') ?? (external ? 'image' : undefined) : undefined
  const open = local?.kind === 'artifact' ? context.previewFile?.(local.name) : undefined
  if (!local && !external) return <span>{label || 'Preview unavailable'}</span>
  return <span className="my-4 block max-w-full overflow-hidden rounded-xl border border-surface-3 bg-surface-1" data-testid="inline-embed">
    <span className="flex min-w-0 items-center gap-3 px-4 py-3">
      <FileText size={17} className="shrink-0 text-ink-500" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words text-sm font-medium text-ink-800">{label || local?.name || external?.hostname}</span>
      {open ? <button type="button" onClick={open} className="shrink-0 text-sm text-brand-600">Open artifact</button>
        : current ? <button type="button" onClick={() => void saveImageSource(current.url, current.name)} className="shrink-0 text-sm text-brand-600">Download</button>
        : external ? <a href={external.href} target="_blank" rel="noopener noreferrer" className="shrink-0 text-brand-600" aria-label={'Open ' + (label || external.hostname)}><ArrowUpRight size={17} /></a>
        : <span className="text-xs text-ink-500">{failed ? 'File unavailable' : 'Loading file…'}</span>}
    </span>
    {kind && current && (kind === 'image' ? <img src={current.url} alt={label} loading="lazy" className="max-h-96 w-full object-contain" />
      : kind === 'audio' ? <audio src={current.url} controls preload="metadata" aria-label={label} className="my-2 w-full" />
      : <video src={current.url} controls playsInline preload="metadata" aria-label={label} className="max-h-96 w-full" />)}
    {kind && external && (!loaded ? <button type="button" onClick={() => setLoaded(true)} className="flex w-full items-center justify-center gap-2 border-t border-surface-3 px-4 py-8 text-sm text-ink-600"><Play size={16} />Load {kind} preview from {external.hostname}</button>
      : <iframe ref={frame} title={label || kind + ' preview'} src={new URL('media.html', sandboxUrl()).href} sandbox="allow-scripts" referrerPolicy="no-referrer" className={kind === 'audio' ? 'h-20 w-full border-0' : 'h-80 w-full border-0'} onLoad={() => frame.current?.contentWindow?.postMessage({ type: 'sing-media', kind, src: external.href, label }, '*')} />)}
  </span>
}
