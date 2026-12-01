import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasPlayerFullscreen, togglePlayerFullscreen } from '../src/utils/fullscreen'

const documentFields = ['fullscreenElement', 'exitFullscreen', 'webkitExitFullscreen', 'webkitFullscreenElement'] as const
let originalDescriptors: Array<PropertyDescriptor | undefined>
beforeEach(() => {
  originalDescriptors = documentFields.map((field) => Object.getOwnPropertyDescriptor(document, field))
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null })
})
afterEach(() => {
  vi.restoreAllMocks()
  documentFields.forEach((field, index) => {
    const descriptor = originalDescriptors[index]
    if (descriptor) Object.defineProperty(document, field, descriptor)
    else Reflect.deleteProperty(document, field)
  })
})

describe('player fullscreen transport isolation', () => {
  it('requests the visible wrapper and exits standard fullscreen without touching media', () => {
    const display = document.createElement('div')
    const video = document.createElement('video')
    const request = vi.fn(() => Promise.resolve())
    const exit = vi.fn(() => Promise.resolve())
    const play = vi.spyOn(video, 'play')
    const pause = vi.spyOn(video, 'pause')
    Object.defineProperty(display, 'requestFullscreen', { value: request })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit })
    const fullscreen = vi.spyOn(document, 'fullscreenElement', 'get').mockReturnValue(null)
    video.currentTime = 12.34
    togglePlayerFullscreen(display, video)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.instances[0]).toBe(display)
    fullscreen.mockReturnValue(display)
    expect(hasPlayerFullscreen(video)).toBe(true)
    togglePlayerFullscreen(display, video)
    expect(exit).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
    expect(play).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(12.34)
  })

  it('supports Safari wrapper entry and WebKit document exit', () => {
    const display = document.createElement('div')
    const request = vi.fn()
    const exit = vi.fn()
    Object.defineProperty(display, 'requestFullscreen', { value: undefined })
    Object.defineProperty(display, 'webkitRequestFullscreen', { value: request })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: undefined })
    Object.defineProperty(document, 'webkitExitFullscreen', { configurable: true, value: exit })
    Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, value: null })
    togglePlayerFullscreen(display)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.instances[0]).toBe(display)
    Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, value: display })
    expect(hasPlayerFullscreen()).toBe(true)
    togglePlayerFullscreen(display)
    expect(exit).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
  })

  it('uses native Safari video only as a fallback and exits its fullscreen independently', () => {
    const display = document.createElement('div')
    const video = document.createElement('video')
    const enter = vi.fn()
    const exit = vi.fn()
    Object.defineProperty(display, 'requestFullscreen', { value: undefined })
    Object.defineProperty(video, 'webkitEnterFullscreen', { value: enter })
    Object.defineProperty(video, 'webkitExitFullscreen', { value: exit })
    Object.defineProperty(video, 'webkitDisplayingFullscreen', { configurable: true, value: false })
    togglePlayerFullscreen(display, video)
    expect(enter).toHaveBeenCalledOnce()
    Object.defineProperty(video, 'webkitDisplayingFullscreen', { value: true })
    expect(hasPlayerFullscreen(video)).toBe(true)
    togglePlayerFullscreen(display, video)
    expect(exit).toHaveBeenCalledOnce()
    expect(enter).toHaveBeenCalledOnce()
  })

  it('falls back after a denied wrapper request and safely ignores unavailable displays', async () => {
    const display = document.createElement('div')
    const video = document.createElement('video')
    const enter = vi.fn()
    Object.defineProperty(display, 'requestFullscreen', {
      value: vi.fn(() => Promise.reject(new Error('fullscreen denied'))),
    })
    Object.defineProperty(video, 'webkitEnterFullscreen', { value: enter })
    togglePlayerFullscreen(display, video)
    await Promise.resolve()
    expect(enter).toHaveBeenCalledOnce()
    expect(() => togglePlayerFullscreen(null, video)).not.toThrow()
    expect(enter).toHaveBeenCalledOnce()
  })
})
