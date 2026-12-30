import { afterEach, expect, it, vi } from 'vitest'
import { haptic } from '../haptics'
import { setChatUi } from '../chatUi'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setChatUi({ haptics: true }) })

it('honors the haptics preference, visibility and tap throttling', () => {
  const vibrate = vi.fn()
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate })
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10000)
  setChatUi({ haptics: true })
  haptic('send')
  haptic('tap')
  expect(vibrate).toHaveBeenCalledTimes(1)
  expect(vibrate).toHaveBeenCalledWith(16)
  clock.mockReturnValue(10100)
  setChatUi({ haptics: false })
  haptic('success')
  expect(vibrate).toHaveBeenCalledTimes(1)
  setChatUi({ haptics: true })
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  haptic('error')
  expect(vibrate).toHaveBeenCalledTimes(1)
})
