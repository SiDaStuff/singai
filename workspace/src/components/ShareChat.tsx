import { useEffect, useRef, useState } from 'react'
import { Copy, Download } from 'lucide-react'
import { useCopy } from '../lib/useCopy'
import type { LocalMessage } from '../lib/storage/interface'

/** An explicit, local export of visible conversation text. Never include raw
 * tool results, hidden messages, prompts for tools or stored attachments. */
export function ShareChat({ messages, onDownload }: { messages: LocalMessage[]; onDownload: (text: string) => void }) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const text = open ? messages.filter((m) => ['user', 'assistant'].includes(m.role) && m.content.trim() && m.content !== '[attachment]')
    .map((m) => `## ${m.role === 'user' ? 'You' : 'Sing AI'}\n\n${m.content}`).join('\n\n') : ''
  const { copy, label } = useCopy(text)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => { if (!container.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])
  return (
    <div ref={container} className="relative shrink-0" onKeyDown={(event) => {
      if (event.key === 'Escape' && open) { setOpen(false); container.current?.querySelector('button')?.focus() }
    }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-lg px-3 py-2 text-sm font-medium text-ink-700 hover:bg-surface-2">Share</button>
      {open && <div className="absolute right-0 top-full z-30 mt-1 w-56 rounded-xl border border-surface-3 bg-surface-0 p-2 shadow-xl">
        <p className="px-2 py-1.5 text-xs leading-5 text-ink-500">Copy or download chat text. Files and tool activity are excluded.</p>
        <button type="button" disabled={!text} onClick={copy} className="flex w-full items-center gap-2 rounded-lg p-2 text-sm text-ink-800 hover:bg-surface-2"><Copy size={15} /><span aria-live="polite">{label === 'Copy' ? 'Copy conversation' : label}</span></button>
        <button type="button" disabled={!text} onClick={() => { onDownload(text); setOpen(false) }} className="flex w-full items-center gap-2 rounded-lg p-2 text-sm text-ink-800 hover:bg-surface-2"><Download size={15} />Download Markdown</button>
      </div>}
    </div>
  )
}
