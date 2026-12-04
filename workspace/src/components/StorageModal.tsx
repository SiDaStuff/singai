// StorageModal (legacy standalone dialog): the local storage usage/export/import/
// clear actions. The user asked that this content also/primarily live in Settings;
// the core UI is shared via `LocalStoragePane`. This modal keeps the same surface
// for any code path that still opens it directly.
import { SingAIMark } from './SingAILogo'
import { LocalStoragePane } from './LocalStoragePane'

interface StorageModalProps {
  accountId: string
  onClose: () => void
  onClearAll?: () => void
}

export function StorageModal({ accountId, onClose, onClearAll }: StorageModalProps) {
  return (
    <div className="safe-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Local storage">
      <div className="w-full max-w-md rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl">
        <div className="mb-3 flex items-center gap-2">
          <SingAIMark size={20} variant="idle" />
          <h2 className="text-base font-semibold text-ink-900">Local storage</h2>
        </div>
        <LocalStoragePane accountId={accountId} onClearAll={onClearAll} />
        <div className="mt-4 flex justify-end">
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-ink-500 hover:bg-surface-2">
            Close
          </button>
        </div>
      </div>
    </div>
  )
}