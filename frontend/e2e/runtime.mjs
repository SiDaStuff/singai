// Exercise the real local tool and React preview in a production Vite bundle.
// No app session, providers, screenshots, or persistent project data required.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { chromium } from 'playwright-core'
import { releaseCsp } from '../../workspace/scripts/release-csp.mjs'
import { pythonRuntime } from '../../workspace/scripts/python-runtime.mjs'

const android = process.argv.includes('--android')
const root = fileURLToPath(new URL('../../workspace/', import.meta.url))
const entry = join(root, 'runtime-check.jsx').replaceAll('\\', '/')
const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8')
const policies = [...headers.matchAll(/^  Content-Security-Policy: (.+)$/gm)].map(match => match[1].trim())
const csp = android || process.argv.includes('--native-csp') ? releaseCsp() : policies[0]
const { output } = await build({
  root, configFile: false, envFile: false, logLevel: 'error',
  plugins: [react(), tailwindcss(), pythonRuntime(), {
    name: 'runtime-check',
    resolveId(id) { if (id === entry) return entry },
    load(id) {
      if (id !== entry) return
      return `
import React from 'react'
import './src/index.css'
import { RichContent } from './src/lib/richContent'
import { MarkdownImpl } from './src/components/MarkdownImpl'
import { SubagentTaskCard } from './src/components/SubagentTaskCard'
import { putAttachment } from './src/lib/storage/attachments'
import { getDocument } from './src/lib/storage/documents'

import { createRoot } from 'react-dom/client'
import { ThemeProvider } from './src/lib/theme'
import { HtmlPreviewModal } from './src/components/HtmlPreviewModal'
import { executeLocalTool } from './src/lib/localTools'
if (location.hostname === 'tauri.localhost') window.__TAURI_INTERNALS__ = {}
const root = createRoot(document.getElementById('root'))
window.preview = props => root.render(<ThemeProvider><HtmlPreviewModal {...props} onClose={() => {}} /></ThemeProvider>)
window.python = args => executeLocalTool('fixture', 'fixture-chat', {tool_id:'run_python', request_id:'fixture', args})
window.seed = async files => { for (const file of files) await putAttachment(file.accountId || 'fixture', { ...file, accountId:file.accountId || 'fixture', conversationId:file.conversationId || 'fixture-chat', blob:new Blob([new Uint8Array(file.bytes)],{type:file.mime}), size:file.bytes.length, kind:'upload', createdAt:Date.now() }) }
window.readArtifact = name => getDocument('fixture', name, 'fixture-chat')
window.rich = content => root.render(<ThemeProvider><RichContent.Provider value={{accountId:'fixture',conversationId:'fixture-chat',previewFile:name => () => document.body.dataset.opened = name}}><div className="md" style={{padding:16}}><MarkdownImpl content={content} /></div></RichContent.Provider></ThemeProvider>)
window.task = () => root.render(<ThemeProvider><div style={{padding:16}}><ul><SubagentTaskCard id="a" title={'Independently review beginner mixing and mastering pitfalls '.repeat(15)} modelLabel="Automatic model" status="active" startedAt={Date.now()-14000} onClick={()=>{}} /></ul></div></ThemeProvider>)

`
    },
  }],
  build: { write: false, target: 'chrome105', rollupOptions: { input: entry } },
})
const assets = new Map(output.map(item => ['/' + item.fileName, item.code ?? item.source]))
const script = output.find(item => item.isEntry).fileName
const css = output.filter(item => item.fileName.endsWith('.css')).map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('')
for (const file of ['sandbox/index.html', 'sandbox/media.html', 'sandbox-popup.js']) assets.set('/' + file, await readFile(join(root, 'public', file)))
assets.set('/index.html', `<!doctype html><html><meta charset="utf-8"><link rel="icon" href="data:,"><body>${css}<div id="root"></div><script type="module" src="/${script}"></script></body></html>`)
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
  res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'application/octet-stream')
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
  await page.evaluate(() => window.seed([{ id:'f',name:'input.txt',mime:'text/plain',bytes:[111,107] }, {id:'audio', name:'sample.mp3', mime:'audio/mpeg',bytes:[73,68,51,0,255,128,1,2]}, {id:'private', name:'private.mp3',mime:'audio/mpeg',bytes:[9],accountId:'someone-else'}, {id:'other',name:'other.mp3',mime:'audio/mpeg',bytes:[8],conversationId:'other-chat'}]))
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
  assert.equal(retry.stdout.length, 9001)
  assert.equal(retry.stderr, '')
  const binary = await python({code: "from pathlib import Path\nassert 'private.mp3' not in upload_paths and 'other.mp3' not in upload_paths\ndata=Path(upload_paths['sample.mp3']).read_bytes()\nassert data == bytes([73,68,51,0,255,128,1,2])\nPath('/outputs/edited.mp3').write_bytes(data[::-1])\nPath('/outputs/report.csv').write_text('size,bytes\\nfile,8\\n')\nprint('exported')"})
  assert.equal(binary.ok, true, binary.error)
  assert.equal(binary.files.length, 2)
  assert.equal(binary.files.some(file => 'bytes' in file || 'content' in file), false)
  const saved = await page.evaluate(() => window.readArtifact('edited.mp3'))
  assert.deepEqual([...Buffer.from(saved.content.split(',')[1], 'base64')], [2,1,128,255,0,51,68,73])
  const reread = await python({code: "from pathlib import Path\nprint(list(Path(artifact_paths['edited.mp3']).read_bytes()))"})
  assert.equal(reread.stdout, '[2, 1, 128, 255, 0, 51, 68, 73]\n')
  console.log('PASS original binary uploads, account/chat isolation, output artifacts and exact byte round trip')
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
  if (!android) {
    await page.evaluate(() => window.task())
    for (const width of [320, 480, 1100]) {
      await page.setViewportSize({width,height:800})
      const row = page.getByTestId('agent-task-card')
      const layout = await row.evaluate(el => {
        const status = el.querySelector('.agent-task-status')
        const rect = status.getBoundingClientRect()
        const range = document.createRange(); range.selectNodeContents(status)
        return { nowrap:getComputedStyle(status).whiteSpace, lines:range.getClientRects().length, right:rect.right, width:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth }
      })
      assert.equal(layout.nowrap, 'nowrap')
      assert.equal(layout.lines, 1)
      assert.ok(layout.right <= layout.width, JSON.stringify(layout))
      assert.ok(layout.scroll <= layout.width, JSON.stringify(layout))
    }
    await page.evaluate(() => window.rich('[Get file](#artifact/edited.mp3)\n\n![Listen](#attachment/sample.mp3)'))
    await page.getByRole('button',{name:'Open artifact'}).click()
    assert.equal(await page.evaluate(() => document.body.dataset.opened), 'edited.mp3')
    await page.locator('audio').waitFor()
    assert.match(await page.locator('audio').getAttribute('src'), /^blob:/)
    let remote = 0
    await page.route('https://media.example/cover.png', route => {
      remote++
      assert.equal(route.request().headers()['cookie'], undefined)
      assert.equal(route.request().headers()['referer'], undefined)
      return route.fulfill({status:200, headers:{'Access-Control-Allow-Origin':'*'}, contentType:'image/png', body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64')})
    })
    await page.evaluate(() => window.rich('![Cover](https://media.example/cover.png)'))
    await page.getByRole('button',{name:/Load image preview/}).waitFor()
    assert.equal(remote, 0)
    await page.getByRole('button',{name:/Load image preview/}).click()
    await page.frameLocator('iframe').locator('img').waitFor()
    assert.equal(remote, 1)
    assert.equal(await page.frameLocator('iframe').locator('img').evaluate(() => window.origin), 'null')
    console.log('PASS responsive task rows, artifact openers, inline audio and click-to-load opaque external previews')
  }
  assert.deepEqual(errors, [])
  assert.equal(await page.locator('iframe[title="Python sandbox"]').count(), 0)
  console.log('PASS Python, uploads, PNG transport, exceptions, hard timeout, retry and complete output')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
