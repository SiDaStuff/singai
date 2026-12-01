// HtmlPreviewModal: a full-screen preview for an HTML document the agent created.
//
// Isolation model (unchanged, and deliberately strict): the iframe is an OPAQUE
// ORIGIN — `sandbox` grants `allow-scripts` but NEVER `allow-same-origin`. Agent
// HTML therefore cannot read the app's DOM, IndexedDB, cookies, or auth tokens.
//
// Making real pages work inside an opaque origin: the browser throws
// `SecurityError` on `localStorage` / `sessionStorage` / `document.cookie` access
// from an opaque origin. A single uncaught throw at the top of a page's script
// kills the rest of that script, which is why previews "broke most pages". We
// inject a tiny bootstrap BEFORE the document's own scripts that installs
// in-memory storage shims and a cookie shim, so ordinary pages run normally
// while remaining unable to reach anything real.
import { useMemo } from 'react'
import { X, Trash2, ExternalLink } from 'lucide-react'
import type { DocumentKind } from '../lib/storage/documents'

/** Bootstrap injected at the very top of the previewed document.
 *
 *  Runs in the opaque-origin frame. Provides:
 *    * in-memory `localStorage` / `sessionStorage` (same Storage API surface),
 *    * a no-op `document.cookie` setter/getter,
 *    * a guard so a page's own storage errors can never abort its scripts.
 *  It never exposes anything from the host app. */
const PREVIEW_BOOTSTRAP = `<script>(function(){
  function makeStorage(){
    var data = Object.create(null);
    var api = {
      getItem: function(k){ k = String(k); return k in data ? data[k] : null; },
      setItem: function(k, v){ data[String(k)] = String(v); },
      removeItem: function(k){ delete data[String(k)]; },
      clear: function(){ data = Object.create(null); },
      key: function(i){ var ks = Object.keys(data); return i >= 0 && i < ks.length ? ks[i] : null; }
    };
    Object.defineProperty(api, 'length', { get: function(){ return Object.keys(data).length; } });
    return api;
  }
  function install(name){
    try {
      Object.defineProperty(window, name, { value: makeStorage(), configurable: true, writable: false });
    } catch (e) {
      try { window[name] = makeStorage(); } catch (e2) {}
    }
  }
  install('localStorage');
  install('sessionStorage');
  try {
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: function(){ return ''; },
      set: function(){}
    });
  } catch (e) {}
})();</script>`

/** Insert the bootstrap as the first thing the parser executes. */
function withBootstrap(html: string): string {
  // Prefer right after <head> so the shim exists before any page script runs.
  const head = /<head[^>]*>/i.exec(html)
  if (head) {
    const at = head.index + head[0].length
    return html.slice(0, at) + PREVIEW_BOOTSTRAP + html.slice(at)
  }
  // No <head>: put it before the first script, else at the very start.
  const script = /<script\b/i.exec(html)
  if (script) return html.slice(0, script.index) + PREVIEW_BOOTSTRAP + html.slice(script.index)
  return PREVIEW_BOOTSTRAP + html
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

export function HtmlPreviewModal({
  name,
  kind,
  content,
  onClose,
  onDelete,
}: {
  name: string
  kind: DocumentKind
  content: string
  onClose: () => void
  onDelete?: () => void
}) {
  const srcDoc = useMemo(() => {
    if (kind === 'html') return withBootstrap(content)
    // Non-HTML: show as plain text (escaped) so nothing is executed.
    return '<!doctype html><meta charset="utf-8"><pre style="font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;padding:16px">'
      + escapeHtml(content)
      + '</pre>'
  }, [kind, content])

  /** Open the document in a real top-level tab (full fidelity, real origin
   *  semantics). Uses a blob URL so nothing is uploaded anywhere.
   *
   *  SECURITY: `window.open` from the app page inherits the app's ORIGIN, so a
   *  blob: page would otherwise run in the same origin as Sing AI — agent HTML
   *  could reach `window.opener`, the auth cookie, and IndexedDB. We instead open
   *  a hosted, server-ish data page that renders the document inside a sandboxed
   *  iframe (opaque origin, no `allow-same-origin`), so the document can NEVER
   *  reach the app origin even in the top-level tab. `noopener` also severs the
   *  opener reference. */
  const openInTab = () => {
    const doc = kind === 'html' ? content : srcDoc
    // Escape the document so it is inert as a `srcdoc` attribute value; the
    // wrapper itself carries only static markup + this escaped string.
    const escaped = doc
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    const wrapper =
      '<!doctype html><meta charset="utf-8"><title>' +
      escapeHtml(name) +
      '</title><style>html,body{margin:0;height:100%;background:#fff}' +
      'iframe{display:block;width:100%;height:100%;border:0}</style>' +
      '<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" ' +
      'referrerpolicy="no-referrer" srcdoc="' +
      escaped +
      '"></iframe>'
    const blob = new Blob([wrapper], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-black/60 p-0 sm:p-3"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${name}`}
    >
      <div className="mx-auto flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden rounded-none border border-surface-3 bg-surface-1 shadow-2xl sm:rounded-xl">
        <div className="flex shrink-0 items-center gap-2 border-b border-surface-2 px-4 py-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900">{name}</span>
          <span className="hidden rounded-full bg-surface-2 px-2 py-px text-[10px] uppercase tracking-wide text-ink-400 sm:inline">{kind}</span>
          <button
            onClick={openInTab}
            className="inline-flex items-center gap-1 rounded-lg border border-surface-3 px-2 py-1 text-[11px] font-medium text-ink-600 hover:bg-surface-2"
            title="Open in a new tab"
            data-testid="preview-open-tab"
          >
            <ExternalLink size={13} /> <span className="hidden sm:inline">Open</span>
          </button>
          {onDelete && (
            <button onClick={onDelete} className="rounded-lg p-1.5 text-ink-400 hover:bg-red-500/15 hover:text-red-600" title="Delete document" data-testid="preview-delete">
              <Trash2 size={16} />
            </button>
          )}
          <button onClick={onClose} className="rounded-lg p-1.5 text-ink-400 hover:bg-surface-2" title="Close preview" aria-label="Close preview" data-testid="preview-close">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden bg-white">
          <iframe
            title={name}
            // Scripts run (ordinary pages need them) but the frame stays an
            // opaque origin: no same-origin access to the app. Forms, modals,
            // popups and downloads are allowed because real pages use them; none
            // of them can reach host data from an opaque origin.
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            className="block h-full w-full border-0"
            data-testid="preview-frame"
          />
        </div>
      </div>
    </div>
  )
}
