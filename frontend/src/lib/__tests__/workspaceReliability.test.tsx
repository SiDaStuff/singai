import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStoredImages } from '../../../../workspace/src/lib/useStoredImages'

vi.mock('../../../../workspace/src/lib/storage/attachments', () => ({ getAttachment: vi.fn() }))
import { getAttachment } from '../../../../workspace/src/lib/storage/attachments'

let observe: ReturnType<typeof vi.fn>
let disconnect: ReturnType<typeof vi.fn>
let intersect: IntersectionObserverCallback
beforeEach(() => {
  observe = vi.fn()
  disconnect = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback }
    observe = observe
    disconnect = disconnect
  })
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() })
  vi.mocked(getAttachment).mockReset()
})
afterEach(() => vi.unstubAllGlobals())

function Gallery({ account = 'one', ids, supplied }: { account?: string; ids: string[]; supplied?: string[] }) {
  const { ref, images } = useStoredImages(account, ids, supplied)
  return <div ref={ref}>{images.map((src, i) => <img key={i} src={src} alt="restored" />)}</div>
}

describe('desktop saved-image memory lifecycle', () => {
  it('does not read blobs until visible, reads only the current account, and revokes on unmount', async () => {
    vi.mocked(getAttachment).mockResolvedValue({ blob: new Blob(['image']) } as never)
    const { unmount } = render(<Gallery ids={['image-one']} />)
    expect(observe).toHaveBeenCalledOnce()
    expect(getAttachment).not.toHaveBeenCalled()
    await act(async () => intersect([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver))
    await waitFor(() => expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:preview'))
    expect(getAttachment).toHaveBeenCalledWith('one', 'image-one')
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('a late blob lookup cannot retain a URL after changing chats', async () => {
    let resolve!: (value: never) => void
    vi.mocked(getAttachment).mockReturnValue(new Promise((r) => { resolve = r }))
    const { unmount } = render(<Gallery ids={['slow-image']} />)
    act(() => intersect([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver))
    unmount()
    await act(async () => resolve({ blob: new Blob(['image']) } as never))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('keeps already supplied live images without duplicate IndexedDB work', () => {
    const { result } = renderHook(() => useStoredImages('one', ['id'], ['data:image/png;base64,eA==']))
    expect(result.current.images).toEqual(['data:image/png;base64,eA=='])
    expect(getAttachment).not.toHaveBeenCalled()
  })
})
