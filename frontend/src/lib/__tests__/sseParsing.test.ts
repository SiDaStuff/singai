// SSE streaming reliability (Part 2/4): the frontend must reconstruct the EXACT
// assistant text even when deltas contain embedded newlines and the network
// splits events / UTF-8 at arbitrary boundaries. The previous line-splitter
// dropped content after embedded newlines; this proves the frame parser does not.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { inferChat } from '../api'

/** Deterministic, Markdown-heavy response (the regression fixture). */
const FIXTURE = [
  '# Heading One\n\n',
  'A **bold** and *italic* and ~~strike~~ paragraph with `inline code` and a [link](https://sing.dev).\n\n',
  '## Heading Two\n\n',
  '- item one\n',
  '- item two\n',
  '  1. nested numbered\n',
  '  2. second\n',
  '\n',
  '| A | B |\n',
  '|---|---|\n',
  '| 1 | 2 |\n',
  '\n',
  '> a blockquote\n',
  '\n',
  '```html\n<div class="x">hi &amp; bye</div>\n<script>alert(1)</script>\n```\n\n',
  '```js\nconst x = { y: 2 };\n```\n\n',
  'Some math: $E = mc^2$ and λ, emoji 🎉.\n\n',
  'Trailing spaces keep   three spaces.\n',
  '  indented line\n',
].join('')

/** Build a proper SSE body for a list of content chunks (each becomes a delta
 *  frame; embedded newlines become separate `data:` fields, exactly as axum emits). */
function sseBody(chunks: string[]): string {
  let out = ''
  for (const c of chunks) {
    out += 'event: delta\n'
    for (const line of c.replace(/\r/g, '').split('\n')) {
      out += `data: ${line}\n`
    }
    out += '\n'
  }
  return out
}

/** Mock global fetch to return a stream of byte chunks (arbitrary split). */
function mockStream(text: string, splitAt: (bytes: Uint8Array, i: number) => number) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text)
  const chunks: Uint8Array[] = []
  let i = 0
  while (i < bytes.length) {
    const next = splitAt(bytes, i)
    chunks.push(bytes.slice(i, next))
    i = next
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((c) => controller.enqueue(c))
      controller.close()
    },
  })
  const bodyRes = { body: stream, ok: true, status: 200 } as unknown as Response
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(bodyRes))
}

function collect(cb?: (u: { type: string; delta?: string; text?: string }) => void) {
  let all = ''
  let done = false
  inferChat('c', 'auto', 'hi', [], (u) => {
    if (u.type === 'delta' && u.text) all += u.text
    if (u.type === 'done') done = true
    cb && cb(u as never)
  }, () => {})
  return { get all() { return all }, get done() { return done } }
}

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 50))
}

beforeEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('SSE frame parsing — exact text reconstruction', () => {
  it('reconstructs a multi-newline Markdown fixture byte-for-byte', async () => {
    // The WHOLE fixture is one provider delta; axum splits it into many `data:`
    // lines (one per `\n`, including blank lines) within a single SSE frame. The
    // frame parser must rejoin them with `\n` to recover the exact source.
    mockStream(sseBody([FIXTURE]), (b, i) => i + Math.floor(b.length / 7 + 1)) // arbitrary splits
    const cc = collect()
    await flush()
    expect(cc.all).toBe(FIXTURE)
  })

  it('handles a delta with an embedded newline inside a single block', async () => {
    // A single delta containing paragraph breaks. axum splits it into separate
    // `data:` lines; the frame parser must rejoin them exactly.
    const text = 'para one\n\npara two\n- bullet\n- bullet2\n'
    mockStream(sseBody([text]), () => Infinity)
    const cc = collect()
    await flush()
    expect(cc.all).toBe('para one\n\npara two\n- bullet\n- bullet2\n')
  })

  it('does not drop or reorder rapid deltas', async () => {
    const parts = ['a', 'b', 'c', 'd', 'e']
    mockStream(sseBody(parts), (_b, i) => i + 1) // one byte at a time
    const cc = collect()
    await flush()
    expect(cc.all).toBe('abcde')
  })

  it('preserves UTF-8 split across byte chunks', async () => {
    // Emoji + accented chars split mid-multibyte: the TextDecoder must reassemble.
    const text = 'héllo wörld 🎉 λ end\n'
    mockStream(sseBody([text]), (_b, i) => i + 2) // split every 2 bytes
    const cc = collect()
    await flush()
    expect(cc.all).toBe(text)
  })

  it('treats the blank line as the frame terminator, not content', async () => {
    // Matches the exact bytes axum emits for two deltas separated by a blank line.
    const raw = 'event: delta\ndata: one\ndata:  two\n\nevent: delta\ndata: three\n\n'
    mockStream(raw, (_b, i) => i + 3)
    const cc = collect()
    await flush()
    // `data:  two` → one separator space dropped, the content space kept (" two").
    expect(cc.all).toBe('one\n two' + 'three')
  })

  it('handles mixed LF and CRLF frame terminators in one network chunk', async () => {
    const raw = 'event: delta\ndata: first\n\nevent: delta\r\ndata: second\r\n\r\n'
    mockStream(raw, () => Infinity)
    const cc = collect()
    await flush()
    expect(cc.all).toBe('firstsecond')
  })

  it('surfaces a server keep-alive comment as a heartbeat (never as content)', async () => {
    // axum's SSE keep-alive is a comment frame (: keep-alive). It carries no
    // content, but the UI uses it to prove the turn is still alive instead of
    // looking frozen during a long silent provider pass.
    const raw = ': keep-alive\n\nevent: delta\ndata: hi\n\n: keep-alive\n\n'
    mockStream(raw, (_b, i) => i + 4)
    const events: string[] = []
    inferChat('c', 'auto', 'hi', [], (u) => events.push(u.type), () => {})
    await flush()
    expect(events.filter((e) => e === 'heartbeat')).toHaveLength(2)
    // The heartbeat never leaks into the answer text.
    mockStream(raw, (_b, i) => i + 4)
    const cc = collect()
    await flush()
    expect(cc.all).toBe('hi')
  })

  it('preserves provider token counters including explicit zero', async () => {
    mockStream('event: done\ndata: {"status":"success","input_tokens":1234,"output_tokens":0,"input_usage_source":"provider"}\n\n', () => Infinity)
    const events: { input_tokens?: number; output_tokens?: number; input_usage_source?: string }[] = []
    inferChat('c', 'auto', 'hi', [], (u) => { if (u.type === 'done') events.push(u) }, () => {})
    await flush()
    expect(events).toHaveLength(1)
    expect(events[0].input_tokens).toBe(1234)
    expect(events[0].output_tokens).toBe(0)
    expect(events[0].input_usage_source).toBe('provider')
  })

  it('surfaces a terminal error event with its message (never a silent failure)', async () => {
    // A provider failure / insufficient-credit stop arrives as `event: error` with
    // a JSON payload. The UI must receive the human-readable message so it can
    // explain what happened instead of showing a generic failure.
    const raw =
      'event: error\ndata: {"status":"provider_error","message":"Logfare stream error: connection reset"}\n\n'
    mockStream(raw, (_b, i) => i + 5)
    const events: { type: string; status?: string; message?: string }[] = []
    inferChat('c', 'auto', 'hi', [], (u) => events.push(u as never), () => {})
    await flush()
    const err = events.find((e) => e.type === 'error')
    expect(err).toBeTruthy()
    expect(err!.status).toBe('provider_error')
    expect(err!.message).toContain('connection reset')
  })
})


it('preserves the server error code for HTTP stream failures', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: { code: 'guest_feature_unavailable', message: 'Guest chat supports text messages.' } }) }))
  const onError = vi.fn()
  inferChat('c', 'auto', 'hi', [], vi.fn(), onError)
  await flush()
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'guest_feature_unavailable', status: 403 }))
})
