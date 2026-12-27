// From workspace, run npm run build && node src/lib/__tests__/updates.e2e.mjs
// Uses frontend's existing Playwright dependency and a local Tauri fixture.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { preview } from 'vite'
const { chromium } = createRequire(new URL('../../../../frontend/package.json', import.meta.url))('playwright-core')
const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false }, logLevel: 'error' })
let browser
try {
  browser = await chromium.launch({ channel: 'msedge' })
  for (const android of [false, true]) {
    const page = await browser.newPage(android ? { userAgent: 'Android', viewport: { width: 390, height: 844 } } : { viewport: { width: 1320, height: 740 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(8000)
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window)
      const user = { name: 'Alex', username: 'Alex', id: 8, email_verified: true, onboarding_completed: true }
      const endpoints = {
        '/api/auth/session': { user }, '/api/models': [{ full_id: 'auto', input_modalities: ['text', 'image'], context_window: 200000 }],
        '/api/limits': { max_concurrent_generations: 3 },
      }
      window.fetch = (url, options) => {
        const path = new URL(url, location.href).pathname
        if (!path.startsWith('/api/')) return fetch(url, options)
        if (path === '/api/chat/infer') {
          const stream = new ReadableStream({ start(controller) {
            window.finishChat = () => {
              controller.enqueue(new TextEncoder().encode('event: done\ndata: {"status":"success","content":"Finished","finish_reason":"stop"}\n\n'))
              controller.close()
            }
          } })
          return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
        }
        return Promise.resolve(Response.json(endpoints[path] ?? []))
      }
      const events = new Map()
      window.calls = []
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: event => events.delete(event) }
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
        transformCallback: cb => cb,
        async invoke(command, args) {
          if (command.startsWith('workspace_')) window.calls.push([command, args])
          if (command === 'plugin:app|version') return '0.1.3'
          if (command === 'plugin:event|listen') events.set(args.event, args.handler)
          if (command === 'workspace_check_update') return { version: '0.1.4', notes: 'Test release notes', manual: false }
          if (command === 'workspace_download_update') {
            events.get('workspace-update-progress')({ payload: { downloaded: 456, total: 1000 } })
            await new Promise(resolve => { window.finishDownload = resolve })
          }
          if (command === 'workspace_install_update' && window.denied) throw 'Allow Workspace to install updates.'
          return []
        },
      }
    })
    const button = name => page.getByRole('button', { name, exact: true })
    const input = page.getByLabel('Message Sing AI', { exact: true })
    const banner = page.getByTestId('update-banner')
    try {
      await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/#/')
      if (android) await button('Open sidebar').click()
      await banner.getByText('Downloading · 45%').waitFor()
      await page.evaluate(() => window.finishDownload())
      const label = android ? 'Install update' : 'Restart to update'
      await button(label).waitFor()
      if (android) await button('Close sidebar').click()
      if (!android) {
        await input.fill('Long task')
        await input.press('Enter')
        await page.waitForFunction(() => !!window.finishChat)
        await button('New chat').click()
        assert(await button(label).isDisabled(), 'install must stay disabled during a background generation')
        await page.evaluate(() => window.finishChat())
        await page.waitForFunction(() => !document.querySelector('[data-testid="update-banner"] button:disabled'))
      }
      await input.fill('Draft before restart')
      await page.locator('input[type=file][multiple]').first().setInputFiles({ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample') })
      await page.getByText('test.txt', { exact: true }).first().waitFor()
      if (android) await button('Open sidebar').click()
      await banner.getByTitle('Open update settings').click()
      const settings = page.getByRole('dialog', { name: 'Settings' })
      await settings.getByText('Test release notes').waitFor()
      assert.equal(await settings.getByRole('combobox').inputValue(), 'stable')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      const install = settings.getByRole('button', { name: label })
      if (android) {
        await page.evaluate(() => { window.denied = true })
        await install.click()
        await settings.getByText('Allow Workspace to install updates.').waitFor()
        await page.evaluate(() => { window.denied = false })
      }
      await install.click()
      await page.waitForFunction(n => window.calls.length === n, android ? 4 : 3)
      assert.deepEqual(await page.evaluate(() => window.calls.slice(0, 3)), [
        ['workspace_check_update', { channel: 'stable' }], ['workspace_download_update', { version: '0.1.4' }],
        ['workspace_install_update', { version: '0.1.4' }],
      ])
      await page.reload()
      await input.waitFor()
      assert.equal(await input.inputValue(), 'Draft before restart')
      await page.getByText('test.txt', { exact: true }).first().waitFor()
      if (android) {
        await page.setViewportSize({ width: 320, height: 568 })
        await button('Open sidebar').click()
      } else await button('Collapse sidebar').click()
      await banner.getByText('Downloading · 45%').waitFor({ state: 'attached' })
      await page.evaluate(() => window.finishDownload())
      if (android) await banner.getByTitle('Open update settings').click()
      else await button('Update ready. Open update settings').click()
      await settings.getByText('Automatic updates').click()
      const channel = settings.getByRole('combobox')
      await channel.selectOption('beta')
      await settings.getByText('Check for updates').click()
      await settings.getByText('Download update').waitFor()
      assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['workspace_check_update', { channel: 'beta' }])
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.deepEqual(errors, [])
      console.log('PASS', android ? 'Android' : 'desktop', 'update controls, progress, guard, handoff and draft restoration')
    } catch (error) {
      console.error(await page.locator('body').innerText(), errors)
      throw error
    } finally { await page.close() }
  }
} finally {
  await browser?.close()
  await server.close()
}
