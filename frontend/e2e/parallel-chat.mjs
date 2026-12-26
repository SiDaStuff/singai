// Deterministic browser coverage of concurrent SSE, local files and IndexedDB.
// The test owns an ephemeral server and never sends an inference request off-device.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { installLocalFixtures } from './local-fixtures.mjs'
import { createServer, preview } from 'vite'

const tmp = await mkdtemp(join(tmpdir(), 'sing-chat-'))
const screenshots = process.env.SING_E2E_SCREENSHOTS ?? tmp
await mkdir(screenshots, { recursive: true })
const endpoints = {
  '/api/auth/session': { user: { username: 'Jordan', name: 'Jordan', id: 22, email_verified: true, onboarding_completed: true, email: 'demo@example.test' } },
  '/api/models': [{ id: 1, full_id: 'auto', display_name: 'Auto', input_modalities: ['text', 'image'], context_window: 200000 }],
  '/api/limits': { unlimited: false, max_concurrent_generations: 3 },
}
const turns = []
const saved = new Map()
function api(server) {
  server.middlewares.use(async (request, response, next) => {
    const path = request.url.split('?')[0]
    if (!path.startsWith('/api/')) return next()
    let body = ''
    for await (const chunk of request) body += chunk
    if (path === '/api/chat/infer') {
      const prompt = JSON.parse(body)
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' })
      response.flushHeaders()
      const event = (name, value) => {
        const data = typeof value === 'string' ? value : JSON.stringify(value)
        response.write(`event: ${name}\n${data.split('\n').map(line => 'data: ' + line).join('\n')}\n\n`)
      }
      const finish = content => { event('done', { status: 'success', content, finish_reason: 'stop' }); response.end() }
      if (prompt.organize) return finish('{"memories":[]}')
      turns.push({ prompt, event, finish, response })
      return
    }
    if (path === '/api/chat/tool-result') {
      const { request_id, result } = JSON.parse(body)
      saved.set(request_id, result)
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(endpoints[path] ?? []))
  })
}
const production = process.argv.includes('--production')
const shared = { envFile: false, logLevel: 'error', define: { 'import.meta.env.VITE_API_BASE_URL': '""', 'import.meta.env.VITE_LOCAL_CHAT': '"1"' },
  plugins: [{ name: 'chat-fixtures', configureServer: api, configurePreviewServer: api }] }
const settings = { host: '127.0.0.1', port: 0, strictPort: true, open: false }
if (production) {
  const policy = /^  Content-Security-Policy: (.+)$/m.exec(await readFile('dist/_headers', 'utf8'))
  assert(policy)
  settings.headers = { 'Content-Security-Policy': policy[1].trim() }
}
let server, browser, page
try {
  server = production ? await preview({ ...shared, preview: settings }) : await createServer({ ...shared, server: settings })
  if (!production) await server.listen()
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'msedge' })
  page = await browser.newPage({ viewport: { width: 1380, height: 868 }, reducedMotion: 'reduce' })
  if (production) await installLocalFixtures(page, origin)
  page.setDefaultTimeout(8000)
  const issues = []
  page.on('pageerror', error => issues.push(error.message))
  page.on('console', message => { if (message.type() === 'error') issues.push(message.text()) })
  const button = name => page.getByRole('button', { name, exact: true })
  const shot = async name => {
    await page.evaluate(async () => {
      await Promise.allSettled(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations === 1).map(animation => animation.finished))
    })
    await page.screenshot({ path: join(screenshots, name + '.png') })
  }
  const until = async (condition, name) => {
    for (let i = 0; i < 180; i++) {
      if (condition()) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('Timed out waiting for ' + name)
  }
  const turn = async n => { await until(() => turns.length > n, 'turn ' + n); return turns[n] }
  const file = async (t, id, name, content) => {
    const args = { name, kind: name.split('.').at(-1) }
    t.event('tool', { id, name: 'create_document', args, status: 'start' })
    t.event('client_tool_request', { request_id: id, tool_call_id: id, tool_id: 'create_document', args: { ...args, content } })
    await until(() => saved.has(id), 'save ' + name)
    assert.equal(saved.get(id).ok, true, JSON.stringify(saved.get(id)))
    t.event('tool', { id, name: 'create_document', status: 'success', result: JSON.stringify(saved.get(id)) })
  }
  await page.goto(origin + '/#/')
  const input = page.getByLabel('Message Sing AI', { exact: true })
  const submit = async text => { await input.fill(text); await input.press('Enter') }
  if (process.argv.includes('--tasks')) {
    const toggle = button('Toggle workspace panel')
    const dot = page.getByTestId('workspace-unread')
    const panel = page.getByTestId('workspace-panel')
    await toggle.click()
    await panel.getByText('Files and tasks from this conversation will appear here.').waitFor()
    await toggle.click()
    await panel.waitFor({ state: 'hidden' })
    await submit('Check the route and write the travel notes.')
    const t = await turn(0)
    const tool = async (id, name, args) => {
      t.event('tool', { id, name, args, status: 'start' })
      t.event('client_tool_request', { request_id: id, tool_call_id: id, tool_id: name, args })
      await until(() => saved.has(id), id)
      const result = saved.get(id)
      assert.equal(result.ok, true, JSON.stringify(result))
      t.event('tool', { id, name, status: 'success', result: JSON.stringify(result) })
      return result
    }
    const { plan } = await tool('plan', 'create_task_plan', {
      title: 'Travel notes', objective: 'Prepare route notes',
      tasks: [{ key: 'route', title: 'Check route' }, { title: 'Write notes', dependencies: ['route'] }],
    })
    await dot.waitFor()
    await button('Workspace').locator('.workspace-dot').waitFor()
    await toggle.click()
    await panel.getByRole('progressbar').waitFor()
    await dot.waitFor({ state: 'hidden' })
    await toggle.click()
    const batch = { plan_id: plan.id, task_id: plan.tasks[0].id, summary: 'Checked route',
      also_completed: [{ task_id: plan.tasks[1].id, summary: 'Drafted notes' }] }
    const done = await tool('done', 'complete_task', batch)
    assert.equal(done.plan.status, 'completed')
    assert.equal(done.plan.version, plan.version + 1)
    await dot.waitFor()
    await page.getByText('Completed 2 tasks', { exact: true }).waitFor()
    await shot('workspace-notification')
    await file(t, 'notes', 'Travel.md', '# Travel notes')
    await page.getByTestId('artifact-preview').waitFor()
    await toggle.click()
    await panel.getByText('Travel.md', { exact: true }).first().waitFor()
    await dot.waitFor()
    await panel.getByRole('tab', { name: /Tasks/ }).click()
    await panel.getByText('Check route', { exact: true }).first().waitFor()
    await dot.waitFor({ state: 'hidden' })
    await shot('workspace-open')
    await toggle.click()
    await page.getByTestId('preview-close').click()
    assert.equal((await tool('replay', 'complete_task', batch)).changed, false)
    t.finish('Your route notes are ready.')
    await page.getByTestId('turn-summary').waitFor()
    assert.equal(await dot.count(), 0)
    await submit('Create a packing list.')
    const next = await turn(1)
    await file(next, 'packing', 'Packing.md', '# Packing list')
    await dot.waitFor()
    next.finish('Your packing list is ready.')
    await page.getByTestId('preview-close').click()
    await page.getByTestId('turn-summary').nth(1).waitFor()
    await page.setViewportSize({ width: 375, height: 770 })
    await page.reload()
    await dot.waitFor()
    await shot('workspace-mobile')
    await toggle.click()
    await panel.getByText('Packing.md', { exact: true }).first().waitFor()
    await dot.waitFor({ state: 'hidden' })
    await button('Close workspace side panel').click()
    assert.equal(await page.evaluate(() => document.body.scrollWidth > innerWidth), false)
    assert.deepEqual(issues, [])
    console.log('PASS workspace toggle, batch, replay, per-tab dots, preview, mobile and reload')
  } else if (process.argv.includes('--activity')) {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.evaluate(() => localStorage.setItem('singai:chatui', JSON.stringify({ showGenerationSpeed: true })))
    await page.reload()
    await submit('Review the route notes and draft a two-day itinerary.')
    const t = await turn(0)
    const phase = page.getByTestId('turn-footer')
    await phase.getByText('Thinking', { exact: true }).waitFor()
    t.event('thinking_start', {})
    await phase.getByText('Thinking', { exact: true }).waitFor()
    assert.equal(await page.locator('.turn-progress .animate-spin, .turn-dot, .turn-progress .skeleton-shimmer, .activity-ring-spin').count(), 0)
    t.event('thinking_summary', '**Checking the route notes**\n\nI’ll check the coastal trail and look for any weekend closures.')
    await page.getByTestId('thinking-text').waitFor()
    await page.getByTestId('thinking-text').locator('strong').filter({ hasText: 'Checking the route notes' }).waitFor()
    await shot('activity-thinking')
    t.event('delta', 'I’ll check the trail notes and the weekend schedule together.')
    await page.getByTestId('thinking-text').waitFor({ state: 'detached' })
    await page.getByText(/check the trail notes and the weekend/).waitFor()
    assert.equal(await page.getByText('Responding', { exact: true }).count(), 0)
    const draft = page.getByTestId('tool-progress')
    t.event('tool_progress', { index: 0, name: 'web_search' })
    await draft.filter({ hasText: 'Searching the web' }).waitFor()
    t.event('tool_progress', { index: 0, name: 'web_search', query: 'West Ridge trail opening hours' })
    t.event('tool_progress', { index: 1, name: 'web_search', query: 'Weekend coastal bus schedule' })
    await draft.filter({ hasText: 'West Ridge trail' }).waitFor()
    await draft.filter({ hasText: 'Weekend coastal bus' }).waitFor()
    assert.equal(await draft.count(), 2)
    const search = (id, query, status) => t.event('tool', { name: 'web_search', id, args: { query }, status, result: status === 'success' ? 'Opening hours and route notes' : undefined })
    search('west', 'West Ridge trail opening hours', 'start')
    await draft.filter({ hasText: 'West Ridge trail' }).waitFor({ state: 'detached' })
    assert.equal(await draft.filter({ hasText: 'Weekend coastal bus' }).count(), 1)
    search('west', 'West Ridge trail opening hours', 'success')
    search('bus', 'Weekend coastal bus schedule', 'start')
    await draft.waitFor({ state: 'detached' })
    t.event('pass_rate', '31.8')
    await phase.getByText('32 tok/s').waitFor()
    await page.getByText(/Searching the web for .Weekend/).waitFor()
    await shot('activity-tools')
    search('bus', 'Weekend coastal bus schedule', 'success')
    t.event('thinking_summary', '**Comparing the two routes**')
    await page.getByText('Ran 2 web searches').waitFor()
    await page.getByText(/Searching the web for .Weekend/).waitFor({ state: 'detached' })
    await page.setViewportSize({ width: 375, height: 800 })
    t.event('tool_progress', { index: 0, name: 'create_document', file: 'Itinerary.md', lines: 8 })
    await draft.filter({ hasText: /Itinerary\.md.*8 lines/ }).waitFor()
    t.event('tool_progress', { index: 0, name: 'create_document', file: 'Itinerary.md', lines: 9 })
    await draft.filter({ hasText: /Itinerary\.md.*9 lines/ }).waitFor()
    await page.getByTestId('thinking-text').waitFor({ state: 'detached' })
    await shot('activity-mobile')
    assert.equal(await page.evaluate(() => document.body.scrollWidth > innerWidth), false)
    await page.setViewportSize({ width: 1380, height: 868 })
    await file(t, 'day', 'Itinerary.md', '# West Ridge\n\nDay one on the coast.\n\nDay two in town.')
    await draft.waitFor({ state: 'detached' })
    await button('Close preview').click()
    const answer = 'Your two-day itinerary is ready. I left time for the last bus back from West Ridge.'
    t.event('delta', answer)
    await page.getByText(answer).waitFor()
    t.finish(answer)
    const summary = page.getByTestId('turn-summary')
    await summary.waitFor()
    await page.getByTestId('turn-timeline').waitFor({ state: 'detached' })
    assert.match(await summary.innerText(), /Completed 5 steps in/)
    await shot('activity-complete')
    await summary.click()
    await page.getByText('Ran 2 web searches').click()
    await page.getByText(/Searching the web for .Weekend/).click()
    await page.getByLabel('Tool response').waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await shot('activity-history')
    await page.reload()
    await summary.click()
    await page.getByText(/check the trail notes/).waitFor()
    await page.getByText('Ran 2 web searches').waitFor()
    assert.equal(await page.getByText(answer).count(), 1)
    await page.getByRole('button', { name: 'Open Itinerary.md', exact: true }).first().click()
    await page.getByRole('heading', { name: 'West Ridge' }).waitFor()
    await button('Close preview').click()
    await submit('Check a second route.')
    const second = await turn(1)
    second.event('delta', Array.from({ length: 48 }, (_, i) => `Day ${i + 1} on the trail.`).join('\n\n'))
    await page.getByText('Day 48 on the trail.').waitFor()
    const viewport = page.locator('[data-chat-scroll]')
    await viewport.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight - 600 })
    await button('Jump to latest').waitFor()
    const top = await viewport.evaluate(el => el.scrollTop)
    second.event('thinking_summary', '**Checking the trail map**')
    await page.getByTestId('thinking-text').waitFor()
    second.event('tool', { name: 'web_search', id: 'map', status: 'start', args: { query: 'Trail map' } })
    await page.getByTestId('thinking-text').waitFor({ state: 'detached' })
    assert(Math.abs(await viewport.evaluate(el => el.scrollTop) - top) < 3, 'detached viewport must stay in place')
    second.finish('Done.')
    await page.getByText('Done.', { exact: true }).waitFor()
    await button('New chat').click()
    await submit('Compare the two routes.')
    const partial = await turn(2)
    partial.event('delta', 'Checking transit. ')
    partial.event('tool', { name: 'web_search', id: 'transit', status: 'start', args: { query: 'Transit' } })
    partial.event('tool', { name: 'web_search', id: 'transit', status: 'success', result: 'Transit available' })
    partial.event('delta', 'The early bus')
    await page.getByText('The early bus', { exact: true }).waitFor()
    await button('Stop generating').click()
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await page.getByRole('button', { name: /Stopped after 1 step/ }).click()
      await page.getByText('Checking transit. The early bus', { exact: true }).waitFor()
      assert.equal(await page.getByText(/Checking transit/).count(), 1)
    }
    await button('New chat').click()
    await submit('Check the route for Sunday.')
    const review = await turn(3)
    const agent = (event, done = false) => review.event('tool', {
      name: 'delegate_to_agent', id: 'route', status: done ? 'success' : 'start',
      subagent: { call_id: 'route', role: 'Check Sunday service', status: done ? 'completed' : 'running', ...event },
    })
    review.event('tool_progress', { index: 0, id: 'route', name: 'delegate_to_agent' })
    await draft.filter({ hasText: 'Assigning agent task' }).waitFor()
    review.event('tool', { name: 'delegate_to_agent', id: 'route', status: 'start' })
    agent({ thinking: 'Unverified legacy content', thinking_summary: '**Reviewing the Sunday timetable**' })
    await page.getByTestId('agent-task-card').getByText('Auto', { exact: true }).waitFor()
    await button('Check Sunday service').click()
    const details = page.getByRole('dialog', { name: 'Agent task' })
    await details.getByTestId('thinking-text').getByText('Reviewing the Sunday timetable').waitFor()
    assert.equal(await page.getByText(/Unverified legacy/).count(), 0)
    const inspection = { id: 'notes', name: 'read_project_file', arguments: JSON.stringify({ path: 'trails/timetable.md' }) }
    const preview = { ...inspection, id: 'draft-sub-1-0', status: 'preparing' }
    agent({ tool_call: preview })
    await details.getByTestId('tool-progress').filter({ hasText: 'trails/timetable.md' }).waitFor()
    agent({ tool_call: { ...inspection, status: 'start', draft_id: preview.id } })
    await details.getByTestId('tool-progress').waitFor({ state: 'detached' })
    await details.getByText('trails/timetable.md').waitFor()
    await shot('activity-agent')
    agent({ tool_call: { ...inspection, status: 'success', result: 'There is a bus at 17:00.' } })
    agent({ output: 'Sunday service ends at 5 pm.' }, true)
    await details.getByText('Sunday service ends at 5 pm.').waitFor()
    await page.keyboard.press('Escape')
    await details.waitFor({ state: 'detached' })
    review.finish('The last bus is at 5 pm.')
    await summary.waitFor()
    assert.match(await summary.innerText(), /Completed 1 step in/)
    await page.reload()
    await summary.click()
    await button('Check Sunday service').click()
    await details.getByText('Sunday service ends at 5 pm.').waitFor()
    assert.deepEqual(issues, [])
    console.log('PASS agent inspector and summary privacy, interrupted turns, live thinking, auto-folding, grouped tools, speed, mobile lines, final summary, file preview, reload and detached scrolling')
  } else {
    const alpha = 'Summer reading list'
    await input.fill(alpha)
    await button('Send').click()
    const a = await turn(0)
    a.event('delta', 'First draft')
    await page.getByText('First draft', { exact: true }).waitFor()
    await button('New chat').click()
    await submit('Plan the trip')
    const b = await turn(1)
    assert.notEqual(a.prompt.conversation_id, b.prompt.conversation_id)
    await file(a, 'r1', 'Books.md', '# Recommended reading\n\nThis belongs to the reading chat.')
    b.event('thinking_summary', '**Planning the route**')
    await submit('Check transit times')
    await submit('Add a packing list')
    await input.fill('Focus on the coast')
    await page.getByText('2 queued', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('artifact-preview').count(), 0)
    assert.equal(await page.getByLabel('Generating', { exact: true }).count(), 2)
    await shot('queue')
    await page.setViewportSize({ width: 360, height: 800 })
    await shot('queue-mobile')
    for (const name of ['Steer', 'Queue message', 'Stop generating']) {
      const box = await button(name).boundingBox()
      assert(box && box.x >= 0 && box.x + box.width <= 360, name)
    }
    await page.setViewportSize({ width: 1380, height: 868 })
    await button('Remove queued message 2').click()
    b.event('delta', 'A partial itinerary')
    await page.getByText('A partial itinerary').waitFor()
    await button('Steer').click()
    const steer = await turn(2)
    assert.equal(steer.prompt.content, 'Focus on the coast')
    assert(steer.prompt.context.some(m => m.content === 'A partial itinerary'))
    assert(!JSON.stringify(steer.prompt.context).includes('Books.md'))
    steer.finish('Coastal itinerary')
    const queued = await turn(3)
    assert.equal(queued.prompt.content, 'Check transit times')
    assert(queued.prompt.context.some(m => m.content === 'Coastal itinerary'))
    a.finish('Reading list saved.')
    await page.getByLabel('Unread reply').waitFor()
    assert.equal(await page.getByTestId('workspace-unread').count(), 0, 'background file stays in its own chat')
    await file(queued, 'r2', 'Agenda.md', '# Three days by the coast\n\n- Pack a camera\n- Take the train')
    await page.getByRole('heading', { name: 'Three days by the coast' }).waitFor()
    queued.finish('Your route is ready.')
    await page.getByText('Your route is ready.').waitFor()
    await page.getByTestId('workspace-unread').waitFor()
    await shot('markdown')
    await button('Edit source').click()
    const editor = page.getByTestId('doc-editor-textarea')
    await editor.fill('# Edited route\n\nTake the 10 AM train.')
    await page.getByTestId('doc-save').click()
    await page.getByRole('heading', { name: 'Edited route' }).waitFor()
    await button('Close preview').click()
    await button('Workspace').click()
    await page.getByTestId('workspace-unread').waitFor({ state: 'hidden' })
    await page.getByTestId('documents-panel').waitFor()
    assert.equal(await page.locator('main [data-testid=workspace-panel]').count(), 0)
    assert(await page.getByTestId('documents-panel').getByTitle('Agenda.md', { exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth), 'short filename fits in the workspace')
    await shot('workspace')
    await button('Close workspace side panel').click()
    await button('Library').click()
    await page.getByText('2 files', { exact: true }).waitFor()
    const sort = page.getByLabel('Sort files')
    const files = page.getByRole('dialog').getByRole('button').filter({ hasText: /\.md/ })
    for (const [value, first] of [['recent', 'Agenda.md'], ['oldest', 'Books.md'], ['name', 'Agenda.md'], ['reverse', 'Books.md'], ['type', 'Agenda.md'], ['chat', 'Agenda.md']]) {
      await sort.selectOption(value)
      assert((await files.first().innerText()).startsWith(first), 'sorting by ' + value)
    }
    await shot('library')
    await page.getByLabel('Search files').fill('books')
    await page.getByText('1 file', { exact: true }).waitFor()
    await files.first().click()
    await page.getByRole('heading', { name: 'Recommended reading' }).waitFor()
    await page.getByTestId('workspace-unread').waitFor()
    await button('Close preview').click()
    await button('Library').click()
    assert.equal(await sort.inputValue(), 'chat')
    await page.keyboard.press('Escape')
    await button('New chat').click()
    await submit('A small picture')
    const pic = await turn(4)
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 80
      canvas.height = 80
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#5145dc'
      ctx.fillRect(0, 0, 80, 80)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    pic.event('image', { b64: png, mime: 'image/png' })
    pic.event('image', { b64: png, mime: 'image/png' })
    pic.finish('') // Media-only answers must still support Fork.
    await page.getByTestId('message-fork').click()
    await page.waitForFunction(() => [...document.querySelectorAll('img[alt=Generated]')].filter(img => img.src.startsWith('blob:') && img.naturalWidth === 80).length === 2)
    await page.reload()
    await page.waitForFunction(() => [...document.querySelectorAll('img[alt=Generated]')].filter(img => img.src.startsWith('blob:') && img.naturalWidth === 80).length === 2)
    await page.getByTitle('Open viewer').nth(1).click()
    await page.getByLabel('Image viewer').waitFor()
    await page.keyboard.press('Escape')
    await submit('Make the last image darker')
    const follow = await turn(5)
    assert(follow.prompt.attachments.some(x => x.dataUrl?.endsWith(png) || x.data_url?.endsWith(png)))
    assert(!JSON.stringify(follow.prompt.context).includes(png))
    follow.finish('The reference is available.')
    await button('New chat').click()
    const pasteMs = await input.evaluate(async element => {
      const input = 'Long input. '.repeat(10000)
      const mark = performance.now()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(element, input)
      element.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return Math.round(performance.now() - mark)
    })
    assert.equal((await input.inputValue()).length, 120000)
    await submit('Long answer test')
    const long = await turn(6)
    const block = 'The **next paragraph** explains the route, with a short note for every stop. '
    const now = Date.now()
    const payload = Array.from({ length: 1800 }, (_, i) => block + i + '.\n\n')
    for (const part of payload) long.event('delta', part)
    await page.waitForFunction(() => document.querySelector('.chat-prose')?.textContent.includes('1799.'))
    const renderMs = Date.now() - now
    await input.fill('Typing during a long reply')
    await button('Queue message').waitFor()
    long.finish(payload.join(''))
    await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'))
    assert.equal(await input.inputValue(), 'Typing during a long reply')
    assert.equal(await page.locator('.chat-prose strong').count(), 1800)
    // Real binary files should auto-open, reload and export the decoded bytes.
    await button('New chat').click()
    await submit('Make a picture file')
    const picture = await turn(7)
    await file(picture, 'r3', 'Square.png', 'data:image/png;base64,' + png)
    picture.finish('')
    await page.waitForFunction(() => document.querySelector('[data-testid=binary-preview] img')?.naturalWidth === 80)
    await page.getByTestId('message-fork').waitFor()
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('preview-export').click()])
    assert.equal(download.suggestedFilename(), 'Square.png')
    assert.equal((await readFile(await download.path())).toString('base64'), png)
    await button('Close preview').click()
    await page.reload()
    await page.getByTestId('artifact-card').click()
    await page.waitForFunction(() => document.querySelector('[data-testid=binary-preview] img')?.naturalWidth === 80)
    await button('Close preview').click()
    // A short silent PCM file checks local media under the production CSP.
    const wav = Buffer.alloc(844, 128)
    wav.write('RIFF', 0); wav.writeUInt32LE(836, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28)
    wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(800, 40)
    await submit('Save the recording')
    const recording = await turn(8)
    await file(recording, 'r4', 'Quiet.wav', 'data:audio/wav;base64,' + wav.toString('base64'))
    recording.finish('Your file is ready.')
    await page.waitForFunction(() => document.querySelector('[data-testid=binary-preview] audio')?.duration > 0)
    await button('Close preview').click()
    await page.getByTestId('artifact-card').nth(1).waitFor()
    assert.deepEqual(issues, [])
    console.log('PASS', production ? 'production' : 'development', 'parallel chats, queue, steer, files, library, media fork/reload and long text', JSON.stringify({ pasteMs, streamedChars: payload.join('').length, renderMs }))
  }
} catch (error) {
  if (page) {
    console.log('Turns', turns.length, (await page.locator('body').innerText()).slice(-420))
    await shotOnFailure(page)
  }
  throw error
} finally {
  for (const t of turns) t.response.end()
  await browser?.close()
  await server?.close()
  await rm(tmp, { recursive: true, force: true })
}
async function shotOnFailure(page) { await page.screenshot({ path: join(screenshots, 'chat-failure.png') }) }
