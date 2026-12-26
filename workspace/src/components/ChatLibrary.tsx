import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { FileText, FolderOpen, Plus, Search, X } from 'lucide-react'
import { listLibraryFiles, type LibraryFile } from '../lib/storage/documents'
import type { LocalConversation } from '../lib/storage/interface'

export type LibraryView = { kind: 'files' } | { kind: 'projects'; moveId?: string }

/** Projects organize chat headers without sharing chats, files, or desktop
 * folder permissions. Files always open in the conversation that owns them. */
export function ChatLibrary({ accountId, chats, view, onClose, onSelect, onFile, onNew, onMove }: {
  accountId: string
  chats: LocalConversation[]
  view: LibraryView
  onClose: () => void
  onSelect: (id: string) => void
  onFile: (file: LibraryFile) => void
  onNew: (project: string) => void
  onMove: (id: string, project: string) => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const search = useDeferredValue(query.trim().toLowerCase())
  const [order, setOrder] = useState(() => {
    try { return localStorage.getItem(`singai:library-sort:${accountId}`) || 'recent' } catch { return 'recent' }
  })
  const [files, setFiles] = useState<LibraryFile[]>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const moving = view.kind === 'projects' ? chats.find((chat) => chat.id === view.moveId) : undefined
  const [name, setName] = useState(moving?.projectGroup ?? '')
  const title = view.kind === 'files' ? 'File library' : moving ? 'Move to project' : 'Projects'
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    if (view.kind !== 'files') return
    let cancelled = false
    const ids = new Set(chats.filter((chat) => chat.accountId === accountId && !chat.deletedAt).map((chat) => chat.id))
    void listLibraryFiles(accountId, ids).then((items) => {
      if (!cancelled) setFiles(items)
    }).catch(() => { if (!cancelled) setError('Could not read the file library on this device.') })
    return () => { cancelled = true }
  }, [accountId, chats, view.kind])
  const projects = new Map<string, LocalConversation[]>()
  for (const chat of chats) {
    if (chat.projectGroup) projects.set(chat.projectGroup, [...(projects.get(chat.projectGroup) ?? []), chat])
  }
  const titles = useMemo(() => new Map(chats.filter(c => c.accountId === accountId && !c.deletedAt).map(c => [c.id, c.title])), [accountId, chats])
  const matching = useMemo(() => {
    const { compare } = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    return files?.filter(file => titles.has(file.conversationId) &&
      `${file.name} ${file.kind} ${titles.get(file.conversationId)}`.toLowerCase().includes(search)).sort((a, b) => {
        const byName = compare(a.name, b.name)
        switch (order) {
          case 'name': return byName || b.updatedAt - a.updatedAt
          case 'reverse': return -byName || b.updatedAt - a.updatedAt
          case 'type': return compare(a.kind, b.kind) || byName
          case 'chat': return compare(titles.get(a.conversationId)!, titles.get(b.conversationId)!) || byName
          case 'oldest': return a.updatedAt - b.updatedAt || byName
          default: return b.updatedAt - a.updatedAt || byName
        }
      })
  }, [files, titles, search, order])
  const choose = async (value: string) => {
    if (!moving) { if (value) onNew(value); return }
    setSaving(true)
    try { await onMove(moving.id, value) }
    catch { setSaving(false); setError('Could not move the conversation. Try again.') }
  }
  return (
    <dialog ref={dialog} onCancel={onClose} aria-label={title} className="m-auto w-[min(32rem,94vw)] rounded-2xl border border-surface-3 bg-surface-0 p-0 text-ink-900 shadow-xl backdrop:bg-black/30">
      <div className="flex max-h-[80dvh] flex-col gap-3 p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button type="button" className="rounded-lg p-2 text-ink-500 hover:bg-surface-2" onClick={onClose} aria-label={`Close ${title}`}><X size={18} /></button>
        </div>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        {view.kind === 'files' ? <>
          <label className="flex items-center gap-2 rounded-xl border border-surface-3 px-3 focus-within:ring-2 focus-within:ring-brand-400">
            <Search size={15} /><input type="search" aria-label="Search files" placeholder="Search files or chats" value={query} onChange={(event) => setQuery(event.target.value)} className="min-w-0 flex-1 bg-transparent py-2 text-sm outline-none" />
          </label>
          <div className="flex items-center justify-between gap-2 text-xs text-ink-500">
            <span>{matching && `${matching.length} ${matching.length === 1 ? 'file' : 'files'}`}</span>
            <label className="flex items-center gap-2">Sort by
              <select aria-label="Sort files" className="rounded-lg border border-surface-3 bg-surface-0 px-2 py-1.5 text-ink-800" value={order} onChange={event => {
                setOrder(event.target.value)
                try { localStorage.setItem(`singai:library-sort:${accountId}`, event.target.value) } catch { /* session only */ }
              }}>
                <option value="recent">Recently updated</option><option value="oldest">Oldest updated</option>
                <option value="name">Name A–Z</option><option value="reverse">Name Z–A</option>
                <option value="type">File type</option><option value="chat">Conversation</option>
              </select>
            </label>
          </div>
          <div className="min-h-0 overflow-y-auto">
            {!files && !error && <p role="status" className="py-3 text-sm text-ink-500">Loading files…</p>}
            {matching?.length === 0 && <p className="py-3 text-sm text-ink-500">{query ? 'No matching files.' : 'Files you create in chats on this device will appear here.'}</p>}
            {matching?.map((file) => (
              <button type="button" key={`${file.conversationId}:${file.name}`} onClick={() => onFile(file)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-surface-1">
                <FileText size={18} className="shrink-0 text-ink-500" />
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{file.name}</span><span className="block truncate text-xs text-ink-500">{titles.get(file.conversationId)}</span></span>
                <span className="text-xs text-ink-500">{new Date(file.updatedAt).toLocaleDateString()}</span>
              </button>
            ))}
          </div>
        </> : <>
          <p className="text-sm text-ink-600">{moving ? `Choose a project for “${moving.title}”.` : 'Group related chats on this device. Each chat keeps its own files and context.'}</p>
          <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void choose(name.trim()) }}>
            <input aria-label="Project name" className="min-w-0 flex-1 rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-sm" maxLength={64} placeholder="Project name" value={name} onChange={(event) => setName(event.target.value)} />
            <button disabled={saving || !name.trim()} className="rounded-lg bg-ink-900 px-3 py-2 text-sm text-surface-0 disabled:opacity-40">{moving ? 'Move' : 'New chat'}</button>
          </form>
          {moving?.projectGroup && <button type="button" disabled={saving} onClick={() => void choose('')} className="self-start text-xs text-ink-600 underline">Remove from project</button>}
          <div className="min-h-0 overflow-y-auto">
            {Array.from(projects, ([project, items]) => <section key={project} className="border-t border-surface-2 py-2">
              <button type="button" disabled={saving} onClick={() => void choose(project)} className="flex w-full items-center gap-2 rounded-lg p-2 text-sm font-medium hover:bg-surface-2" title={moving ? `Move to ${project}` : `New chat in ${project}`}>
                <FolderOpen size={16} /><span className="min-w-0 flex-1 truncate text-left">{project}</span>{!moving && <Plus size={16} />}
              </button>
              {!moving && items.map((chat) => <button key={chat.id} type="button" onClick={() => onSelect(chat.id)} className="block w-full truncate rounded-lg py-2 pl-8 pr-2 text-left text-sm text-ink-600 hover:bg-surface-1">{chat.title}{chat.archived ? ' · Archived' : ''}</button>)}
            </section>)}
          </div>
        </>}
      </div>
    </dialog>
  )
}
