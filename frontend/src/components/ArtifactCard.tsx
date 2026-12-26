import { ArrowUpRight, FileCode2, FileText, Monitor } from 'lucide-react'
import { artifactTitle } from '../lib/artifactPreview'
import { kindLabel, methodForKind } from '../lib/fileKinds'
import type { LocalDocument } from '../lib/storage/documents'

export function ArtifactCard({ file, active, onOpen }: { file: LocalDocument; active: boolean; onOpen: (file: LocalDocument) => void }) {
  const title = artifactTitle(file)
  const website = methodForKind(file.kind) === 'html'
  const Icon = website ? Monitor : /^(?:md|txt|markdown|text|csv)$/.test(file.kind) ? FileText : FileCode2
  return (
    <button type="button" onClick={() => onOpen(file)} data-testid="artifact-card" aria-label={`Preview ${title}`}
      title={file.name} aria-pressed={active}
      className="my-5 flex w-full max-w-md items-center gap-3 rounded-2xl border border-surface-3 bg-surface-0 p-3 text-left font-sans shadow-sm transition-colors hover:bg-surface-1 focus-visible:outline-2 focus-visible:outline-brand-500">
      <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-ink-600"><Icon size={20} /></span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-ink-900">{title}</span>
        <span className="mt-0.5 block text-xs text-ink-500">{website ? 'Website' : kindLabel(file.kind).toUpperCase()} · Saved on this device</span>
      </span>
      <span className="inline-flex items-center gap-1 text-xs font-medium text-ink-600">{active ? 'Viewing' : 'Preview'}<ArrowUpRight size={15} /></span>
    </button>
  )
}
