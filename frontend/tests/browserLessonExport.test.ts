import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LessonExportRequest } from '../src/api/lessonExport'
import {
  canExportLessonInBrowser, exportLessonInBrowser, lessonExportBeats, lessonExportClicks,
} from '../src/export/browserLessonExport'

const config: LessonExportRequest = {
  beats: [], beatMirror: false, mirror: false, showCounts: false, playbackRate: 0.5,
  music: { source: 'none' },
}
const sameOriginVideo = '/api/v1/video/a-lesson'

describe('web MP4 cue timing', () => {
  it('keeps valid ordered beats, including the last identity at a duplicate timestamp', () => {
    expect(lessonExportBeats([
      { time: 2, count: 2 }, { time: 0, count: 7 }, { time: 1, count: 5 },
      { time: 1, count: 1 }, { time: 4, count: 4 }, { time: 3, count: 9 },
      { time: NaN, count: 2 }, { time: -2, count: 1 },
    ], 4)).toEqual([{ time: 0, count: 7 }, { time: 1, count: 1 }, { time: 2, count: 2 }])
  })

  it('uses declared media midpoints at double rate and silent cutoffs at half rate', () => {
    const beats = [{ time: 0, count: 8 }, { time: 0.9, count: 1 }, { time: 1.6, count: 2 }]
    expect(lessonExportClicks(beats, {
      sound: 'wood', volume: .8, rate: 'double', midpoints: [.2, 1.2, 2.2],
    }, 2)).toEqual([
      { time: 0, count: 8 }, { time: 0.2, count: 2 }, { time: 0.9, count: 1 },
      { time: 1.2, count: 2 }, { time: 1.6, count: 2 },
    ])
    expect(lessonExportClicks(beats, { sound: 'wood', volume: .8, rate: 'half' }, 2))
      .toEqual([{ time: 0, count: 0 }, { time: 0.9, count: 1 }, { time: 1.6, count: 0 }])
  })
})

describe('isolated browser lesson recording', () => {
  const stopTrack = vi.fn()
  const stopAudioTrack = vi.fn()
  const canvasTrack = { stop: stopTrack }
  const audioTrack = { stop: stopAudioTrack }
  let mixedTracks: Array<{ stop: typeof stopTrack }>
  const mediaStream = {
    getTracks: () => [canvasTrack, ...mixedTracks],
    getAudioTracks: () => mixedTracks,
    addTrack: vi.fn(track => mixedTracks.push(track)),
  }
  const painter = {
    canvas: { width: 320, height: 180 },
    fillRect: vi.fn(), save: vi.fn(), translate: vi.fn(), drawImage: vi.fn(), restore: vi.fn(),
  }
  let clone: HTMLVideoElement | undefined
  let capturedFrame: FrameRequestCallback | undefined
  let hidden = false
  let duration: number
  let mediaHeader: string
  const play = vi.fn(async function (this: HTMLMediaElement) {})
  const mime = vi.fn((type: string) => type.startsWith('video/mp4;codecs=avc1'))
  const destination = { stream: { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] } }
  const mixBus = {
    threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 },
    attack: { value: 0 }, release: { value: 0 }, connect: vi.fn(),
  }
  const connectOriginal = vi.fn()
  const closeAudio = vi.fn(async () => {})

  class FakeMediaRecorder {
    static isTypeSupported = mime
    static instances: FakeMediaRecorder[]
    mimeType: string
    state = 'inactive'
    ondataavailable: ((evt: { data: NodeBlob }) => void) | null = null
    onstop: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(_stream: unknown, options: MediaRecorderOptions) {
      this.mimeType = options.mimeType ?? ''
      FakeMediaRecorder.instances.push(this)
    }
    start = vi.fn(() => { this.state = 'recording' })
    stop = vi.fn(() => {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new NodeBlob([mediaHeader], { type: this.mimeType }) })
        this.onstop?.()
      })
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mime.mockImplementation(type => type.startsWith('video/mp4;codecs=avc1'))
    mixedTracks = []
    vi.stubGlobal('Blob', NodeBlob)
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('AudioContext', class {
      resume = async () => {}
      close = closeAudio
      createMediaStreamDestination = () => destination
      createDynamicsCompressor = () => mixBus
      createMediaElementSource = () => ({ connect: connectOriginal })
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { capturedFrame = cb; return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => { capturedFrame = undefined })
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true, value: vi.fn(() => mediaStream),
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(painter as unknown as CanvasRenderingContext2D)
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(320)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(180)
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockImplementation(() => duration)
    vi.spyOn(HTMLMediaElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLVideoElement) {
      clone = this
      // Resource selection can reset the current rate, as on some browsers.
      this.playbackRate = 1
      queueMicrotask(() => this.dispatchEvent(new Event('loadeddata')))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    FakeMediaRecorder.instances = []
    clone = undefined
    capturedFrame = undefined
    hidden = false
    duration = 2
    mediaHeader = 'xxxxftypisom'
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
    document.body.replaceChildren()
  })

  async function waitUntilRecording() {
    await vi.waitFor(() => expect(FakeMediaRecorder.instances[0]?.state).toBe('recording'))
    return FakeMediaRecorder.instances[0]
  }

  it('records only a dedicated clone at the requested rate and returns a real MP4 signature', async () => {
    const live = document.createElement('video')
    document.body.append(live)
    live.currentTime = 0.75
    live.playbackRate = 1.1
    const progress = vi.fn()
    const file = exportLessonInBrowser(sameOriginVideo, config, {
      signal: new AbortController().signal, onProgress: progress,
    })
    const rec = await waitUntilRecording()
    expect(clone).not.toEqual(live)
    expect(clone?.defaultPlaybackRate).toBe(.5)
    expect(clone?.playbackRate).toBe(.5)
    expect(rec.mimeType).toMatch(/^video\/mp4;codecs=avc1/)
    expect(play.mock.instances).toEqual([clone])
    clone!.currentTime = duration
    clone!.dispatchEvent(new Event('ended'))
    await expect(file).resolves.toMatchObject({ type: 'video/mp4', size: mediaHeader.length })
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(clone?.isConnected).toBe(false)
    expect(progress).toHaveBeenLastCalledWith(1)
    expect(live.currentTime).toBe(0.75)
    expect(live.playbackRate).toBe(1.1)
  })

  it('silently routes original audio to a dedicated mix and stops audio on successful export', async () => {
    const file = exportLessonInBrowser(sameOriginVideo, { ...config, music: { source: 'original' } }, {
      signal: new AbortController().signal,
    })
    const rec = await waitUntilRecording()
    expect(clone?.muted).toBe(false)
    expect(rec.mimeType).toMatch(/mp4a\.40\.2$/)
    expect(connectOriginal).toHaveBeenCalledWith(mixBus)
    expect(mixBus.connect).toHaveBeenCalledOnce()
    expect(mixBus.connect).toHaveBeenCalledWith(destination)
    clone!.currentTime = duration
    clone!.dispatchEvent(new Event('ended'))
    await expect(file).resolves.toMatchObject({ type: 'video/mp4' })
    expect(stopAudioTrack).toHaveBeenCalledOnce()
    expect(closeAudio).toHaveBeenCalledOnce()
  })

  it('does not expose partial output on cancel, backgrounding, or buffering', async () => {
    for (const cause of ['cancel', 'hide', 'buffer']) {
      FakeMediaRecorder.instances = []
      const controller = new AbortController()
      const file = exportLessonInBrowser(sameOriginVideo, config, { signal: controller.signal })
      const rejected = expect(file).rejects.toThrow(cause === 'cancel' ? 'stopped' : cause === 'hide' ? '后台' : '缓冲超时')
      const rec = await waitUntilRecording()
      if (cause === 'cancel') controller.abort(new DOMException('stopped', 'AbortError'))
      else if (cause === 'hide') {
        hidden = true
        document.dispatchEvent(new Event('visibilitychange'))
      } else {
        capturedFrame!(performance.now() + 2300)
      }
      await rejected
      expect(rec.stop).toHaveBeenCalledOnce()
      expect(clone?.isConnected).toBe(false)
      expect(capturedFrame).toBeUndefined()
      hidden = false
    }
    expect(stopTrack).toHaveBeenCalledTimes(3)
  })

  it('does not return output for invalid file container, excessive duration, or off-site media', async () => {
    const options = { signal: new AbortController().signal }
    await expect(exportLessonInBrowser('https://example.com/teacher.mp4', config, options)).rejects.toThrow('本站')
    expect(clone).toBeUndefined()
    duration = 301
    await expect(exportLessonInBrowser(sameOriginVideo, config, options)).rejects.toThrow('最长 10 分钟')
    expect(FakeMediaRecorder.instances).toHaveLength(0)
    expect(clone?.isConnected).toBe(false)
    duration = 2
    mediaHeader = 'xxxxwebm'
    const bad = exportLessonInBrowser(sameOriginVideo, config, options)
    const badResult = expect(bad).rejects.toThrow('有效的 MP4')
    await waitUntilRecording()
    clone!.currentTime = duration
    clone!.dispatchEvent(new Event('ended'))
    await badResult
  })

  it('does not report success when a video ends before the full lesson duration', async () => {
    const file = exportLessonInBrowser(sameOriginVideo, config, { signal: new AbortController().signal })
    const rejected = expect(file).rejects.toThrow('提前结束')
    const rec = await waitUntilRecording()
    clone!.currentTime = 1
    clone!.dispatchEvent(new Event('ended'))
    await rejected
    expect(rec.stop).toHaveBeenCalledOnce()
    expect(clone?.isConnected).toBe(false)
  })

  it('requires a browser with explicit H.264 / AAC MP4 support, not WebM', () => {
    expect(canExportLessonInBrowser()).toBe(true)
    mime.mockImplementation(type => type.includes('webm'))
    expect(canExportLessonInBrowser()).toBe(false)
  })
})
