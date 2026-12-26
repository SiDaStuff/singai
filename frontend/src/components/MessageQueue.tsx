import { X } from 'lucide-react'
import type { QueuedInput } from '../lib/conversationRun'

export function MessageQueue({ items, paused, onRemove, onResume }: {
  items: QueuedInput[]
  paused: boolean
  onRemove: (id: string) => void
  onResume: () => void
}) {
  return (
    <section aria-label="Queued messages" className="mx-auto mb-2 w-[calc(100%-1.5rem)] max-w-3xl rounded-xl border border-surface-3 bg-surface-1 px-3 py-1.5 text-xs text-ink-600">
      <div className="flex items-center justify-between gap-3 py-1">
        <span role="status">{items.length} queued{paused ? ' · Paused' : ''}</span>
        {paused && <button type="button" className="font-medium text-brand-500 hover:underline" onClick={onResume}>Resume queue</button>}
      </div>
      <ol className="max-h-32 overflow-y-auto">
        {items.map(({ id, text, attachments }, index) => (
          <li key={id} className="flex min-w-0 items-center gap-2">
            <span className="truncate text-ink-800">{text === '[attachment]' && attachments?.length ? attachments[0].name : text.slice(0, 256)}</span>
            {!!attachments?.length && <span className="shrink-0">{attachments.length} file{attachments.length === 1 ? '' : 's'}</span>}
            <button type="button" aria-label={`Remove queued message ${index + 1}`} title="Remove from queue" onClick={() => onRemove(id)} className="ml-auto shrink-0 rounded-lg p-2 hover:bg-surface-2"><X size={14} /></button>
          </li>
        ))}
      </ol>
    </section>
  )
}
