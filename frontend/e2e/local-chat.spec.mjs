// Real-browser end-to-end test for the local-first Sing AI experience.
// Drives the actual app with VITE_LOCAL_CHAT=1 using the user's installed
// Microsoft Edge (no browser download needed via playwright-core + channel).
// Exported `run` is called by the isolated runner; when executed directly it
// self-runs against `E2E_BASE`.
import { chromium } from 'playwright-core';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name); console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

let browser;
let page;

async function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function run({ base, afterFirstReply } = {}) {
  // Guarantee the browser is torn down even if the spec body throws midway (a
  // throw must never leak an Edge process). `run()` itself never throws; it
  // reports pass/fail and lets the isolated runner clean up its own processes.
  let result = false;
  try {
    result = await runBody({ base, afterFirstReply });
  } finally {
    await browser?.close().catch(() => {});
    browser = null;
  }
  if (typeof process.env.E2E_NESTED !== 'undefined') {
    return result;
  }
  process.exit(result ? 0 : 1);
}

// The actual spec body. Kept separate so `run()` can always close the browser.
async function runBody({ base, afterFirstReply } = {}) {
  const BASE = base ?? process.env.E2E_BASE ?? 'http://localhost:5175';
  const suffix = Date.now().toString(36);
  const EMAIL = `e2e-${suffix}@test.local`;
  const USERNAME = `e2e-${suffix}`;
  const PASSWORD = 'e2e-pass-1234';
  passed = 0;
  failed = 0;
  failures.length = 0;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await ctx.newPage();

  console.log(`\n★ Local-first e2e (base ${BASE}, user ${USERNAME})`);

  // ---- Register ----
  async function signUp(tab, email) {
    await tab.goto(BASE + '/#/register', { waitUntil: 'networkidle' });
    await tab.getByRole('checkbox').check();
    await tab.getByLabel('Email', { exact: true }).fill(email);
    await tab.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await tab.getByRole('button', { name: 'Create account', exact: true }).click();
    await tab.getByRole('button', { name: 'Continue', exact: true }).click();
    await tab.getByRole('button', { name: /Skip for now/ }).click();
    await tab.getByLabel('Message Sing AI', { exact: true }).waitFor();
  }
  await signUp(page, EMAIL);
  // The chat surface has a composer textarea; landed >= the auth pages.
  const composerForCheck = page.locator('textarea').first();
  const hasComposer = (await composerForCheck.count()) > 0;
  const bodyAfterReg = await page.locator('body').innerText();
  check('regist: landed on the chat surface after register', hasComposer && !/Register|Sign up/i.test(bodyAfterReg.slice(0, 600)));

  // ---- Network listeners (attached before the first send) ----
  let sawInfer = false;
  let sawStream = false;
  page.on('request', (r) => {
    if (r.url().includes('/api/chat/infer')) sawInfer = true;
    if (r.url().includes('/api/chat/stream')) sawStream = true;
  });

  // Wait for this user turn, independently of any background title/memory job.
  const composer = page.getByLabel('Message Sing AI', { exact: true });
  const stop = page.getByRole('button', { name: 'Stop generating' });
  async function send(text, timeout = 60000) {
    await composer.fill(text);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/chat/infer') && r.request().postDataJSON()?.content === text, { timeout }),
      composer.press('Enter'),
    ]);
    if (!response.ok()) throw new Error('Inference returned ' + response.status() + ' ' + (await response.text()).slice(0, 300));
    // The SSE reader stops on the terminal event. Edge may keep the transport
    // open, so Response.finished() can outlive the completed UI indefinitely.
    await stop.waitFor({ state: 'hidden', timeout });
    const body = await page.locator('body').innerText();
    if (/needs more credits|too many requests|already generating/i.test(body)) throw new Error(body.slice(-550));
    return body;
  }
  const first = await send('Hello Sing');
  check('send: user message "Hello Sing" appears', first.includes('Hello Sing'));
  check('infer: stateless /api/chat/infer was called', sawInfer);
  check('no legacy-stream: /api/chat/stream was NEVER called', !sawStream);
  const hasReply = /simulated streaming response/i.test(first);
  check('stream: new account received a real mock response on its starter balance', hasReply);
  if (!hasReply) throw new Error(first.slice(-550));
  await afterFirstReply?.();
  const usage = async () => {
    const response = await page.request.get(BASE + '/api/usage');
    if (!response.ok()) throw new Error('Cannot read isolated account balances');
    return (await response.json()).summary;
  };
  if (afterFirstReply) {
    const first = await usage();
    const again = await usage();
    check('credits: weekly grant is issued once and limited by the rolling balance',
      first.weekly_issued === 100000000 && again.weekly_issued === first.weekly_issued &&
      first.five_hour.limit === 20000000 && again.credits_remaining === again.five_hour.remaining &&
      again.five_hour.used > 0 && !again.guest);
    check('credits: signed-in account starts with ten separate image credits', first.images.remaining === 10);
  }

  const tBody = await send('What is (2 + 3) * 4? Use the calculator.');
  check('tools: assistant rendered the calculator result', /calculation result is/i.test(tBody) && /20/.test(tBody));

  // ---- Refresh recovery ----
  await page.reload({ waitUntil: 'networkidle' });
  await delay(1500);
  const afterReload = await page.locator('body').innerText();
  check('refresh: conversation title/list restored after reload', /Hello Sing|Use the calculator/i.test(afterReload));

  // ---- Conversation switching: create a new chat ----
  await page.locator('button:has-text("New chat"), button:has-text("New")').first().click();
  await delay(1200);
  const n1 = await page.locator('body').innerText();
  if (process.env.E2E_DEBUG) console.log('AFTER-NEW-CHAT:', JSON.stringify(n1.slice(0, 400)));
  check('switch: a new empty conversation starts', await page.getByRole('button', { name: 'Help me write something' }).isVisible());

  // ---- Account isolation: a second user must not see the first user's chats ----
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await signUp(page2, 'other-' + suffix + '@test.local');
  const otherBody = await page2.locator('body').innerText();
  check('isolation: second account does NOT see the first account\'s local chats', !/Hello Sing/.test(otherBody) && !/Use the calculator/.test(otherBody));
  await ctx2.close();

  const [bridge] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/chat/tool-result') && r.ok()),
    send('searchmem remember my favorite color'),
  ]);
  check('local-bridge: client tool round-trip completed', bridge.ok() && !await stop.isVisible());

  const lengthBody = await send('length-test give me a maximal output', 120000);
  if (!/STREAM-INTEGRITY-CHECK/.test(lengthBody)) console.log('Output limit result:', lengthBody.slice(-560));
  check('length: response recovered or offers Continue', /STREAM-INTEGRITY-CHECK/.test(lengthBody) ||
    (/output limit reached|incomplete/i.test(lengthBody) && /continue generating/i.test(lengthBody)));

  // Keep the mock's length-test sentinel out of subsequent conversation history.
  await page.locator('button:has-text("New chat")').first().click();
  await page.getByRole('button', { name: 'Help me write something' }).waitFor();
  await page.locator('input[type="file"]').first().setInputFiles(path.join(__dirname, 'fixtures', 'tiny.png'));
  await delay(500);
  const imgBody = await send('Here is an image');
  const persistedImage = await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('sing-ai-local');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('messages').objectStore('messages').getAll();
      read.onerror = () => reject(read.error);
      read.onsuccess = () => resolve(read.result.some(m => m.content === 'Here is an image' &&
        m.attachments?.some(file => file.mime === 'image/png' && file.mediaId)));
      db.close();
    };
  }));
  if (afterFirstReply) check('credits: attaching an image spends no image credits', (await usage()).images.remaining === 10);
  check('image: uploaded image persisted in active chat', persistedImage && /simulated streaming response|calculation result is/i.test(imgBody));

  await page.locator('button:has-text("New chat")').first().click();
  await page.getByRole('button', { name: 'Help me write something' }).waitFor();
  await composer.fill('A very long reply please');
  await composer.press('Enter');
  await stop.click({ timeout: 6000 });
  await stop.waitFor({ state: 'hidden' });
  check('cancel: Stop ends generation and returns control', await composer.isEnabled());
  const reply = await send('hello, give me a short answer');
  check('release: next reply finishes and clears Stop', /You said: hello, give me a short answer/i.test(reply) && !await stop.isVisible());

  // ---- Server-persistence proof: the e2e user's local chats must NOT exist on
  // the server SQLite. Fetch the user's server conversations (same session) and
  // assert empty — local-first keeps everything in the browser IndexedDB.
  try {
    const resp = await page.evaluate(async (base) => {
      const r = await fetch(`${base}/api/conversations`, { credentials: 'include' });
      if (!r.ok) throw new Error('Cannot check server storage');
      return r.json();
    }, BASE);
    check('server-persistence: e2e user has ZERO server-side conversations', resp.length === 0);
  } catch (e) {
    check('server-persistence: e2e user has ZERO server-side conversations', false, String(e).slice(0, 100));
  }

  console.log(`\n=== E2E RESULT: ${passed} passed, ${failed} failed ===`);
  if (failed) console.log('Failures:', failures.join(', '));
  return failed === 0;
}

// Self-run when executed directly (not when imported by the isolated runner).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error('E2E error:', e);
    process.exit(2);
  });
}