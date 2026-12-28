import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveImageSource, saveTextFile } from '../nativeSave'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

for (const [kind, save, name, payload] of [
  ['text', () => saveTextFile('hello', 'folder/notes.txt'), 'notes.txt', 'aGVsbG8='],
  ['image', () => saveImageSource('data:image/png;base64,AQID', 'folder\\image.png'), 'image.png', 'AQID'],
] as const) {
  describe(`native ${kind} saving`, () => {
    it('passes the filename under the Rust command argument name', async () => {
      invoke.mockResolvedValue(true)
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      expect(await save()).toBe('saved')
      expect(invoke).toHaveBeenCalledExactlyOnceWith('save_data_file', {
        fileName: name, dataBase64: payload,
      })
      expect(click).not.toHaveBeenCalled()
    })
    it('honors picker cancellation without a fallback download', async () => {
      invoke.mockResolvedValue(false)
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      expect(await save()).toBe('cancelled')
      expect(click).not.toHaveBeenCalled()
    })
    it('reports picker failure without silently downloading or opening a tab', async () => {
      invoke.mockRejectedValue(new Error('picker unavailable'))
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      const open = vi.spyOn(window, 'open')
      expect(await save()).toBe('failed')
      expect(click).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
    })
  })
}

it('saves arbitrary binary sources through the native picker', async () => {
  invoke.mockResolvedValue(true)
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    blob: async () => ({ type: 'application/pdf', arrayBuffer: async () => new Uint8Array([0, 255, 128]).buffer }),
  })
  vi.stubGlobal('fetch', fetch)
  expect(await saveImageSource('blob:attachment', 'report.pdf')).toBe('saved')
  expect(invoke).toHaveBeenCalledExactlyOnceWith('save_data_file', {
    fileName: 'report.pdf', dataBase64: 'AP+A',
  })
})

it('does not download silently when fetching a native save source fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
  expect(await saveImageSource('https://example.com/image.png', 'image.png')).toBe('failed')
  expect(invoke).not.toHaveBeenCalled()
  expect(click).not.toHaveBeenCalled()
})
