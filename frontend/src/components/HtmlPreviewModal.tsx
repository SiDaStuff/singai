// HtmlPreviewModal: a docked or full-screen preview for an HTML document the agent created.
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
import { useCopy } from '../lib/useCopy'
import { Check, Copy, X, Trash2, ExternalLink, Play, Download, Pencil, Maximize2, Minimize2, RotateCcw } from 'lucide-react'
import { artifactTitle, binarySource, previewSectionLinks, withLocalAssets } from '../lib/artifactPreview'
import { methodForKind } from '../lib/fileKinds'
import type { DocumentKind } from '../lib/storage/documents'
import { Markdown } from './Markdown'
import { connectSandbox, sandboxUrl } from '../lib/sandbox'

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
  const head = /<head\b[^>]*>/i.exec(html)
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

function isMarkdown(kind: string): boolean {
  return ['md', 'markdown', 'mdown', 'mdx'].includes(kind.toLowerCase())
}

function isJavaScript(kind: string): boolean {
  return ['js', 'mjs', 'cjs', 'javascript'].includes(kind.toLowerCase())
}

// Count line breaks without allocating an array of snippets for large files.
function lineCount(text: string) {
  let lines = text ? 1 : 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) lines++
  }
  return lines
}

/** JavaScript runs in the same opaque-origin sandbox as HTML previews. CSP
 *  blocks network access and nested browsing; the script can only interact with
 *  this isolated preview document. */
function withJavaScriptRunner(source: string, module: boolean): string {
  const encodedSource = JSON.stringify(source).replace(/</g, '\\u003c')
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data: blob:; form-action 'none'; base-uri 'none'"><style>body{margin:0;padding:16px;font:13px/1.5 ui-monospace,monospace;color:#1f2937;background:#fff}pre{white-space:pre-wrap;overflow-wrap:anywhere}.error{color:#b91c1c}.label{font:11px system-ui;color:#6b7280;margin-bottom:8px}</style></head><body><div class="label">Sandboxed JavaScript output</div><pre id="output"></pre><script>(()=>{const output=document.getElementById('output');const write=(kind,args)=>{const row=document.createElement('div');if(kind==='error')row.className='error';row.textContent=args.map(v=>{try{return typeof v==='string'?v:JSON.stringify(v)}catch{return String(v)}}).join(' ');output.appendChild(row)};const safeConsole={log:(...a)=>write('log',a),info:(...a)=>write('info',a),warn:(...a)=>write('warn',a),error:(...a)=>write('error',a),table:(...a)=>write('log',a),clear:()=>{output.replaceChildren()}};window.addEventListener('error',e=>write('error',[e.message]));window.addEventListener('unhandledrejection',e=>write('error',[e.reason]));window.console=safeConsole;const script=document.createElement('script');if(${module})script.type='module';script.textContent=${encodedSource};document.body.appendChild(script)})()</script></body></html>`
}

export function HtmlPreviewModal({
  name,
  kind,
  content,
  onClose,
  onDelete,
  docked = false,
  onExport,
  onEdit,
  assets = [],
}: {
  name: string
  kind: DocumentKind
  content: string
  onClose: () => void
  onDelete?: () => void
  docked?: boolean
  onExport?: () => void
  onEdit?: () => void
  assets?: { name: string; kind: string; content: string }[]
}) {
  const [runState, setRunState] = useState<{ name: string; kind: string; content: string; count: number } | null>(null)
  const runCount = runState?.name === name && runState.kind === kind && runState.content === content ? runState.count : 0
  const javascript = isJavaScript(kind) || /\.[cm]?js$/i.test(name)
  const stylesheet = kind.toLowerCase() === 'css' || /\.css$/i.test(name)
  const method = methodForKind(kind)
  const binary = method === 'binary'
  const markdown = isMarkdown(kind)
  const hasPreview = method === 'html' || markdown || stylesheet || javascript
  const [view, setView] = useState<{ name: string; kind: string; source: boolean } | null>(null)
  const source = !binary && (!hasPreview || (javascript && !runCount) || (
    view?.name === name && view.kind === kind ? view.source : stylesheet
  ))
  const interactive = !binary && !markdown && !source
  const lines = useMemo(() => binary ? 0 : lineCount(content), [binary, content])
  const { copy, copied, label } = useCopy(content)
  const media = useMemo(() => binarySource({ name, kind, content }), [name, kind, content])
  const [expanded, setExpanded] = useState(false)
  const [navigated, setNavigated] = useState(false)
  const split = docked && !expanded
  const title = useMemo(() => artifactTitle({ name, content, kind }), [name, content, kind])
  const srcDoc = useMemo(() => {
    if (binary || source) return ''
    if (methodForKind(kind) === 'html') {
      const html = withLocalAssets(previewSectionLinks(content, name), name, assets)
      // Static pages need no executable bootstrap under the site's script policy.
      return /<script\b|\son\w+\s*=/i.test(html) ? withBootstrap(html) : html
    }
    if (javascript) return withBootstrap(withJavaScriptRunner(content, /\.mjs$/i.test(name)))
    if (stylesheet) {
      const sheet = `data:text/css;charset=utf-8,${encodeURIComponent(content)}`
      return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${sheet}"></head>
<body><main class="container"><section class="card"><h1>Style preview</h1><p>Sample paragraph with <strong>bold text</strong> and a <a href="about:srcdoc#sample">link</a>.</p><label id="sample">Name <input placeholder="Sample text"></label> <button class="btn primary">Button</button></section></main></body></html>`
    }
    return ''
  }, [kind, name, content, javascript, assets, binary, stylesheet, source])
  const channel = useRef<MessagePort | null>(null)
  const latest = useRef(srcDoc)
  function restore() {
    setNavigated(false)
    channel.current?.postMessage({ type: 'preview', html: latest.current })
  }
  useLayoutEffect(() => {
    latest.current = srcDoc
    channel.current?.postMessage({ type: 'preview', html: srcDoc })
  }, [runCount, srcDoc])
  useLayoutEffect(() => () => {
    channel.current?.close()
    channel.current = null
  }, [interactive, name, kind])

  /** Open a local blob wrapper in a top-level tab without uploading anything.
   *
   *  SECURITY: a blob opened by the app inherits its origin. Keep the document
   *  inside an opaque-origin sandbox (never `allow-same-origin`) so agent HTML
   *  cannot access the app's storage. `noopener` also severs the opener. */
  const openInTab = () => {
    const doc = markdown ? '<pre>' + escapeHtml(content) + '</pre>' : srcDoc
    // Escape the document so it is inert as text inside the wrapper. The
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
      'referrerpolicy="no-referrer" data-sandbox="' + escapeHtml(sandboxUrl()) + '"></iframe>' +
      '<div hidden id="source">' + escaped + '</div><script src="' +
      escapeHtml(new URL('/sandbox-popup.js', location.href).href) + '"></script>'
    const blob = new Blob([wrapper], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  return (
    <div
      className={split ? 'artifact-dock flex min-h-0 min-w-0 flex-col bg-surface-0' : 'safe-overlay fixed inset-0 z-[60] flex flex-col bg-black/60 p-0 sm:p-3'}
      role="dialog"
      aria-modal={!split}
      aria-label={`Preview ${name}`}
      data-testid="artifact-preview"
      data-docked={split}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.stopPropagation()
        if (expanded) setExpanded(false)
        else onClose()
      }}
    >
      <div className={`mx-auto flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-surface-0 ${split ? '' : 'border border-surface-3 shadow-2xl sm:rounded-xl'}`}>
        <div className="artifact-toolbar flex shrink-0 items-center gap-1 border-b border-surface-2 px-2 py-2 sm:px-3">
          <div className="min-w-0 flex-1 px-1" title={name}>
            <div className="truncate text-sm font-medium text-ink-900">{title}</div>
            {docked && <div className="truncate text-[11px] text-ink-500">{source ? 'Source' : 'Preview'} · Saved on this device</div>}
          </div>
          {onExport && <button type="button" onClick={onExport} className="inline-flex items-center gap-1.5 rounded-lg border border-surface-3 px-2.5 py-1.5 text-xs font-medium text-ink-800 hover:bg-surface-2" aria-label={`Export ${name}`} title={`Export ${name}`} data-testid="preview-export"><Download size={14} /><span className="hidden sm:inline">Export</span></button>}
          {!binary && onEdit && <button type="button" onClick={() => { setExpanded(false); onEdit() }} className="rounded-lg p-2 text-ink-500 hover:bg-surface-2" title="Edit source" aria-label="Edit source"><Pencil size={15} /></button>}
          {!binary && !source && <button
            onClick={openInTab}
            className="rounded-lg p-2 text-ink-500 hover:bg-surface-2" aria-label="Open in a new tab"
            title="Open in a new tab"
            data-testid="preview-open-tab"
          >
            <ExternalLink size={16} />
          </button>}
          {docked && <button type="button" onClick={() => setExpanded((value) => !value)} className="rounded-lg p-2 text-ink-500 hover:bg-surface-2" title={expanded ? 'Return to chat' : 'Expand preview'} aria-label={expanded ? 'Return to chat' : 'Expand preview'}>
            {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>}
          {onDelete && (
            <button onClick={onDelete} className="rounded-lg p-1.5 text-ink-400 hover:bg-red-500/15 hover:text-red-600" title="Delete document" data-testid="preview-delete">
              <Trash2 size={16} />
            </button>
          )}
          <button onClick={onClose} className="rounded-lg p-1.5 text-ink-400 hover:bg-surface-2" title="Close preview" aria-label="Close preview" data-testid="preview-close">
            <X size={18} />
          </button>
        </div>
        {!binary && <div className="flex shrink-0 items-center gap-1 border-b border-surface-2 px-3 py-1.5 text-xs text-ink-600">
          {hasPreview && <div role="group" aria-label="Artifact view" className="flex items-center gap-1">
            {(!javascript || runCount > 0) && <button type="button" onClick={() => setView({ name, kind, source: false })} aria-pressed={!source} className="rounded-md px-2 py-1.5 hover:bg-surface-1 aria-pressed:bg-surface-2 aria-pressed:font-medium aria-pressed:text-ink-900">
              {stylesheet ? 'Sample' : javascript ? 'Output' : 'Preview'}
            </button>}
            <button type="button" onClick={() => setView({ name, kind, source: true })} aria-pressed={source} className="rounded-md px-2 py-1.5 hover:bg-surface-1 aria-pressed:bg-surface-2 aria-pressed:font-medium aria-pressed:text-ink-900">Source</button>
          </div>}
          <span className="ml-auto truncate px-1 text-[11px] tabular-nums text-ink-500">{lines.toLocaleString()} {lines === 1 ? 'line' : 'lines'}</span>
          {source && <button type="button" onClick={copy} aria-label="Copy source" title={label} className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-surface-2 hover:text-ink-900">
            {copied ? <Check size={14} /> : <Copy size={14} />}<span aria-live="polite">{label}</span>
          </button>}
          {javascript && <button type="button" onClick={() => {
            setView({ name, kind, source: false })
            setRunState({ name, kind, content, count: runCount + 1 })
          }} className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-brand-700" data-testid="artifact-run"><Play size={12} /> Run</button>}
        </div>}
        {interactive && navigated && <div role="status" className="flex items-center justify-between gap-2 bg-surface-1 px-3 py-2 text-xs text-ink-600">
          <span>The preview opened a link.</span>
          <button type="button" className="flex items-center gap-1 rounded-md px-2 py-1 font-medium text-ink-900 hover:bg-surface-2" onClick={restore}><RotateCcw size={14} /> Restore preview</button>
        </div>}
        <div className={`min-h-0 flex-1 overflow-auto ${source ? 'bg-surface-0' : binary || markdown ? 'bg-surface-0 p-5 sm:p-8' : 'bg-white'}`}>
          {binary ? <div data-testid="binary-preview" className="flex h-full flex-col items-center justify-center gap-4 text-center text-sm text-ink-700">
            {media?.type.startsWith('image/') ? <img alt={name} src={media.src} className="max-h-[75%] max-w-full object-contain" />
              : media?.type.startsWith('audio/') ? <audio controls src={media.src} className="max-w-full" />
                : media?.type.startsWith('video/') ? <video controls src={media.src} className="max-h-[75%] max-w-full" />
                  : <span>Export this file to open it in a compatible application.</span>}
            <span className="max-w-full break-all text-xs text-ink-500">{name} · {(media?.bytes.length ?? new Blob([content]).size).toLocaleString()} bytes</span>
          </div> : source ? (
            <pre dir="ltr" tabIndex={0} aria-label={`Source of ${name}`} className="m-0 min-w-full w-max select-text whitespace-pre p-4 font-mono text-[13px] leading-5 text-ink-800 [tab-size:4]"><code data-testid="artifact-source">{content}</code></pre>
          ) : markdown ? <div className="md mx-auto max-w-3xl text-ink-800"><Markdown content={content} /></div> : <iframe
            key={name + kind}
            title={name}
            // Scripts run (ordinary pages need them) but the frame stays an
            // opaque origin: no same-origin access to the app. Forms, modals,
            // popups and downloads are allowed because real pages use them; none
            // of them can reach host data from an opaque origin.
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
            referrerPolicy="no-referrer"
            src={sandboxUrl()}
            onLoad={event => {
              if (channel.current) return
              channel.current = connectSandbox(event.currentTarget, data => {
                if (data === 'ready') restore()
                if (data === 'loaded' || data === 'navigated') setNavigated(data === 'navigated')
              })
            }}
            onError={() => setNavigated(true)}
            className="block h-full w-full border-0"
            data-testid="preview-frame"
          />}
        </div>
      </div>
    </div>
  )
}
