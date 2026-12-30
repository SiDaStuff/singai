/* global importScripts, loadPyodide */
// Each call owns an opaque worker and a fresh filesystem. No app credentials.
self.onmessage = async ({ data }) => {
  const { runtime, code, packages, files = [], artifacts = {}, warnings = [] } = data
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
    for (const path of ['/uploads', '/artifacts', '/outputs']) py.FS.mkdirTree(path)
    const mounted = []
    const used = new Set()
    for (const file of files) {
      // Control characters in untrusted filenames must not become filesystem paths.
      // eslint-disable-next-line no-control-regex
      let name = file.name.replaceAll('\\', '/').split('/').pop().replace(/[\x00-\x1f\x7f]/g, '_') || 'file'
      if (name === '.' || name === '..') name = 'file'
      let path = '/' + file.directory + '/' + name
      let serial = 1
      while (used.has(path)) path = '/' + file.directory + '/' + serial++ + '-' + name
      used.add(path)
      py.FS.writeFile(path, file.bytes)
      mounted.push({ id: file.id, name: file.name, mime: file.mime, size: file.bytes.length, path, directory: file.directory })
    }
    py.FS.chdir('/outputs')
    py.globals.set('_input', JSON.stringify({ code, files: mounted, artifacts, warnings }))
    send({ ready: true })
    const output = await py.runPythonAsync(`
import contextlib, io, traceback, json, base64, os, shutil
_request = json.loads(_input)
_out, _err = io.StringIO(), io.StringIO()
_images = []
def singai_render_png(data_b64):
    base64.b64decode(data_b64, validate=True)
    _images.append({'b64_json': data_b64, 'mime': 'image/png'})
    return 'data:image/png;base64,' + data_b64
def singai_export_file(path, name=None):
    source = os.path.realpath(os.fspath(path))
    target = os.path.realpath(os.path.join('/outputs', name or os.path.basename(source)))
    if not target.startswith('/outputs/'):
        raise ValueError('Output filename must stay inside /outputs')
    os.makedirs(os.path.dirname(target), exist_ok=True)
    if source != target:
        shutil.copyfile(source, target)
    return target
_uploads = [f for f in _request['files'] if f['directory'] == 'uploads']
_upload_text = {}
for f in _uploads:
    try:
        with open(f['path'], 'r', encoding='utf-8') as handle:
            _upload_text[f['name']] = handle.read()
    except (UnicodeError, OSError):
        pass
_scope = {'__name__': '__main__', 'singai_render_png': singai_render_png,
    'singai_export_file': singai_export_file, 'uploads': _upload_text,
    'files_by_id': {f['id']: f for f in _uploads},
    'upload_paths': {f['name']: f['path'] for f in _uploads},
    'artifact_paths': {f['name']: f['path'] for f in _request['files'] if f['directory'] == 'artifacts'},
    'artifacts': _request['artifacts'], 'artifact_warnings': _request['warnings'], 'omitted_artifacts': []}
_ok = True
with contextlib.redirect_stdout(_out), contextlib.redirect_stderr(_err):
    try:
        exec(compile(_request['code'], '<user>', 'exec'), _scope)
    except BaseException:
        _ok = False
        traceback.print_exc()
json.dumps({'ok': _ok, 'stdout': _out.getvalue(), 'stderr': _err.getvalue(), 'images': _images})
`)
    const result = JSON.parse(output)
    result.files = []
    if (warnings.length) result.warnings = warnings
    const visit = (dir) => {
      for (const name of py.FS.readdir(dir)) {
        if (name === '.' || name === '..') continue
        const path = dir + '/' + name
        const stat = py.FS.lstat(path)
        if (py.FS.isDir(stat.mode)) visit(path)
        else if (py.FS.isFile(stat.mode)) result.files.push({ name: path.slice('/outputs/'.length), bytes: py.FS.readFile(path) })
      }
    }
    visit('/outputs')
    if (!result.ok) result.error = result.stderr || 'Python execution failed'
    if (!result.images.length) delete result.images
    send(result, result.files.map(file => file.bytes.buffer))
  } catch (error) { send({ ok: false, error: String(error) }) }
}
