// Exercise the real UI, SSE decoder, local tool bridge, IndexedDB and sandbox
// against a deterministic provider fixture. No account or provider credentials.
import assert from 'node:assert/strict'
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { installLocalFixtures } from './local-fixtures.mjs'
import { build, createServer, preview } from 'vite'

const production = process.argv.includes('--production')
const tmp = await mkdtemp(join(tmpdir(), 'sing-website-'))
const screenshots = process.env.SING_E2E_SCREENSHOTS ?? tmp
await mkdir(screenshots, { recursive: true })
const prompt = 'Make a website about Miriams Bees, my Honey Business, one page.'
const pageHtml = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Miriams Bees</title>
<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui;color:#3d2915;background:#fff9ea}a{color:inherit;text-decoration:none}nav{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:24px 6%;border-bottom:1px solid #e6d9b9;font-size:14px}nav b{font:600 1.35rem Georgia;margin-right:auto}section{min-height:100vh;padding:12% 7%}h1,h2{font:normal clamp(2.6rem,7vw,5rem)/1.04 Georgia;letter-spacing:-.05em;margin:16px 0}h1 i{color:#995006}p{max-width:33ch}em{border-bottom:1px dashed}small{font:600 11px system-ui;letter-spacing:2px;color:#8c4a09}.order{display:inline-block;padding:.7em 1.25em;border-radius:2rem;background:#392718;color:white}#start{min-height:75vh;display:grid;align-items:center;grid-template-columns:1.1fr 1fr;gap:3%}svg{width:100%}#honey{background:#f6e7bd}#order{background:#47301a;color:white}@media(max-width:540px){#start{grid-template-columns:1fr}svg{max-width:180px;margin:auto}nav b{font-size:1rem}nav{padding:16px 5%;font-size:12px}}
</style></head><body>
<nav><b>Miriams Bees</b><a href="#honey">Our Honey</a><a class="order" href="#order">Order</a></nav>
<section id="start"><div><small>MIRIAMS BEES</small><h1>A spoonful<br>of <i>honey.</i></h1><p>Swirl it into tea, drizzle it over toast, or share a jar with someone you love.</p><a class="order" href="#order">Order honey ↗</a></div>
<svg viewBox="0 0 300 350" role="img" aria-label="Illustration of a honey jar and a bee"><circle cx="145" cy="174" r="143" fill="#fae5ad"/><ellipse fill="#cf9342" opacity=".25" cx="153" cy="300" rx="105" ry="13"/><g stroke="#513017" stroke-width="3"><path d="M83 109h135v25q19 10 19 29v108q0 29-29 29H93q-29 0-29-29V163q0-19 19-29z" fill="#e09a25"/><path d="M80 125h141M76 142h147M64 175h173v79H64z" fill="#fff7de"/><rect x="75" y="91" width="151" height="28" rx="8" fill="#563a22"/><path d="M80 270q0 13 12 13M82 165v-8" fill="none" stroke-linecap="round" stroke="#fff0bc" stroke-width="8"/><g transform="translate(205 51) rotate(26)"><ellipse rx="11" ry="19" cy="-16" fill="white"/><ellipse rx="20" ry="12" fill="#ffc94e"/><path d="M-8-11v21m12-21v22" stroke-width="6"/><circle cx="16" r="5" fill="#513017"/></g></g><text x="150" y="208" fill="#513017" font-family="Georgia" text-anchor="middle" font-size="21">Miriams Bees</text><text x="150" y="232" font-family="system-ui" text-anchor="middle" font-size="10" letter-spacing="4">HONEY</text></svg></section>
<section id="honey"><small>EXAMPLE JAR</small><h2>Our Honey</h2><p>For your breakfast table</p><em data-placeholder="Size">[Add jar size]</em> · <em data-placeholder="Price">[Add price]</em><p><a href="#order">Order a jar →</a></p></section>
<section id="order"><h2>Order honey</h2><p><em data-placeholder="Contact">[Add contact details]</em></p><p><em data-placeholder="Pickup">[Add pickup or delivery details]</em></p><a href="#start">Back to top ↑</a><br><a href="about:blank">Leave preview</a></section>
</body></html>`
const answer = 'Your **Miriams Bees** website is ready to preview. The *dashed, italic text* marks details to fill in.\n\n- **Jars** — sizes and prices\n- **Your story** — how you got started\n- **Ordering** — how to contact you and arrange pickup\n\nSend whichever details you have and I’ll update the page.'
const endpoints = {
  '/api/auth/session': { user: { username: 'Miriam', name: 'Miriam', id: 22, email_verified: true, onboarding_completed: true, email: 'demo@example.test' } },
  '/api/models': [{ id: 1, full_id: 'auto', display_name: 'Auto', input_modalities: ['text', 'image'] }],
  '/api/limits': { unlimited: true, max_concurrent_generations: 1 },
}
let stream
let saved
const event = (name, value) => stream.write(`event: ${name}\ndata: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
function api(server) {
  server.middlewares.use(async (request, response, next) => {
    const path = request.url.split('?')[0]
    if (!path.startsWith('/api/')) return next()
    let body = ''
    for await (const chunk of request) body += chunk
    if (path === '/api/chat/infer') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' })
      response.flushHeaders()
      stream = response
      return
    }
    if (path === '/api/chat/tool-result') saved = JSON.parse(body).result
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(endpoints[path] ?? []))
  })
}
const shared = { envFile: false, logLevel: 'error', define: { 'import.meta.env.VITE_API_BASE_URL': '""', 'import.meta.env.VITE_LOCAL_CHAT': '"1"' } }
const mocks = { name: 'local-fixture', configureServer: api, configurePreviewServer: api }
const settings = { host: '127.0.0.1', port: 0, strictPort: true, open: false }
const headers = Object.fromEntries((await readFile('public/_headers', 'utf-8')).replaceAll('\r\n', '\n').split('\n/*\n').at(-1).split('\n\n')[0].split('\n')
  .map((line) => /^  ([\w-]+): (.+)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value]))
const existing = process.argv.includes('--existing')
const bundle = { outDir: existing ? 'dist' : join(tmp, 'dist'), emptyOutDir: false }
let server, browser
try {
  if (production) {
    assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/)
    if (!existing) await build({ ...shared, build: bundle })
    server = await preview({ ...shared, plugins: [mocks], build: bundle, preview: { ...settings, headers } })
  } else {
    server = await createServer({ ...shared, plugins: [mocks], server: settings })
    await server.listen()
  }
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  if (production) await installLocalFixtures(page, origin)
  page.setDefaultTimeout(10000)
  const issues = []
  page.on('pageerror', error => issues.push(error.message))
  const until = async (condition, label) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(label + ' timed out. ' + (await page.locator('body').innerText()).slice(-500))
  }
  await page.goto(origin + '/#/')
  const input = page.getByLabel('Message Sing AI', { exact: true })
  await input.fill(prompt)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await until(() => stream, 'Chat stream')
  await page.getByTestId('turn-progress').getByText('Thinking', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /draft your site|writing the website|waiting for a response/i)
  for (const lines of [8, 9]) {
    event('tool_progress', { index: 0, name: 'create_artifact', file: 'bees.html', lines })
    await page.getByTestId('tool-progress').filter({ hasText: `${lines} lines` }).waitFor()
    assert.match(await page.getByTestId('tool-progress').innerText(), /bees\.html/)
  }
  await page.screenshot({ path: join(screenshots, 'file-progress.png') })
  const args = { name: 'bees.html', kind: 'html' }
  event('tool', { id: 't', name: 'create_artifact', args, status: 'start' })
  event('client_tool_request', { request_id: 'r', tool_call_id: 't', tool_id: 'create_artifact', args: { ...args, content: pageHtml } })
  await until(() => saved, 'Save')
  assert(!saved.error, JSON.stringify(saved))
  event('tool', { id: 't', name: 'create_artifact', status: 'success', result: JSON.stringify(saved) })
  await page.getByTestId('preview-frame').waitFor()
  event('done', { status: 'success', content: answer, finish_reason: 'stop' })
  stream.end()
  await page.getByTestId('artifact-card').waitFor()
  await page.locator('.chat-prose').getByText(/Miriams Bees/).first().waitFor()
  const box = await page.getByTestId('artifact-card').boundingBox()
  const prose = await page.locator('.chat-prose').first().boundingBox()
  assert(prose.y - box.y - box.height >= 12, 'Enough space after the artifact')
  assert.equal(await page.getByTestId('workspace-panel').count(), 0)
  const frame = page.frameLocator('[data-testid="preview-frame"]')
  await frame.getByRole('link', { name: 'Our Honey' }).click()
  await untilAsyncAnchor()
  async function untilAsyncAnchor() {
    const preview = page.frames().find(f => f !== page.mainFrame() && f.url().startsWith('about:srcdoc'))
    assert(preview, 'isolated preview')
    await preview.waitForFunction(() => window.scrollY > 50 && location.hash === '#honey')
  }
  await frame.getByRole('link', { name: 'Order a jar', exact: false }).click()
  await frame.getByRole('link', { name: /Back to top/ }).click()
  await page.screenshot({ path: join(screenshots, 'website.png') })
  await page.getByLabel('Expand preview').click()
  await page.getByLabel('Return to chat').click()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('preview-export').click()])
  assert.match(download.suggestedFilename(), /bees\.html/i)
  assert.match(await readFile(await download.path(), 'utf8'), /href="#honey"/)
  await page.getByTestId('preview-close').click()
  await page.reload()
  await page.getByTestId('artifact-card').click()
  await page.getByTestId('preview-frame').waitFor()
  await page.frameLocator('[data-testid=preview-frame]').getByRole('link', { name: 'Our Honey' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('preview-close').click()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(issues, [])
  console.log('PASS', production ? 'production' : 'development', 'website preview, navigation, export and reload')
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0]
  if (page) {
    console.log(page.frames().map(f => f.url()), (await page.locator('body').innerText()).slice(0, 750))
    await page.screenshot({ path: join(screenshots, 'website-failure.png') })
  }
  throw error
} finally {
  stream?.end()
  await browser?.close()
  await server?.close()
  await rm(tmp, { recursive: true, force: true })
}
