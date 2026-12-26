import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve, extname } from 'node:path'
import { chromium } from 'playwright-core'

// Exercise production bundles with their real response headers, no live accounts.
const repo = resolve(import.meta.dirname, '../..')
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.md': 'application/agent-skills+md' }
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const app of ['frontend', 'workspace']) {
    const root = resolve(repo, app, 'dist')
    const headerText = app === 'frontend' ? await readFile(resolve(root, '_headers'), 'utf8') : ''
    const headers = Object.fromEntries([...headerText.matchAll(/^  (Content-Security-Policy(?:-Report-Only)?): (.+)$/gm)].map(m => [m[1], m[2].trim()]))
    const server = createServer(async (req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
      const file = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname))
      if (!file.startsWith(root + '/') && !file.startsWith(root + '\\')) { res.writeHead(403).end(); return }
      try { const body = await readFile(file); res.writeHead(200, { ...headers, 'Content-Type': mime[extname(file)] || 'application/octet-stream' }); res.end(body) }
      catch { res.writeHead(404).end() }
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const base = 'http://127.0.0.1:' + server.address().port
    try {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        const context = await browser.newContext({ viewport })
        const page = await context.newPage()
        const errors = [], failed = [], requests = []
        page.on('pageerror', e => errors.push(e.message))
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
        page.on('response', r => { if (r.status() >= 400) failed.push(r.url() + ' ' + r.status()) })
        page.on('request', r => requests.push(r.url()))
        let releaseSession
        const sessionGate = new Promise(r => { releaseSession = r })
        await page.route('**/api/auth/session', async route => { await sessionGate; await route.fulfill({status: 204}) })
        await page.goto(base, {waitUntil: 'domcontentloaded'})
        const start = page.getByRole('link', { name: 'Get started' })
        await start.waitFor()
        const capture = async name => {
          if (app === 'frontend' && process.env.SING_E2E_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.SING_E2E_SCREENSHOTS, name + viewport.width + '.png'), fullPage: true })
        }
        await capture('home')
        for (const name of ['Plan', 'Write', 'Build']) {
          await page.getByRole('button', { name, exact: true }).click()
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.welcome-output').scrollHeight <= document.querySelector('.welcome-output').clientHeight + 1))
        }
        await start.click()
        assert.equal(await page.getByRole('button', {name: /Checking your session/}).isDisabled(), true)
        releaseSession()
        const submit = page.getByRole('button', {name: 'Start chatting'})
        await submit.waitFor()
        assert(await submit.isEnabled())
        assert(!/What will you use it for|Personality/.test(await page.locator('body').innerText()))
        await capture('setup')
        assert.equal(await page.locator('link[rel="stylesheet"]').count(), 0, 'entry CSS is inline')
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow')
        assert(!requests.some(url => url.includes('/auth/me')), 'no anonymous /auth/me request')
        assert(!requests.some(url => /\/api-[^/]+\.js/.test(url)), 'full API module stays deferred on first paint')
        assert.deepEqual(errors, [])
        assert.deepEqual(failed, [])
        console.log(app + ' ' + viewport.width + 'px: landing page, examples and setup, disabled pending action, quiet session, inline CSS, no overflow/errors: PASS')
        await context.close()
      }
      if (app === 'frontend') {
        const manifest = await (await fetch(base + '/.well-known/ard.json')).json()
        for (const entry of manifest.entries) {
          assert(entry.identifier && entry.displayName && entry.representativeQueries.length)
          assert.equal(entry.type, 'application/agent-skills+md')
          const guide = await fetch(base + new URL(entry.url).pathname)
          assert.equal(guide.status, 200)
          assert((await guide.text()).startsWith('---'))
        }
        console.log('ARD fields and local resource availability: PASS')
      }
    } finally { await new Promise(r => server.close(r)) }
  }
} finally { await browser.close() }
