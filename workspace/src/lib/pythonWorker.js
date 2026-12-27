/* global importScripts, loadPyodide */
// Loaded as a classic worker in the opaque sandbox. Never run generated code
// on the app thread or reuse interpreter state between chats.
self.onmessage = async ({ data }) => {
  const { runtime, code, packages, uploads, artifacts, omittedArtifacts, maxOutputChars } = data
  const base = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/'
  const network = self.fetch.bind(self)
  const send = self.postMessage.bind(self)
  try {
    self.fetch = (resource, init) => {
      const url = typeof resource === 'string' ? resource : resource.url ?? String(resource)
      const name = url.startsWith(base) ? url.slice(base.length) : ''
      if (Object.hasOwn(runtime, name)) {
        const mime = name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.json') ? 'application/json' : 'application/zip'
        return Promise.resolve(new Response(runtime[name], { headers: { 'Content-Type': mime } }))
      }
      if (!packages.length) return Promise.reject(new Error('Network access is disabled'))
      return network(resource, { ...init, credentials: 'omit' })
    }
    for (const source of [runtime['pyodide.js'], runtime['pyodide.asm.js']]) {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      try { importScripts(url) } finally { URL.revokeObjectURL(url) }
    }
    const py = await loadPyodide({ indexURL: base })
    if (packages.length) {
      send('installing')
      await py.loadPackage('micropip')
      py.globals.set('_packages_json', JSON.stringify(packages))
      await py.runPythonAsync('import json, micropip\nawait micropip.install(json.loads(_packages_json))')
    }
    self.fetch = () => Promise.reject(new Error('Network access is disabled during execution'))
    py.globals.set('_input', JSON.stringify({ code, uploads, artifacts, omittedArtifacts, limit: maxOutputChars }))
    send({ ready: true })
    const output = await py.runPythonAsync(`
import contextlib, io, traceback, json, base64
_request = json.loads(_input)
_remaining = _request['limit']
_truncated = False
class Output(io.StringIO):
    def write(self, value):
        global _remaining, _truncated
        kept = value[:_remaining]
        _remaining -= len(kept)
        _truncated |= len(kept) < len(value)
        super().write(kept)
        return len(value)
_out, _err = Output(), Output()
_images = []
def singai_render_png(data_b64):
    base64.b64decode(data_b64, validate=True)
    if len(_images) < 4 and sum(len(i['b64_json']) for i in _images) + len(data_b64) <= 96 * 1024:
        _images.append({'b64_json': data_b64, 'mime': 'image/png'})
    else:
        print('Image exceeds inline limit', file=_err)
    return 'data:image/png;base64,' + data_b64
_uploads = _request['uploads']
_scope = {'__name__': '__main__', 'singai_render_png': singai_render_png,
    'uploads': {k: v.get('text', '') if isinstance(v, dict) else v for k,v in _uploads.items()},
    'files_by_id': {v['id']: v for v in _uploads.values() if isinstance(v, dict) and v.get('id')},
    'artifacts': _request['artifacts'], 'omitted_artifacts': _request.get('omittedArtifacts', [])}
_ok = True
with contextlib.redirect_stdout(_out), contextlib.redirect_stderr(_err):
    try:
        exec(compile(_request['code'], '<user>', 'exec'), _scope)
    except BaseException:
        _ok = False
        traceback.print_exc()
json.dumps({'ok': _ok, 'stdout': _out.getvalue(), 'stderr': _err.getvalue() + ('\\n[Output truncated]' if _truncated else ''), 'images': _images})
`)
    const result = JSON.parse(output)
    if (!result.ok) result.error = result.stderr || 'Python execution failed'
    // Escaped or multibyte output may take more space than its character count.
    const size = () => new TextEncoder().encode(JSON.stringify(result)).length
    while (size() > 126 * 1024 && result.images.length) result.images.pop()
    if (!result.images.length) delete result.images
    while (size() > 126 * 1024) {
      for (const key of ['stdout', 'stderr', 'error']) {
        if (result[key]) result[key] = result[key].slice(0, Math.floor(result[key].length / 2)) + '…'
      }
    }
    send(result)
  } catch (error) { send({ ok: false, error: String(error) }) }
}
