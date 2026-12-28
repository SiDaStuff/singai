import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const externalOrigin = process.env.E2E_BASE
const server = externalOrigin ? null : await createServer({
  server: { host: '127.0.0.1', port: 0, strictPort: true, open: false },
  envFile: false,
  logLevel: 'error',
  define: { 'import.meta.env.VITE_LOCAL_CHAT': JSON.stringify('1') },
})
let browser
try {
  if (server) await server.listen()
  const origin = externalOrigin ?? `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'msedge' })
  for (const width of [360, 768, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10000)
    const issues = []
    const requests = []
    page.on('pageerror', (error) => issues.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') issues.push(message.text())
    })
    const answer = 'A **useful answer** with [a link](https://example.org) and café 🪴.\n\n```js\nconst value = 123\n```\n\n' + '長'.repeat(1300)
    const endpoints = {
      '/api/auth/session': { user: { username: 'Tester', id: 22, personalization_enabled: width !== 768, email_verified: true, onboarding_completed: true, email: 'example@test.local' } },
      '/api/models': [{ id: 1, full_id: 'auto', display_name: 'Auto', input_modalities: ['text', 'image'] }],
      '/api/limits': { unlimited: true, max_concurrent_generations: 1 },
    }
    await page.route('**/api/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname
      if (pathname !== '/api/chat/infer') return route.fulfill({ json: endpoints[pathname] ?? [] })
      const request = route.request().postDataJSON()
      if (request.organize) {
        assert.equal(request.auto_variant, 'fast')
        assert.equal(request.tools_enabled, false)
        const result = { status: 'success', content: JSON.stringify({ memories: [] }), finish_reason: 'stop' }
        return route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: ' + JSON.stringify(result) + '\n\n' })
      }
      requests.push(request)
      const body = `event: delta\ndata: A useful\n\nevent: done\ndata: ${JSON.stringify({ status: 'success', content: answer, finish_reason: 'stop' })}\n\n`
      await route.fulfill({ contentType: 'text/event-stream', body })
    })
    const input = page.getByLabel('Message Sing AI', { exact: true })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const search = page.getByLabel('Search conversations')
    const checkBounds = async (locator) => {
      const box = await locator.boundingBox()
      assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1 && box.y >= -1 && box.y + box.height <= 761, `${width} ${locator} ${JSON.stringify(box)}`)
    }
    const checkTouchTarget = async (locator) => {
      const box = await locator.boundingBox()
      assert.ok(box && box.width >= 48 && box.height >= 48, `${width} touch target ${locator} ${JSON.stringify(box)}`)
    }
    const openSidebar = async () => {
      if (width < 1024 && !await search.isVisible()) await button('Open sidebar').click()
    }
    const closeSidebar = async () => {
      if (width < 1024 && await search.isVisible()) await button('Close sidebar').click()
    }
    const rowAction = async (title) => {
      const row = page.locator('.conversation-row').first()
      const control = row.getByRole('button', { name: /^Actions for / })
      if (width >= 1024) await row.hover()
      else await checkTouchTarget(control)
      await control.click()
      await page.getByRole('menuitem', { name: title, exact: true }).click()
    }
    try {
      await page.goto(origin + '/?prompt=Hello%20world')
      await page.waitForURL(origin + '/')
      await page.waitForFunction(() => document.querySelector('textarea')?.value === 'Hello world')
      if (width < 1024) {
        await checkTouchTarget(button('Open sidebar'))
        await checkTouchTarget(page.getByTestId('add-button'))
        await checkTouchTarget(button('Send'))
      }
      assert.equal(await search.isVisible(), width >= 1024)
      await button('Help me write something').click()
      await page.waitForFunction(() => document.querySelector('textarea')?.value === 'Help me write something')
      assert.equal(await input.inputValue(), 'Help me write something')
      assert.equal(await input.evaluate((element) => element === document.activeElement), true)
      await input.fill('')
      await page.screenshot({ path: join(tmpdir(), `sing-blank-${width}.png`) })
      await input.press('Control+k')
      await page.locator('[role=dialog] input:focus').waitFor()
      await page.keyboard.press('Escape')
      await openSidebar()
      await search.focus()
      await page.locator('aside input:focus').waitFor()
      await page.getByTitle('Tester', { exact: true }).click()
      await page.getByRole('menuitemradio', { name: 'Dark', exact: true }).click()
      await closeSidebar()
      await page.getByTestId('model-select-toggle').click()
      await checkBounds(page.getByTestId('model-panel'))
      await page.getByTestId('effort-high').click()
      await page.keyboard.press('Escape')
      assert.equal(await page.getByTestId('model-panel').count(), 0)
      await page.getByTestId('add-button').click()
      await checkBounds(page.getByTestId('add-menu'))
      await page.keyboard.press('Escape')
      await page.locator('input[type=file]').first().setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes') })
      await page.getByLabel('Remove notes.txt').click()
      await page.locator('input[type=file]').first().setInputFiles({ name: 'tiny.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') })
      await page.getByLabel('Remove tiny.png').waitFor()
      await input.fill('Hello 🙂')
      await input.press('Shift+Enter')
      await input.pressSequentially('line two')
      assert.equal(await input.inputValue(), 'Hello 🙂\nline two')
      await page.context().setOffline(true)
      await page.getByText(/You’re offline/).waitFor()
      await input.press('Enter')
      assert.equal(requests.length, 0)
      await page.context().setOffline(false)
      await page.getByText(/You’re offline/).waitFor({ state: 'hidden' })
      await input.press('Control+Enter')
      await page.getByTitle('Copy code').first().waitFor()
      assert.equal(requests.length, 1)
      assert.equal(requests[0].thinking_level, 'high')
      assert.equal(requests[0].attachments[0].name, 'tiny.png')
      assert.equal(await page.getByRole('link', { name: 'a link' }).first().getAttribute('href'), 'https://example.org')
      await checkBounds(page.getByTestId('feedback-dislike'))
      await page.getByTestId('feedback-like').click()
      await page.waitForSelector('[data-testid="feedback-like"][aria-pressed="true"]')
      await page.screenshot({ path: join(tmpdir(), `sing-chat-${width}.png`) })
      await page.reload()
      await page.waitForSelector('[data-testid="feedback-like"][aria-pressed="true"]')
      assert.equal(await page.locator('html.dark').count(), 1)
      await page.getByTitle('Copy code').first().waitFor()
      await page.getByTestId('user-message-actions').evaluate((element) => element.scrollIntoView({ block: 'center' }))
      await page.locator('img[alt="Attached"][src^="blob:"]').waitFor({ state: 'attached' })
      await page.getByTitle('Jump to latest').click()
      await input.fill('x'.repeat(2000))
      await checkBounds(input)
      assert.ok((await input.boundingBox()).height <= 200)
      await input.press('Enter')
      await page.getByTestId('feedback-like').nth(1).waitFor()
      assert.equal(requests.length, 2)
      assert.match(requests[1].context[0].content, /^\[Current conversation tool context\]/)
      assert.deepEqual(requests[1].context.slice(1).map(({ role }) => role), ['user', 'assistant'])
      assert.equal(requests[1].context[2].content, answer)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await openSidebar()
      await rowAction('Rename')
      await page.getByLabel('Conversation title').fill('Revised chat')
      await page.keyboard.press('Enter')
      await button('Revised chat').waitFor()
      await rowAction('Pin chat')
      await page.getByText('Pinned', { exact: true }).waitFor()
      await rowAction('Archive chat')
      await button('Revised chat').waitFor({ state: 'hidden' })
      await openSidebar()
      await button('View archived chats').click()
      await rowAction('Unarchive chat')
      await button('Show recent chats').click()
      await rowAction('Delete')
      await page.keyboard.press('Escape')
      await button('Revised chat').waitFor()
      await rowAction('Delete')
      await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
      await page.getByText('No conversations yet').waitFor()
      await page.reload()
      const greeting = width === 768 ? /^Good (morning|afternoon|evening)$/ : /^Good (morning|afternoon|evening), Tester$/
      await page.getByRole('heading', { name: greeting }).waitFor()
      assert.deepEqual(issues, [])
      console.log(`PASS ${width}px: compose, keys, media, controls, SSE, layouts, dark mode, offline, reload, history, delete, zero console errors`)
    } catch (error) {
      const screenshot = join(tmpdir(), `sing-failure-${width}.png`)
      await page.screenshot({ path: screenshot })
      console.error({ width, screenshot, issues, requests: requests.length, focus: await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 250)) })
      throw error
    } finally {
      await page.close()
    }
  }
} finally {
  await browser?.close()
  await server?.close()
}
