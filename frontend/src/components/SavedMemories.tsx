import { useEffect, useState } from 'react'
import { Check, Pencil, Trash2, X } from 'lucide-react'
import { deleteMemory, listMemories, MEMORY_CHANGE, putMemory } from '../lib/storage/memories'
import type { LocalMemory } from '../lib/storage/interface'

export function SavedMemories({ accountId }: { accountId: string }) {
  const [rows, setRows] = useState<LocalMemory[]>()
  const [edit, setEdit] = useState<{ key: string; value: string }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let revision = 0
    function load() {
      const current = ++revision
      void listMemories(accountId).then(items => {
        if (current === revision) setRows(items.sort((a, b) => b.updatedAt - a.updatedAt))
      }).catch(() => { if (current === revision) setError('Could not load saved memories.') })
    }
    load()
    window.addEventListener(MEMORY_CHANGE, load)
    return () => { revision++; window.removeEventListener(MEMORY_CHANGE, load) }
  }, [accountId])

  async function save(key: string, value?: string) {
    try {
      if (value === undefined) await deleteMemory(accountId, key)
      else await putMemory(accountId, key, value.trim())
      setEdit(undefined)
      setError('')
    } catch { setError('Could not update this memory. Please try again.') }
  }

  return (
    <section>
      <h4 className="text-sm font-semibold text-ink-800">Saved memories</h4>
      <p className="mt-1 text-xs leading-relaxed text-ink-500">Notes are stored on this device. Sing AI sends selected notes with your messages when personalization is on. Your edits take priority.</p>
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
      {rows?.length === 0 && <p className="mt-3 text-sm text-ink-500">No saved memories yet.</p>}
      <ul className="mt-2 divide-y divide-surface-3">
        {rows?.map(({ key, value }) => <li key={key} className="flex items-start gap-2 py-3 text-sm">
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className="mb-1 text-xs font-medium text-ink-500">{key.replaceAll('_', ' ')}</div>
            {edit?.key === key ? <textarea className="w-full rounded-lg border border-surface-3 bg-surface-0 p-2" aria-label="Memory text" maxLength={4096} value={edit.value} onChange={e => setEdit({ key, value: e.target.value })} /> : value}
          </div>
          {edit?.key === key ? <>
            <button type="button" aria-label="Save memory" className="p-2 disabled:opacity-40" disabled={!edit.value.trim()} onClick={() => void save(key, edit.value)}><Check size={16} /></button>
            <button type="button" aria-label="Cancel edit" className="p-2" onClick={() => setEdit(undefined)}><X size={16} /></button>
          </> : <>
            <button type="button" className="rounded-lg p-2 hover:bg-surface-2" aria-label={`Edit ${key}`} onClick={() => setEdit({ key, value })}><Pencil size={15} /></button>
            <button type="button" className="rounded-lg p-2 hover:bg-red-500/10 hover:text-red-600" aria-label={`Delete ${key}`} onClick={() => void save(key)}><Trash2 size={15} /></button>
          </>}
        </li>)}
      </ul>
    </section>
  )
}
