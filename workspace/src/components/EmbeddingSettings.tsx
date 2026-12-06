// Admin → Embedding settings: configure the embedding model (OpenAI-compatible
// endpoint + model + API key) that powers document Q&A. When enabled, the
// backend extracts text from attached documents (PDF, DOCX, XLSX, PPTX, ODT,
// ...), chunks and embeds it, and the `search_attachments` tool retrieves the
// relevant passages so the assistant can answer questions about the files.
import { useEffect, useState } from 'react'
import { BrainCircuit, Loader2, Save, Trash2, Zap } from 'lucide-react'
import { adminApi, type EmbeddingConfig } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

export function EmbeddingSettings() {
  const toast = useToast()
  const [cfg, setCfg] = useState<EmbeddingConfig | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    adminApi
      .getEmbeddingConfig()
      .then((c) => {
        if (live) {
          setCfg(c)
          setApiKey('')
        }
      })
      .catch((e) => setErr(errorMessage(e)))
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [])

  if (loading) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-surface-2 bg-surface-1 p-4 text-sm text-ink-400">
        <Loader2 size={15} className="animate-spin" /> Loading embedding settings…
      </div>
    )
  }
  if (!cfg) return null

  const save = async () => {
    setSaving(true)
    setErr(null)
    try {
      const saved = await adminApi.setEmbeddingConfig({
        enabled: cfg.enabled,
        endpoint: cfg.endpoint,
        model: cfg.model,
        chunk_size: cfg.chunk_size,
        chunk_overlap: cfg.chunk_overlap,
        api_key: apiKey.trim() || undefined,
      })
      setCfg(saved)
      setApiKey('')
      toast.success('Embedding settings saved')
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setTestResult(null)
    setErr(null)
    try {
      const r = await adminApi.testEmbedding()
      setTestResult(
        `Connected. Vector dimensions: ${r.dimensions} (in ${r.latency_ms} ms).`,
      )
      toast.success('Embedding connection works')
    } catch (e) {
      setTestResult(null)
      setErr(`Test failed: ${errorMessage(e)}`)
    } finally {
      setTesting(false)
    }
  }

  const clearChunks = async () => {
    const ok = window.confirm(
      'Delete every stored embedding chunk? Chat history in this conversation stays, but the assistant will no longer be able to answer questions about previously attached documents until they are re-attached.',
    )
    if (!ok) return
    try {
      await adminApi.clearEmbeddingChunks()
      toast.success('Embedding index cleared')
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <div
      className="rounded-xl border border-surface-2 bg-surface-1 p-4"
      data-testid="embedding-settings"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BrainCircuit size={16} className="text-brand-600" />
          <h3 className="text-sm font-semibold text-ink-900">Embedding model</h3>
        </div>
        <label className="flex items-center gap-2 text-sm text-ink-700">
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })}
            className="h-4 w-4 accent-brand-600"
          />
          Enable document Q&amp;A
        </label>
      </div>
      <p className="mb-3 text-[12px] text-ink-400">
        Attached documents (PDF, DOCX, XLSX, PPTX, ODT, and text/code files) are
        extracted, chunked and embedded with this model so the assistant can search
        and answer questions about them. Uses an OpenAI-compatible embeddings endpoint.
      </p>
      {err && (
        <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">
          {err}
        </div>
      )}
      {testResult && (
        <div className="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700">
          {testResult}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm sm:col-span-2">
          <span className="mb-1 block font-medium text-ink-700">Endpoint</span>
          <input
            value={cfg.endpoint}
            onChange={(e) => setCfg({ ...cfg, endpoint: e.target.value })}
            placeholder="https://api.openai.com/v1 (or any OpenAI-compatible embeddings endpoint)"
            className={inputCls}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Model</span>
          <input
            value={cfg.model}
            onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
            placeholder="text-embedding-3-small"
            className={inputCls}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">API key</span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={cfg.key_configured ? '•••••••• (leave blank to keep)' : 'sk-…'}
            autoComplete="off"
            className={inputCls}
          />
          <span className="mt-1 block text-[11px] text-ink-400">
            {cfg.key_configured
              ? 'A key is stored. Leave blank to keep it; type a new one to replace it.'
              : 'No key stored yet.'}
          </span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Chunk size (chars)</span>
          <input
            type="number"
            min={200}
            max={8000}
            value={cfg.chunk_size}
            onChange={(e) => setCfg({ ...cfg, chunk_size: Number(e.target.value) || 1000 })}
            className={inputCls}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Chunk overlap (chars)</span>
          <input
            type="number"
            min={0}
            value={cfg.chunk_overlap}
            onChange={(e) => setCfg({ ...cfg, chunk_overlap: Number(e.target.value) || 0 })}
            className={inputCls}
          />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
        >
          <Save size={14} /> {saving ? 'Saving…' : 'Save settings'}
        </button>
        <button
          onClick={() => void test()}
          disabled={testing || !cfg.enabled}
          className="inline-flex items-center gap-1.5 rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2 disabled:opacity-50"
        >
          <Zap size={14} /> {testing ? 'Testing…' : 'Test connection'}
        </button>
        <button
          onClick={() => void clearChunks()}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-500 hover:bg-surface-2 hover:text-red-600"
        >
          <Trash2 size={14} /> Clear index
        </button>
      </div>
    </div>
  )
}