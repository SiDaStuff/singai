import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as web from '../api'
import * as workspace from '../../../../workspace/src/lib/api'

beforeEach(() => localStorage.clear())
afterEach(() => {
  web.clearSessionToken()
  workspace.clearSessionToken()
  web.setLocalToolHandler(null)
  workspace.setLocalToolHandler(null)
  web.setUnauthorizedHandler(null)
  workspace.setUnauthorizedHandler(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

for (const [name, api] of [['web', web], ['workspace', workspace]] as const) {
  describe(`${name} shared API behavior`, () => {
    it('accepts private phase signals without text and only valid measured rates', async () => {
      const body = 'event: thinking_start\ndata: {}\n\nevent: thinking\ndata: legacy private text\n\nevent: thinking_summary\ndata: Public overview\n\nevent: pass_rate\ndata: NaN\n\nevent: pass_rate\ndata: -5\n\nevent: pass_rate\ndata: 23.8\n\nevent: done\ndata: {"status":"success","content":"ok"}\n\n'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], u => { updates.push(u); if (u.type === 'done') resolve() }, reject)
      })
      expect(updates.slice(0, -1)).toEqual([
        { type: 'thinking_start' }, { type: 'thinking_start' },
        { type: 'thinking', text: 'Public overview' }, { type: 'pass_rate', tokensPerSecond: 23.8 },
      ])
    })

    it('uses saved Auto defaults and sends Fast or Strong only for Auto requests', async () => {
      const bodies: Record<string, unknown>[] = []
      vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)))
        return new Response('event: done\ndata: {"status":"success","finish_reason":"stop","content":"ok"}\n\n')
      }))
      for (const [model, variant] of [['auto', 'auto'], ['auto', 'fast'], ['auto', 'strong'], ['Manual', 'fast']]) {
        for (const legacy of [false, true]) {
          await new Promise<void>((resolve, reject) => {
            const done = (update: web.StreamUpdate) => { if (update.type === 'done') resolve() }
            const opts = { auto_variant: variant, thinking_level: 'high' }
            if (legacy) api.streamChat(1, model, 'hello', done, reject, opts)
            else api.inferChat('test', model, 'hello', [], done, reject, opts)
          })
          expect(bodies.at(-1)).toMatchObject({ model, thinking_level: 'high' })
          expect(bodies.at(-1)?.auto_variant).toBe(model === 'auto' && variant !== 'auto' ? variant : undefined)
        }
      }
    })

    it('handles split CRLF, UTF-8 and bursts of file progress without ever executing a preview', async () => {
      const execute = vi.fn()
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({ start(c) {
        const progress = (lines: number) => `event: tool_progress\r\ndata: ${JSON.stringify({ index: 1, name: 'edit_file', file: 'café.md', lines, content: 'private body' })}\r\n\r\n`
        for (const byte of encoder.encode(progress(8))) c.enqueue(Uint8Array.of(byte))
        c.enqueue(encoder.encode(progress(9) + 'event: tool_progress\ndata: {"name":"bad tool"}\n\n' + 'event: delta\ndata: next\n\n'.repeat(1000) + 'event: done\ndata: {"status":"success"}'))
        c.close()
      } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], u => { updates.push(u); if (u.type === 'done') resolve() }, reject, { toolHandler: execute })
      })
      expect(updates.filter(u => u.type === 'tool_progress').map(u => u.progress)).toEqual([8, 9].map(lines => ({ index: 1, name: 'edit_file', file: 'café.md', lines })))
      expect(updates.filter(u => u.type === 'delta')).toHaveLength(1000)
      expect(execute).not.toHaveBeenCalled()
    })

    it('uses only display fields from tool previews and preserves a single cancelled slot', async () => {
      const execute = vi.fn()
      const previews = [
        { index: 1, name: 'web_search', id: 's', query: 'routes', file: 'ignored', lines: 4, command: 'ignored' },
        { index: 2, name: 'run_command', command: 'npm test', query: 'ignored' },
        { index: 3, name: 'personal_memory', query: 'private', arguments: 'ignored', file: 'ignored', lines: 1 },
        { index: 4, name: 'read_project_file', file: 'src/App.tsx', lines: 55 },
        { index: 5, name: 'future_tool', query: 'ignored', command: 'ignored' },
        { index: 1, name: 'web_search', id: 's', cancelled: true },
        { index: -1, name: 'web_search' },
      ]
      const body = previews.map(value => `event: tool_progress\ndata: ${JSON.stringify(value)}\n\n`).join('') + 'event: done\ndata: {"status":"success"}\n\n'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], u => { updates.push(u); if (u.type === 'done') resolve() }, reject, { toolHandler: execute })
      })
      expect(updates.filter(u => u.type === 'tool_progress').map(u => u.progress)).toEqual([
        { index: 1, name: 'web_search', id: 's', query: 'routes' },
        { index: 2, name: 'run_command', command: 'npm test' },
        { index: 3, name: 'personal_memory' },
        { index: 4, name: 'read_project_file', file: 'src/App.tsx' },
        { index: 5, name: 'future_tool' }, previews[5],
      ])
      expect(execute).not.toHaveBeenCalled()
    })

    it('only accepts valid observed preparation milliseconds', async () => {
      const body = [37_000, -1, 0.25, '99', null].map((preparation_ms, i) =>
        `event: tool\ndata: ${JSON.stringify({ name: 'create_file', status: 'start', id: String(i), preparation_ms })}\n\n`
      ).join('') + 'event: done\ndata: {"status":"success"}\n\n'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const times: Array<number | undefined> = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], u => {
          if (u.type === 'tool') times.push(u.tool?.preparationMs)
          if (u.type === 'done') resolve()
        }, reject)
      })
      expect(times).toEqual([37_000, undefined, undefined, undefined, undefined])
    })

    it('does not read again after an explicit terminal even when the socket stays open', async () => {
      const read = vi.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('event: done\ndata: {"status":"success","finish_reason":"stop","content":"ends with"}\n\n') })
        .mockImplementation(() => new Promise(() => {}))
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => ({ read }) } }))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], (u) => { updates.push(u); if (u.type === 'done') resolve() }, reject)
      })
      await Promise.resolve()
      expect(read).toHaveBeenCalledTimes(1)
      expect(updates[0]).toMatchObject({ type: 'done', finish_reason: 'stop', content: 'ends with' })
    })

    it('never manufactures success when transport closes without a terminal', async () => {
      const body = new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(new TextEncoder().encode('event: delta\ndata: partial answer\n\n'))
        c.close()
      } })
      const fetch = vi.fn().mockResolvedValue(new Response(body))
      vi.stubGlobal('fetch', fetch)
      const updates: web.StreamUpdate[] = []
      const error = await new Promise<Error>((resolve) => {
        api.inferChat('fixture', 'auto', 'hello', [], (u) => updates.push(u), resolve)
      })
      expect(error.message).toContain('before completion')
      expect(updates.some((u) => u.type === 'done')).toBe(false)
      expect(updates.find((u) => u.type === 'delta')?.text).toBe('partial answer')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it.each(['{broken', 'null', '{}', '[]'])('reports malformed completion %s as an error', async (payload) => {
      const body = new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(new TextEncoder().encode(`event: done\ndata: ${payload}\n\n`))
        c.close()
      } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], (u) => { updates.push(u); if (u.type === 'error') resolve() }, reject)
      })
      expect(updates).toEqual([expect.objectContaining({ type: 'error', status: 'stream_error' })])
    })

    it('does not emit stale content or errors after manual Stop', async () => {
      let completeRead!: (value: { done: boolean; value: Uint8Array }) => void
      const read = vi.fn().mockImplementation(() => new Promise((resolve) => { completeRead = resolve }))
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => ({ read }) } }))
      const updates: web.StreamUpdate[] = []
      const error = vi.fn()
      const cancel = api.inferChat('fixture', 'auto', 'hello', [], (u) => updates.push(u), error)
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      cancel()
      completeRead({ done: false, value: new TextEncoder().encode('event: delta\ndata: stale\n\n') })
      await Promise.resolve()
      await Promise.resolve()
      expect(updates).toEqual([])
      expect(error).not.toHaveBeenCalled()
    })

    it('sends the current user prompt exactly once over the wire and restricts summary requests', async () => {
      const body = new ReadableStream<Uint8Array>({start(c){c.enqueue(new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'));c.close()}})
      const fetch = vi.fn().mockResolvedValue(new Response(body))
      vi.stubGlobal('fetch',fetch)
      await new Promise<void>((resolve,reject)=>api.inferChat('fixture','auto','current',[{role:'user',content:'previous'},{role:'assistant',content:'prior answer'},{role:'user',content:'current'}],u=>{if(u.type==='done')resolve()},reject,{tools_enabled:false,max_output_tokens:2048}))
      const request = JSON.parse(fetch.mock.calls[0][1].body)
      expect(request.content).toBe('current')
      expect(request.context).toEqual([{role:'user',content:'previous'},{role:'assistant',content:'prior answer'}])
      expect(request).toMatchObject({tools_enabled:false,max_output_tokens:2048})
    })

    it.each([400,401,403,413,429,500])('does not replay an HTTP %s rejection as a new generation', async (status) => {
      const unauthorized = vi.fn()
      api.setUnauthorizedHandler(unauthorized)
      const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({error:{message:'rejected'}}),{status}))
      vi.stubGlobal('fetch',fetch)
      const error = await new Promise<Error>(resolve=>api.inferChat('fixture','auto','hello',[],()=>{},resolve))
      expect(error.message).toBe('rejected')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(unauthorized).toHaveBeenCalledTimes(status===401?1:0)
    })

    it('never replays a generation whose POST acknowledgement was lost', async () => {
      const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
      vi.stubGlobal('fetch', fetch)
      const error = await new Promise<Error>((resolve) => api.inferChat('fixture', 'auto', 'create a file', [], () => {}, resolve))
      expect(error.message).toContain('Failed to fetch')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('delivers every source line through a large client tool frame split inside UTF-8 and CRLF', async () => {
      const encoder = new TextEncoder()
      const content = '\r\n\t🧭\\n  \r\n' + '    log("hello")  \n'.repeat(9000) + '\r\n\tend()  \n\n'
      const args = { name: 'source.py', kind: 'py', content }
      const payload = JSON.stringify({ request_id: 'source', tool_id: 'create_artifact', args })
      const frame = encoder.encode('event: client_tool_request\r\ndata: ' + payload + '\r\n\r\n')
      const split = frame.indexOf(0xf0) + 2
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({ start(c) {
        stream = c
        c.enqueue(frame.slice(0, split))
        c.enqueue(frame.slice(split, -1))
        c.enqueue(frame.slice(-1))
      } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const execute = vi.fn((_req: web.LocalToolRequest) => {
        stream.enqueue(encoder.encode('event: done\ndata: {"status":"success"}\n\n'))
        stream.close()
      })
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], u => { if (u.type === 'done') resolve() }, reject, { toolHandler: execute })
      })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0][0].args).toEqual(args)
    })

    it('executes a repeated client-tool request id at most once', async () => {
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const frame = 'event: client_tool_request\ndata: {"request_id":"duplicate","tool_id":"create_file","args":{}}\n\n'
      const body = new ReadableStream<Uint8Array>({ start(c) { stream = c; c.enqueue(new TextEncoder().encode(frame + frame)) } })
      const execute = vi.fn(async (req: web.LocalToolRequest) => api.postToolResult(req.request_id, { ok: true }))
      api.setLocalToolHandler(execute)
      const fetch = vi.fn().mockImplementation((url: string) => {
        if (url.endsWith('/chat/tool-result')) {
          stream.enqueue(new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'))
          stream.close()
          return Promise.resolve(new Response(null, { status: 204 }))
        }
        return Promise.resolve(new Response(body))
      })
      vi.stubGlobal('fetch', fetch)
      await new Promise<void>((resolve, reject) => api.inferChat('fixture', 'auto', 'hello', [], (u) => { if (u.type === 'done') resolve() }, reject))
      expect(execute).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/chat/tool-result'))).toHaveLength(1)
    })

    it('returns a tool error rather than leaving the backend waiting when no bridge is installed', async () => {
      api.setLocalToolHandler(null)
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({start(c){stream=c;c.enqueue(new TextEncoder().encode('event: client_tool_request\ndata: {"request_id":"r1","tool_id":"read_project_file","args":{}}\n\n'))}})
      const fetch = vi.fn().mockImplementation((url: string)=>{
        if(url.endsWith('/chat/tool-result')) {
          stream.enqueue(new TextEncoder().encode('event: done\ndata: {"status":"success"}\n\n'));stream.close()
          return Promise.resolve(new Response(null,{status:204}))
        }
        return Promise.resolve(new Response(body))
      })
      vi.stubGlobal('fetch',fetch)
      await new Promise<void>((resolve,reject)=>api.inferChat('fixture','auto','hello',[],u=>{if(u.type==='done')resolve()},reject))
      const post = fetch.mock.calls.find(([url])=>String(url).endsWith('/chat/tool-result'))!
      expect(JSON.parse(post[1].body).result.error).toContain('unavailable')
    })

    it('ends only the owning stream if an executed tool result cannot be delivered', async () => {
      const execute = vi.fn(async(req: web.LocalToolRequest)=>api.postToolResult(req.request_id,{ok:true}))
      api.setLocalToolHandler(execute)
      const body = new ReadableStream<Uint8Array>({start(c){c.enqueue(new TextEncoder().encode('event: client_tool_request\ndata: {"request_id":"r1","tool_id":"create_file","args":{}}\n\n'))}})
      const fetch = vi.fn().mockImplementation((url:string)=>url.endsWith('/chat/tool-result')?Promise.reject(new Error('offline')):Promise.resolve(new Response(body)))
      vi.stubGlobal('fetch',fetch)
      const updates: web.StreamUpdate[]=[]
      await new Promise<void>((resolve,reject)=>api.inferChat('fixture','auto','hello',[],u=>{updates.push(u);if(u.type==='error')resolve()},reject))
      expect(execute).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls.filter(([url])=>String(url).endsWith('/chat/tool-result'))).toHaveLength(2)
      expect(updates.at(-1)).toMatchObject({type:'error',status:'local_tool_delivery_error'})
    })

    it('retries result delivery without executing a state-changing operation twice', async () => {
      const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Response(null,{status:204}))
      vi.stubGlobal('fetch',fetch)
      expect(await api.postToolResult('r1',{ok:true,created:'file'})).toBe(true)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body)
    })

    it('preserves complete tool results beyond the old transport cutoff', async () => {
      const fetch=vi.fn().mockResolvedValue(new Response(null,{status:204}))
      vi.stubGlobal('fetch',fetch)
      expect(await api.postToolResult('r1',{stdout:'x'.repeat(150000)})).toBe(true)
      expect(JSON.parse(fetch.mock.calls[0][1].body).result).toEqual({stdout:'x'.repeat(150000)})
    })

    it('preserves the desktop bearer token when /auth/session returns no replacement', async () => {
      api.adoptSessionToken('fixture-token')
      const fetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 7 }, token: null })))
        .mockResolvedValueOnce(new Response(JSON.stringify([])))
      vi.stubGlobal('fetch', fetch)
      await api.authApi.me()
      await api.convApi.list()
      const headers = new Headers(fetch.mock.calls[1][1].headers)
      expect(headers.get('Authorization')).toBe('Bearer fixture-token')
    })

    it('treats an empty session response as signed out', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
      await expect(api.authApi.me()).resolves.toBeNull()
    })

    it('clears local bearer credentials even when logout cannot reach the server', async () => {
      api.adoptSessionToken('fixture-token')
      const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(new Response(JSON.stringify([])))
      vi.stubGlobal('fetch', fetch)
      await expect(api.authApi.logout()).rejects.toThrow('offline')
      expect(localStorage.getItem('singai:desktop:token')).toBeNull()
      await api.convApi.list()
      expect(new Headers(fetch.mock.calls[1][1].headers).has('Authorization')).toBe(false)
    })

    it('drops malformed and empty image events but preserves valid inline images', async () => {
      const raw = [
        'event: image\ndata: {"b64":""}\n\n',
        'event: image\ndata: {"mime":"image/png"}\n\n',
        'event: image\ndata: {broken json}\n\n',
        'event: image\ndata: {"b64":"eA==","mime":"image/png"}\n\n',
        'event: done\ndata: {"status":"success"}\n\n',
      ].join('')
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(raw))
        controller.close()
      } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
      const updates: web.StreamUpdate[] = []
      await new Promise<void>((resolve, reject) => {
        api.inferChat('fixture', 'auto', 'hello', [], (update) => {
          updates.push(update)
          if (update.type === 'done' || update.type === 'error') resolve()
        }, reject)
      })
      expect(updates.filter((update) => update.type === 'image')).toEqual([
        { type: 'image', image: 'data:image/png;base64,eA==' },
      ])
      expect(updates.some((update) => update.type === 'error')).toBe(false)
    })
  })
}
