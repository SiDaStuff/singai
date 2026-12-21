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
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { X, Trash2, ExternalLink, Play } from 'lucide-react'
import type { DocumentKind } from '../lib/storage/documents'
import { Markdown } from './Markdown'

interface PreviewPolicy {
  createHTML(value: string): unknown
}

interface PreviewTrustedTypes {
  createPolicy(name: string, rules: { createHTML(value: string): string }): PreviewPolicy
}

let previewPolicy: PreviewPolicy | undefined

function trustedPreviewHtml(markup: string): string {
  const trustedTypes = typeof window === 'undefined'
    ? undefined
    : (window as Window & { trustedTypes?: PreviewTrustedTypes }).trustedTypes
  if (!trustedTypes) return markup
  previewPolicy ??= trustedTypes.createPolicy('singai-preview', { createHTML: (value: string) => value })
  // Keep the TrustedHTML object intact at runtime; React's DOM types expose
  // iframe.srcdoc as a string even on browsers enforcing Trusted Types.
  return previewPolicy.createHTML(markup) as unknown as string
}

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

function withLocalAssets(html: string, assets: { name: string; kind: string; content: string }[]): string {
  const byName = new Map(assets.map((asset) => [asset.name, asset]))
  return html.replace(/(href|src)=("|')([^"']+)("|')/gi, (full, attr, quote, ref) => {
    if (/^(?:https?:|data:|blob:|#|\/\/)/i.test(ref)) return full
    const normalizedRef = ref.replace(/^\.\//, '')
    const asset = byName.get(ref) || byName.get(normalizedRef) || assets.find((candidate) => candidate.name.endsWith(`/${normalizedRef}`))
    if (!asset) return full
    const mime = asset.kind.toLowerCase() === 'css' ? 'text/css' : asset.kind.toLowerCase() === 'js' ? 'text/javascript' : 'text/plain'
    const data = `data:${mime};charset=utf-8,${encodeURIComponent(asset.content)}`
    return `${attr}=${quote}${data}${quote}`
  })
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function isMarkdown(kind: string): boolean {
  return ['md', 'markdown', 'mdown', 'mdx'].includes(kind.toLowerCase())
}

function isJavaScript(kind: string): boolean {
  return ['js', 'mjs', 'cjs'].includes(kind.toLowerCase())
}

function formatJson(content: string): string {
  try { return JSON.stringify(JSON.parse(content), null, 2) } catch { return content }
}

/** JavaScript runs in the same opaque-origin sandbox as HTML previews. CSP
 *  blocks network access and nested browsing; the script can only interact with
 *  this isolated preview document. */
function withJavaScriptRunner(source: string): string {
  const encodedSource = JSON.stringify(source).replace(/</g, '\\u003c')
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; connect-src 'none'; img-src data: blob:; form-action 'none'; base-uri 'none'"><style>body{margin:0;padding:16px;font:13px/1.5 ui-monospace,monospace;color:#1f2937;background:#fff}pre{white-space:pre-wrap;overflow-wrap:anywhere}.error{color:#b91c1c}.label{font:11px system-ui;color:#6b7280;margin-bottom:8px}</style></head><body><div class="label">Sandboxed JavaScript output</div><pre id="output"></pre><script>const output=document.getElementById('output');const write=(kind,args)=>{const row=document.createElement('div');if(kind==='error')row.className='error';row.textContent=args.map(v=>{try{return typeof v==='string'?v:JSON.stringify(v)}catch{return String(v)}}).join(' ');output.appendChild(row)};const safeConsole={log:(...a)=>write('log',a),info:(...a)=>write('info',a),warn:(...a)=>write('warn',a),error:(...a)=>write('error',a),table:(...a)=>write('log',a),clear:()=>{output.replaceChildren()}};window.addEventListener('error',e=>write('error',[e.message]));window.addEventListener('unhandledrejection',e=>write('error',[e.reason]));try{new Function('console','document','window',${encodedSource})(safeConsole,document,window)}catch(e){write('error',[e&&e.stack||e])}</script></body></html>`
}

export function HtmlPreviewModal({
  name,
  kind,
  content,
  onClose,
  onDelete,
  assets = [],
}: {
  name: string
  kind: DocumentKind
  content: string
  onClose: () => void
  onDelete?: () => void
  assets?: { name: string; kind: string; content: string }[]
}) {
  const [runState, setRunState] = useState<{ name: string; kind: string; content: string; count: number } | null>(null)
  const runCount = runState?.name === name && runState.kind === kind && runState.content === content ? runState.count : 0
  const javascript = isJavaScript(kind)
  const srcDoc = useMemo(() => {
    if (kind.toLowerCase() === 'html') return withBootstrap(withLocalAssets(content, assets))
    if (javascript) return withBootstrap(withJavaScriptRunner(content))
    // Non-HTML: show as plain text (escaped) so nothing is executed.
    const text = kind.toLowerCase() === 'json' || kind.toLowerCase() === 'json5' ? formatJson(content) : content
    return '<!doctype html><meta charset="utf-8"><pre style="font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;padding:16px">'
      + escapeHtml(text)
      + '</pre>'
  }, [kind, content, javascript, assets])
  const previewFrame = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    if (previewFrame.current) previewFrame.current.srcdoc = trustedPreviewHtml(srcDoc)
  }, [kind, runCount, srcDoc])

  /** Open a local blob wrapper in a top-level tab without uploading anything.
   *
   *  SECURITY: a blob opened by the app inherits its origin. Keep the document
   *  inside an opaque-origin sandbox (never `allow-same-origin`) so agent HTML
   *  cannot access the app's storage. `noopener` also severs the opener. */
  const openInTab = () => {
    const doc = srcDoc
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
      className="safe-overlay fixed inset-0 z-[60] flex flex-col bg-black/60 p-0 sm:p-3"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${name}`}
    >
      <div className="mx-auto flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden rounded-none border border-surface-3 bg-surface-1 shadow-2xl sm:rounded-xl">
        <div className="flex shrink-0 items-center gap-2 border-b border-surface-2 px-4 py-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900">{name}</span>
          <span className="hidden rounded-full bg-surface-2 px-2 py-px text-[10px] uppercase tracking-wide text-ink-400 sm:inline">{kind}</span>
          {javascript && <button type="button" onClick={() => setRunState((current) => ({ name, kind, content, count: current?.name === name && current.kind === kind && current.content === content ? current.count + 1 : 1 }))} className="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-brand-700" data-testid="artifact-run"><Play size={12} /> Run</button>}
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
        <div className={`min-h-0 flex-1 overflow-auto ${isMarkdown(kind) ? 'bg-surface-0 p-5 sm:p-8' : 'bg-white'}`}>
          {isMarkdown(kind) ? <div className="md mx-auto max-w-3xl text-ink-800"><Markdown content={content} /></div> : javascript && runCount === 0 ? <div className="flex h-full items-center justify-center text-sm text-ink-500">Run this JavaScript file in an isolated preview sandbox.</div> : <iframe
            title={name}
            // Scripts run (ordinary pages need them) but the frame stays an
            // opaque origin: no same-origin access to the app. Forms, modals,
            // popups and downloads are allowed because real pages use them; none
            // of them can reach host data from an opaque origin.
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
            referrerPolicy="no-referrer"
            ref={previewFrame}
            className="block h-full w-full border-0"
            data-testid="preview-frame"
            key={javascript ? runCount : kind}
          />}
        </div>
      </div>
    </div>
  )
}
