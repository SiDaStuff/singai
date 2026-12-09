import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as web from '../api'
import * as workspace from '../../../../workspace/src/lib/api'

beforeEach(() => localStorage.clear())
afterEach(() => {
  web.clearSessionToken()
  workspace.clearSessionToken()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

for (const [name, api] of [['web', web], ['workspace', workspace]] as const) {
  describe(`${name} shared API behavior`, () => {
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

    it('preserves the desktop bearer token when /auth/me returns no replacement', async () => {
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
