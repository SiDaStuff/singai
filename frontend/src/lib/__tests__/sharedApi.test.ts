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
