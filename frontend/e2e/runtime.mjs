// Exercise the real local tool and React preview in a production Vite bundle.
// No app session, providers, screenshots, or persistent project data required.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright-core'
import { releaseCsp } from '../../workspace/scripts/release-csp.mjs'
import { pythonRuntime } from '../../workspace/scripts/python-runtime.mjs'

const android = process.argv.includes('--android')
const root = fileURLToPath(new URL('../../workspace/', import.meta.url))
const entry = join(root, 'runtime-check.jsx').replaceAll('\\', '/')
const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8')
const policies = [...headers.matchAll(/^  Content-Security-Policy: (.+)$/gm)].map(match => match[1].trim())
const csp = android ? releaseCsp() : policies[0]
const { output } = await build({
  root, configFile: false, envFile: false, logLevel: 'error',
  plugins: [react(), pythonRuntime(), {
    name: 'runtime-check',
    resolveId(id) { if (id === entry) return entry },
    load(id) {
      if (id !== entry) return
      return `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from './src/lib/theme'
import { HtmlPreviewModal } from './src/components/HtmlPreviewModal'
import { executeLocalTool } from './src/lib/localTools'
if (location.hostname === 'tauri.localhost') window.__TAURI_INTERNALS__ = {}
const root = createRoot(document.getElementById('root'))
window.preview = props => root.render(<ThemeProvider><HtmlPreviewModal {...props} onClose={() => {}} /></ThemeProvider>)
window.python = args => executeLocalTool('fixture', undefined, {tool_id:'run_python', request_id:'fixture', args})
`
    },
  }],
  build: { write: false, target: 'chrome105', rollupOptions: { input: entry } },
})
const assets = new Map(output.map(item => ['/' + item.fileName, item.code ?? item.source]))
const script = output.find(item => item.isEntry).fileName
for (const file of ['sandbox/index.html', 'sandbox-popup.js']) assets.set('/' + file, await readFile(join(root, 'public', file)))
assets.set('/index.html', `<!doctype html><html><meta charset="utf-8"><link rel="icon" href="data:,"><body><div id="root"></div><script type="module" src="/${script}"></script></body></html>`)
const server = createServer((req, res) => {
  const file = req.url.split('?')[0]
  const asset = assets.get(file)
  if (!asset) { res.writeHead(404); res.end(); return }
  if (file === '/index.html') res.setHeader('Content-Security-Policy', csp)
  if (!android && file === '/sandbox/index.html') {
    res.setHeader('Content-Security-Policy', policies[1])
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream')
  res.end(asset)
})
await new Promise(resolve => server.listen(android ? 38419 : 0, '127.0.0.1', resolve))
let browser
try {
  browser = android ? await chromium.connectOverCDP('http://127.0.0.1:39222') : await chromium.launch({ channel: 'msedge' })
  const page = android ? browser.contexts()[0].pages()[0] : await browser.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message.slice(0, 200)))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 220)) })
  const url = android ? 'https://tauri.localhost/index.html' : `http://127.0.0.1:${server.address().port}/index.html`
  await page.goto(url)
  await page.waitForFunction(() => !!window.python)
  const preview = props => page.evaluate(props => window.preview(props), props)
  const frame = page.frameLocator('[data-testid="preview-frame"]').frameLocator('iframe')
  const site = {
    name: 'app/index.html', kind: 'html',
    content: `<link rel="stylesheet" href='../styles/page.css?v=2'><p id="test">Pending</p><script>localStorage.setItem('n','42')</script><script src="./main.js"></script>`,
    assets: [
      { name: 'app/main.js', kind: 'js', content: `document.querySelector('#test').textContent='Ready '+localStorage.getItem('n')` },
      { name: 'styles/page.css', kind: 'css', content: '#test { color: rgb(11, 22, 33) }' },
    ],
  }
  await preview(site)
  await frame.getByText('Ready 42').waitFor()
  if (android) assert.equal(await page.getByTestId('preview-frame').getAttribute('src'), 'https://sing-sandbox.localhost/')
  await page.getByRole('button', {name:'Source', exact:true}).click()
  assert.equal(await page.getByTestId('artifact-source').textContent(), site.content)
  await page.getByRole('button', {name:'Preview', exact:true}).click()
  await frame.getByText('Ready 42').waitFor()
  assert.equal(await frame.locator('#test').evaluate(el => getComputedStyle(el).color), 'rgb(11, 22, 33)')
  assert.equal(await frame.locator('#test').evaluate(() => window.origin), 'null')
  assert.equal(await page.evaluate(() => localStorage.getItem('n')), null)
  await preview({ ...site, assets: [{ ...site.assets[0], content: site.assets[0].content.replace('Ready', 'Edited') }, { ...site.assets[1], content: '#test{color:rgb(1,2,3)}' }] })
  await frame.locator('#test').and(frame.getByText('Edited 42')).waitFor()
  assert.equal(await frame.locator('#test').evaluate(el => getComputedStyle(el).color), 'rgb(1, 2, 3)')
  await preview({ name:'style.css', kind:'css', content:'h1{color:rgb(1,2,3)}' })
  await page.getByRole('button', {name:'Sample', exact:true}).click()
  assert.equal(await frame.getByText('Style preview').evaluate(el => getComputedStyle(el).color), 'rgb(1, 2, 3)')
  await preview({ name:'hello.js', kind:'javascript', content:'const output=6*7; console.log(output)' })
  await page.getByText('const output=6*7; console.log(output)', {exact:true}).waitFor()
  await page.getByTestId('artifact-run').click()
  await frame.getByText('42', { exact:true }).waitFor()
  console.log('PASS isolated HTML, linked JavaScript and CSS, storage, standalone CSS and JS')
  const python = args => page.evaluate(args => window.python(args), args)
  const start = Date.now()
  const first = await python({ code: `import statistics\nprint(statistics.mean([40,44]),uploads['input.txt'],files_by_id['f']['name'])\nsingai_render_png('iVBORw0KGgo=')`, _attachments: { 'input.txt': { id:'f', name:'input.txt', text:'ok' } } })
  assert.equal(first.ok, true, first.error)
  assert.equal(first.stdout, '42 ok input.txt\n')
  assert.equal(first.images[0].mime, 'image/png')
  console.log('Cold Python call (ms)', Date.now() - start)
  const failure = await python({ code:'raise ValueError("example")' })
  assert.match(failure.error, /ValueError: example/)
  const timeout = await python({ code:'while True: pass', timeout_seconds:1 })
  assert.match(timeout.error, /exceeded its 1s/)
  const retry = await python({ code:'print("x"*9000)', max_output_chars:1000 })
  assert.equal(retry.stdout.length, 1000)
  assert.match(retry.stderr, /truncated/)
  const wasm = '/runtime/python/pyodide.asm.wasm'
  const original = assets.get(wasm)
  assets.set(wasm, '<!doctype html><title>App fallback</title>')
  const missing = await python({code:'print(123)'})
  assert.match(missing.error, /pyodide.asm.wasm is missing or invalid/)
  assets.set(wasm, original)
  if (process.argv.includes('--packages')) {
    const result = await python({code:'import numpy as np\nprint(np.array([20, 22]).sum())', packages:['numpy']})
    assert.equal(result.stdout, '42\n', result.error)
    console.log('PASS optional numpy installation and execution')
  }
  assert.deepEqual(errors, [])
  assert.equal(await page.locator('iframe[title="Python sandbox"]').count(), 0)
  console.log('PASS Python, uploads, PNG transport, exceptions, hard timeout, retry and output limits')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
