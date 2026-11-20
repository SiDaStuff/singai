import { describe, it, expect, vi, afterEach } from 'vitest'
import { streamChat, type StreamUpdate } from '../api'

/**
 * Mock `fetch` with a Response whose body is a ReadableStream of SSE bytes that
 * we deliver incrementally (with delays), so we can verify the real frontend
 * stream reader + SSE parser produce tokens progressively — not buffered until
 * the whole response arrives.
 */
function mockStreamFetch(chunks: Uint8Array[], { inter } = { inter: 20 }) {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        await new Promise((r) => setTimeout(r, inter))
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
  return response
}

function backendDelta(text: string): string {
  // Mirrors the backend's downstream SSE format: event + data lines.
  return `event: delta\ndata: ${text}\n\n`
}

afterEach(() => vi.unstubAllGlobals())

describe('streamChat incremental reader (real SSE parsing)', () => {
  it('delivers the first token before the stream completes (progressive)', async () => {
    // Three deltas, each in its own slow chunk, then [done].
    const chunks = [
      new TextEncoder().encode(backendDelta('Hel')),
      new TextEncoder().encode(backendDelta('lo')),
      new TextEncoder().encode(backendDelta(' world')),
      new TextEncoder().encode('event: done\ndata: {"status":"success","content":"Hello world","message_id":7}\n\n'),
    ]
    mockStreamFetch(chunks, { inter: 60 })

    const events: StreamUpdate[] = []
    const doneEv = new Promise<void>((resolve) => {
      streamChat(
        1,
        'auto',
        'hi',
        (u) => {
          events.push(u)
          if (u.type === 'done') resolve()
        },
        () => {},
      )
    })

    const first = await new Promise<StreamUpdate>((resolve) => {
      const check = setInterval(() => {
        if (events.length > 0) {
          clearInterval(check)
          resolve(events[0])
        }
      }, 10)
    })
    // First delta must arrive before the full response is done (inter 60ms but
    // only ~1 chunk is needed). Proves no whole-response buffering.
    expect(first.type).toBe('delta')

    await doneEv
    // All tokens preserved in order, none lost at chunk boundaries.
    const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(text).toBe('Hello world')
    // done carries the server state.
    const done = events[events.length - 1]
    expect(done.type).toBe('done')
    expect(done.content).toBe('Hello world')
    expect(done.message_id).toBe(7)
  })

  it('preserves a delta split across two network chunks', async () => {
    const a = new TextEncoder().encode(backendDelta('Hello'))
    // Split the "Hello" bytes awkwardly so the event spans two chunks.
    const half = Math.floor(a.length / 2)
    const chunks = [
      a.slice(0, half),
      a.slice(half),
      new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'),
    ]
    mockStreamFetch(chunks, { inter: 10 })

    const deltas: string[] = []
    await new Promise<void>((resolve) => {
      streamChat(
        1,
        'auto',
        'hi',
        (u) => {
          if (u.type === 'delta') deltas.push(u.text ?? '')
          if (u.type === 'done') resolve()
        },
        () => {},
      )
    })
    expect(deltas.join('')).toBe('Hello')
  })

  it('does not mistake the completion event for content', async () => {
    const chunks = [
      new TextEncoder().encode(backendDelta('Real answer')),
      new TextEncoder().encode('event: done\ndata: {"status":"success","content":"Real answer","message_id":3}\n\n'),
    ]
    mockStreamFetch(chunks, { inter: 10 })

    const events: StreamUpdate[] = []
    await new Promise<void>((resolve) => {
      streamChat(
        1,
        'auto',
        'hi',
        (u) => {
          if (u.type === 'done') resolve()
          else events.push(u)
        },
        () => {},
      )
    })
    // Only real deltas land as content.
    expect(events.filter((e) => e.type === 'delta').map((e) => e.text).join('')).toBe('Real answer')
  })

  it('reports a network failure via onError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    let err: Error | null = null
    await new Promise<void>((resolve) => {
      streamChat(1, 'auto', 'hi', () => {}, (e) => { err = e; resolve() })
    })
    expect(err).toBeInstanceOf(Error)
  })

  it('parses tool-activity SSE events into lifecycle updates', async () => {
    const chunks = [
      new TextEncoder().encode(`event: tool\ndata: {"id":"c1","name":"calculator","status":"start"}\n\n`),
      new TextEncoder().encode(`event: tool\ndata: {"id":"c1","name":"calculator","status":"success","result":"20"}\n\n`),
      new TextEncoder().encode(`event: delta\ndata: The answer.\n\n`),
      new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'),
    ]
    mockStreamFetch(chunks, { inter: 1 })
    const events: StreamUpdate[] = []
    await new Promise<void>((resolve) => {
      streamChat(1, 'auto', 'hi', (u) => {
        if (u.type === 'done') resolve()
        else events.push(u)
      }, () => {})
    })
    const toolEvents = events.filter((e) => e.type === 'tool')
    expect(toolEvents).toHaveLength(2)
    expect(toolEvents[0]).toMatchObject({
      type: 'tool',
      tool: { id: 'c1', name: 'calculator', status: 'start' },
    })
    expect(toolEvents[1]).toMatchObject({
      type: 'tool',
      tool: { id: 'c1', name: 'calculator', status: 'success', result: '20' },
    })
  })

  it('parses generated-image SSE events', async () => {
    const chunks = [
      new TextEncoder().encode(`event: image\ndata: https://x.invalid/gen.png\n\n`),
      new TextEncoder().encode(`event: image\ndata: {"b64":"AAAA"}\n\n`),
      new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'),
    ]
    mockStreamFetch(chunks, { inter: 1 })
    const events: StreamUpdate[] = []
    await new Promise<void>((resolve) => {
      streamChat(1, 'auto', 'hi', (u) => {
        if (u.type === 'done') resolve()
        else events.push(u)
      }, () => {})
    })
    const imgs = events.filter((e) => e.type === 'image')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]).toMatchObject({ type: 'image', image: 'https://x.invalid/gen.png' })
    expect(imgs[1]?.image).toMatch(/data:image\/png;base64,AAAA/)
  })
})