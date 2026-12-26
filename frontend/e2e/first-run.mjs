// Browser-level first-run and background task regression. No external calls.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const server = await createServer({ envFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: true, open: false } })
let browser, page
const capture = async name => {
  if (process.env.SING_E2E_SCREENSHOTS) await page.screenshot({ path: join(process.env.SING_E2E_SCREENSHOTS, name + '.png'), fullPage: true })
}
try {
  await server.listen()
  const base = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ channel: 'msedge' })
  const errors = []
  for (const width of [1440, 390, 320, 860]) {
    page = await browser.newPage({ viewport: { width, height: width > 900 ? 900 : 844 }, colorScheme: width === 860 ? 'dark' : 'light', reducedMotion: 'reduce' })
    page.setDefaultTimeout(7000)
    page.on('pageerror', e => errors.push(e.message))
    const requests = []
    let user
    let guests = 0
    let imagesLeft = 7
    const now = Math.floor(Date.now() / 1000)
    const week = Math.floor((now + 3 * 86400) / 604800) * 604800 - 3 * 86400
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      const json = json => route.fulfill({ json })
      if (path === '/api/auth/session') return user ? json({ user }) : route.fulfill({ status: 204 })
      if (path === '/api/auth/guest') {
        guests++
        user = { id: 94, role: 'guest', name: 'Guest', username: 'guest-demo', personalization_enabled: true, onboarding_completed: false }
        return json({ user })
      }
      if (path === '/api/auth/profile') {
        user = { ...user, ...route.request().postDataJSON() }
        return json({ user })
      }
      if (path === '/api/limits') return json({ unlimited: user?.role === 'guest', max_concurrent_generations: 1 })
      if (path === '/api/usage') return json({ summary: {
        guest: false, unlimited: false, available: 73500000, credits_remaining: 12500000, reserved: 0,
        weekly_allowance: 100000000, weekly_issued: 100000000, weekly_remaining: 73500000,
        allowance_enabled: true, warning_threshold_pct: 80, period_reset_at: week + 604800,
        input_tokens: 18750, output_tokens: 4792, credits_used: 26500000,
        five_hour: {limit: 20000000, remaining: 12500000, used: 7500000, reserved: 0, next_release_at: now + 7200},
        images: {limit: 10, remaining: imagesLeft, used: 10 - imagesLeft, reserved: 0},
      }, grants: [], by_model: [] })
      if (path === '/api/models') return json([{ id: 1, full_id: 'auto', display_name: 'Auto', input_modalities: ['text'] }])
      if (path === '/api/chat/infer') {
        const req = route.request().postDataJSON()
        requests.push(req)
        const content = req.organize ? JSON.stringify({ title: 'A guide to baking bread', memories: [{ key: 'measurement_system', value: 'Prefers metric measurements.' }] }) : 'Use 500 g of flour.'
        return route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ status: 'success', content, finish_reason: 'stop' })}\n\n` })
      }
      return json([])
    })
    await page.goto(base)
    const button = name => page.getByRole('button', { name, exact: true })
    await page.getByRole('link', { name: 'Get started' }).waitFor()
    await capture('home' + width)
    for (const label of ['Plan', 'Write', 'Build']) {
      await button(label).click()
      const result = await page.evaluate(() => {
        const box = document.querySelector('.welcome-output')
        const text = document.querySelector('.welcome-draft') ?? box
        return [document.documentElement.scrollWidth - innerWidth, text.scrollHeight - text.clientHeight]
      })
      assert(result[0] <= 1 && result[1] <= 1, `${label} at ${width}px overflow ${result}`)
    }
    await page.getByRole('link', { name: 'Get started' }).click()
    await button('Start chatting').waitFor()
    await capture('setup' + width)
    assert(!/Personality|What will you use it for/.test(await page.locator('body').innerText()))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.getByRole('textbox').fill('Nova')
    await button('Start chatting').click()
    const input = page.getByLabel('Message Sing AI', { exact: true })
    await input.waitFor()
    assert.equal(await input.inputValue(), '')
    assert.equal(requests.length, 0)
    assert.equal(guests, 1)
    if (width === 1440) {
      const send = async text => { await input.fill(text); await button('Send').click() }
      const settings = async section => {
        await page.locator('button[title="Nova"]').click()
        await page.getByRole('menuitem', { name: 'Settings' }).click()
        await button(section).click()
      }
      await send('When I bake bread I always use metric measurements.')
      await page.getByText('A guide to baking bread', { exact: true }).first().waitFor()
      assert.equal(requests[1].auto_variant, 'fast')
      assert.equal(requests[1].tools_enabled, false)
      assert.deepEqual(requests[1].organize, { title: true, memories: true })
      await page.reload()
      await settings('Privacy & data')
      await page.getByText('Prefers metric measurements.').waitFor()
      await button('Edit measurement_system').click()
      await page.getByLabel('Memory text').fill('Use grams.')
      await button('Save memory').click()
      await page.getByText('Use grams.').waitFor()
      await button('Close settings').click()
      await send('How much flour?')
      await page.getByText('Use 500 g of flour.', { exact: true }).nth(1).waitFor()
      assert.deepEqual(requests[2].memories, [{ key: 'measurement_system', value: 'Use grams.' }])
      await settings('Privacy & data')
      await button('Delete measurement_system').click()
      await page.getByText('No saved memories yet.').waitFor()
      await button('Assistant').click()
      await page.getByRole('link', { name: 'Open setup' }).click()
      await page.getByRole('switch').click()
      await button('Save changes').click()
      await input.waitFor()
      assert.equal(guests, 1)
      assert.equal(user.personalization_enabled, false)
      await send('Can you suggest a recipe?')
      await page.getByText('Use 500 g of flour.', { exact: true }).nth(2).waitFor()
      assert.equal(requests.at(-1).memories, undefined)
      assert.equal(requests.at(-1).organize, undefined)
    }
    if (width === 1440 || width === 390) {
      // Separate signed-in fixture to verify balances across the two navigation layouts.
      user = { id: 95, role: 'user', name: 'Avery', username: 'avery', email: 'avery@example.test', email_verified: true, onboarding_completed: true }
      await page.goto(base + '/#/chat')
      await page.reload()
      await input.waitFor()
      if (width === 390) await button('Open sidebar').click()
      await page.locator('button[title="Avery"]').click()
      await page.getByRole('menuitem', { name: 'Settings' }).click()
      await button('Credits & usage').click()
      const meter = name => page.getByRole('meter', { name, exact: true })
      assert.equal(await meter('Rolling 5-hour credits').getAttribute('aria-valuetext'), '12.5 of 20 left')
      assert.equal(await meter('Weekly chat credits').getAttribute('aria-valuetext'), '73.5 of 100 left')
      assert.equal(await meter('Weekly images').getAttribute('aria-valuetext'), '7 of 10 left')
      assert(await page.getByRole('dialog').locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await capture('credits' + width)
      imagesLeft = 6
      await button('Refresh usage').click()
      await page.getByText('6 of 10 left', { exact: true }).waitFor()
      assert.equal(await meter('Weekly chat credits').getAttribute('aria-valuetext'), '73.5 of 100 left')
      console.log('PASS', width, 'px separate chat and image balances, refresh and fit')
    }
    console.log('PASS', width, 'px first run', width === 1440 ? 'including Auto Fast title, memory, edit, reuse, delete, setup and opt-out' : '')
    await page.close()
  }
  assert.deepEqual(errors, [])
} catch (e) {
  if (page && !page.isClosed()) { console.log((await page.locator('body').innerText()).slice(0, 1100)); await capture('first-run-failure') }
  throw e
} finally {
  await browser?.close()
  await server.close()
}
