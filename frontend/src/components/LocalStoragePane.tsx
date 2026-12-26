// LocalStoragePane: the usage breakdown + export/import/clear actions for local
// data. Used by both the Standalone StorageModal (legacy) and the Settings modal
// (the user asked that local storage & export content live in Settings).
import { useEffect, useState } from 'react'
import { storageReport, exportLocalData, validateImport, type LocalStorageReport } from '../lib/storage'
import * as convStore from '../lib/storage/conversations'
import { clearMemories } from '../lib/storage/memories'
import * as docStore from '../lib/storage/documents'
import * as summaryStore from '../lib/storage/summaries'
import * as taskPlanStore from '../lib/storage/taskPlans'
import * as pqStore from '../lib/storage/pendingQuestions'
import type { LocalBackupManifest } from '../lib/storage/interface'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'
import { errorMessage } from '../lib/mutation'

/** Wipe the conversation-scoped stores not covered by `clearConversations`
 *  (documents, summaries, task plans, pending ask-user questions). */
async function clearStoresStandalone(accountId: string): Promise<void> {
  await docStore.clearDocuments(accountId)
  for (const s of await summaryStore.listSummaries(accountId)) {
    await summaryStore.deleteSummary(accountId, s.conversationId)
  }
  await taskPlanStore.clearAccountTaskPlans(accountId)
  for (const q of await pqStore.listPendingQuestions(accountId)) {
    await pqStore.deletePendingQuestion(accountId, q.id)
  }
}

export function LocalStoragePane({
  accountId,
  onClearAll,
  beforeClear,
  onSaveRequired,
}: {
  accountId: string
  beforeClear?: () => void | Promise<void>
  onClearAll?: () => void
  onSaveRequired?: () => void
}) {
  const toast = useToast()
  const confirm = useConfirm()
  const [report, setReport] = useState<LocalStorageReport | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      setReport(await storageReport(accountId))
    } catch {
      /* storage may be unavailable in private mode */
    }
  }
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])

  const exportData = async () => {
    if (onSaveRequired) {
      onSaveRequired()
      return
    }
    setBusy(true)
    try {
      const manifest = await exportLocalData(accountId)
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `sing-ai-export-${Date.now()}-${String(accountId).slice(0, 4)}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast.success('Local data exported')
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const importData = () => {
    if (onSaveRequired) {
      onSaveRequired()
      return
    }
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      void (async () => {
        setBusy(true)
        try {
          const raw = JSON.parse(await file.text())
          if (!validateImport(raw)) {
            toast.error('Unrecognized export file')
            return
          }
          const manifest = raw as LocalBackupManifest
          const aid = accountId
          for (const c of manifest.conversations ?? []) {
            await convStore.putConversation(aid, { ...c, accountId: aid })
          }
          const { putMessage } = await import('../lib/storage/messages')
          for (const m of manifest.messages ?? []) {
            await putMessage(aid, { ...m, accountId: aid })
          }
          const { openDB } = await import('../lib/storage/database')
          const { pk } = await import('../lib/storage/interface')
          const db = await openDB()
          for (const version of manifest.messageVersions ?? []) {
            await db.put('messageVersions', { ...version, accountId: aid, messages: version.messages.map((message) => ({ ...message, accountId: aid })) }, pk(aid, version.id))
          }
          await load()
          toast.success('Import complete')
        } catch (e) {
          toast.error(errorMessage(e))
        } finally {
          setBusy(false)
        }
      })()
    }
    input.click()
  }

  const clearAll = async () => {
    const ok = await confirm(
      'Delete all conversations, messages and images saved in this browser? This cannot be undone. Your account will remain intact.',
      { title: 'Clear local data', danger: true, confirmText: 'Delete everything' },
    )
    if (!ok) return
    setBusy(true)
    try {
      await beforeClear?.()
      await convStore.clearConversations(accountId)
      // Conversation-scoped stores beyond conversations/messages/attachments are
      // wiped too, matching what the confirmation text promises ("ALL local
      // conversations, messages and images").
      await clearStoresStandalone(accountId)
      await clearMemories(accountId)
      setReport(null)
      await onClearAll?.()
      toast.success('Local conversations cleared')
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const fmt = (n: number) =>
    n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`

  return (
    <div>
      {report && (
        <div className="mb-3 grid grid-cols-2 gap-2 rounded-xl border border-surface-3 bg-surface-0 p-3 text-sm">
          <div className="text-ink-500">Conversations <span className="float-right font-medium text-ink-900">{report.conversationCount}</span></div>
          <div className="text-ink-500">Messages <span className="float-right font-medium text-ink-900">{report.messageCount}</span></div>
          <div className="text-ink-500">Uploads <span className="float-right font-medium text-ink-900">{fmt(report.uploadBytes)}</span></div>
          <div className="text-ink-500">Generated images <span className="float-right font-medium text-ink-900">{fmt(report.generatedBytes)}</span></div>
          <div className="text-ink-500">Personal memory <span className="float-right font-medium text-ink-900">{fmt(report.memoryBytes)}</span></div>
          <div className="text-ink-500">Total <span className="float-right font-medium text-ink-900">{fmt(report.totalBytes)}</span></div>
        </div>
      )}
      <p className="mb-3 text-xs text-ink-400">
        Your conversations and images are saved in this browser. Export a backup here before clearing browser data. Relevant chat history and enabled memories are sent with requests.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void exportData()} disabled={busy} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
          Export
        </button>
        <button type="button" onClick={importData} disabled={busy} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2 disabled:opacity-50">
          Import
        </button>
        <button type="button" onClick={() => void clearAll()} disabled={busy} className="ml-auto rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500 disabled:opacity-50">
          Clear local data
        </button>
      </div>
    </div>
  )
}
