import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  compareFileName,
  createComparisonRecorder,
  pickMimeType,
} from '../src/utils/compare'

const MP4 = 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'
const VP8 = 'video/webm;codecs=vp8,opus'
const VP9 = 'video/webm;codecs=vp9,opus'
const stream = {} as MediaStream

function installRecorder(
  supported: string[],
  rejected: string[] = [],
  actualMime = '',
  rejectDefault = false,
) {
  const attempts: Array<{ stream: MediaStream; options?: MediaRecorderOptions }> = []
  const isTypeSupported = vi.fn((mime: string) => supported.includes(mime))
  class FixtureRecorder {
    static isTypeSupported = isTypeSupported
    readonly mimeType: string

    constructor(input: MediaStream, options?: MediaRecorderOptions) {
      attempts.push({ stream: input, options })
      if ((options?.mimeType && rejected.includes(options.mimeType)) ||
        (!options && rejectDefault)) {
        throw new Error(options?.mimeType ?? 'browser default failed')
      }
      this.mimeType = actualMime || options?.mimeType || 'video/webm'
    }
  }
  vi.stubGlobal('MediaRecorder', FixtureRecorder)
  return { attempts, isTypeSupported }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('comparison recorder selection', () => {
  it('prefers supported H.264/AAC MP4 without changing other encoder options', () => {
    const fixture = installRecorder([VP9, VP8, MP4])
    expect(pickMimeType()).toBe(MP4)
    const recorder = createComparisonRecorder(stream)
    expect(recorder.mimeType).toBe(MP4)
    expect(fixture.attempts).toEqual([{ stream, options: { mimeType: MP4 } }])
  })

  it('preserves VP8 then VP9 fallback order when MP4 is unsupported', () => {
    const fixture = installRecorder([VP9, VP8])
    expect(pickMimeType()).toBe(VP8)
    expect(createComparisonRecorder(stream).mimeType).toBe(VP8)
    expect(fixture.attempts).toEqual([{ stream, options: { mimeType: VP8 } }])
    installRecorder([VP9])
    expect(pickMimeType()).toBe(VP9)
    expect(createComparisonRecorder(stream).mimeType).toBe(VP9)
  })

  it('falls back on synchronous H.264 constructor failure before recording starts', () => {
    const fixture = installRecorder([MP4, VP8, VP9], [MP4])
    expect(createComparisonRecorder(stream).mimeType).toBe(VP8)
    expect(fixture.attempts.map((attempt) => attempt.options?.mimeType)).toEqual([
      MP4, VP8,
    ])
  })

  it('uses browser default when no explicit candidate is supported', () => {
    const fixture = installRecorder([])
    expect(pickMimeType()).toBe('')
    expect(createComparisonRecorder(stream).mimeType).toBe('video/webm')
    expect(fixture.attempts).toEqual([{ stream, options: undefined }])
  })

  it('uses browser default after all supported candidate constructors fail', () => {
    const fixture = installRecorder([MP4, VP8], [MP4, VP8])
    expect(createComparisonRecorder(stream).mimeType).toBe('video/webm')
    expect(fixture.attempts.map((attempt) => attempt.options?.mimeType)).toEqual([
      MP4, VP8, undefined,
    ])
  })

  it('throws if candidates and browser default all fail', () => {
    const fixture = installRecorder([MP4, VP8], [MP4, VP8], '', true)
    expect(() => createComparisonRecorder(stream)).toThrow('browser default failed')
    expect(fixture.attempts).toHaveLength(3)
  })

  it('uses the browser default when the support-query API is absent', () => {
    const fixture = installRecorder([])
    Object.defineProperty(MediaRecorder, 'isTypeSupported', { value: undefined })
    expect(pickMimeType()).toBe('')
    expect(createComparisonRecorder(stream).mimeType).toBe('video/webm')
    expect(fixture.attempts).toEqual([{ stream, options: undefined }])
  })

  it('retains the actual browser-returned MIME type for honest extension selection', () => {
    installRecorder([MP4], [], 'video/x-matroska;codecs=avc1,opus')
    const recorder = createComparisonRecorder(stream)
    expect(recorder.mimeType).toBe('video/x-matroska;codecs=avc1,opus')
    expect(compareFileName('my lesson', 3, recorder.mimeType)).toBe('对比-小节3-my_lesson.mkv')
  })
})

describe('comparison download container extension', () => {
  it.each([
    [MP4, 'mp4'],
    [' VIDEO/MP4 ; codecs=avc1.42E01E', 'mp4'],
    [VP8, 'webm'],
    ['video/x-matroska', 'mkv'],
    ['video/matroska;codecs=avc1,opus', 'mkv'],
    ['', 'webm'],
    ['application/octet-stream', 'webm'],
  ])('maps %s to .%s without assuming the requested encoder', (mime, extension) => {
    expect(compareFileName('a/b:c*?', 1, mime)).toBe(`对比-小节1-a_b_c_.${extension}`)
  })

  it('retains the existing default WebM filename', () => {
    expect(compareFileName('my lesson', 3)).toBe('对比-小节3-my_lesson.webm')
  })
})
