import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { createElement, createRef } from 'react'
import CompareMode, { CAMERA_MIRROR_STORAGE_KEY } from '../src/components/CompareMode'
import { useLessonStore } from '../src/store/lessonStore'
import {
  resolveCompareSegment,
  compareFileName,
  pickMimeType,
} from '../src/utils/compare'
import {
  BoundedTeacherFrameHistory,
  readRecordingDelay,
  RECORDING_SYNC_STORAGE_KEY,
  writeRecordingDelay,
} from '../src/utils/recordingSync'
import type { Segment } from '../src/types/api'

const comparisonAudioMock = vi.hoisted(() => ({
  track: { kind: 'audio', id: 'mixed-count-track' } as MediaStreamTrack,
  cleanup: vi.fn(),
  prepare: vi.fn(),
  play: vi.fn(),
}))

vi.mock('../src/audio/countVoiceAudio', () => ({
  prepareComparisonAudio: comparisonAudioMock.prepare,
  playCountVoice: comparisonAudioMock.play,
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const seg = (i: number, start: number, end: number): Segment => ({
  index: i,
  startTime: start,
  endTime: end,
  type: 'dance',
  beats: [],
})

// ---- media mocks ----------------------------------------------------------
let deferRecorderStop = false
let pendingRecorderStops: Array<() => void> = []
const mediaRecorderInstances: MockMediaRecorder[] = []
const recorderEvents: string[] = []

class MockMediaRecorder {
  state: 'inactive' | 'recording' = 'inactive'
  mimeType: string
  stream: MediaStream
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  constructor(stream: MediaStream, opts?: { mimeType?: string }) {
    this.stream = stream
    this.mimeType = opts?.mimeType ?? 'video/webm'
    mediaRecorderInstances.push(this)
  }
  start() {
    recorderEvents.push('recorder:start')
    this.state = 'recording'
  }
  stop() {
    if (this.state === 'inactive') return
    recorderEvents.push('recorder:stop')
    this.state = 'inactive'
    if (deferRecorderStop) pendingRecorderStops.push(() => this.onstop?.())
    else this.onstop?.()
  }
  // Preserve the legacy WebM environment in lifecycle tests; MP4 support and
  // the actual returned MIME are exercised explicitly in their own test.
  static isTypeSupported = (type: string) => type.startsWith('video/webm')
}

let realRaf: typeof requestAnimationFrame
let realCaf: typeof cancelAnimationFrame
let realMediaRecorder: unknown
let realCreateObjectURL: typeof URL.createObjectURL
let realRevokeObjectURL: typeof URL.revokeObjectURL
let createObjectURLSpy: ReturnType<typeof vi.fn>
let canvasAddTrackSpy: ReturnType<typeof vi.fn>
let canvasVideoTrackStopSpy: ReturnType<typeof vi.fn>
let capturedCanvases: HTMLCanvasElement[] = []
const CAMERA_STORAGE_KEY = 'dance-teacher:camera-device:v1'
type CanvasContextStub = {
  fillStyle: string
  font: string
  clearRect: ReturnType<typeof vi.fn>
  fillRect: ReturnType<typeof vi.fn>
  fillText: ReturnType<typeof vi.fn>
  drawImage: ReturnType<typeof vi.fn>
  save: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  beginPath: ReturnType<typeof vi.fn>
  rect: ReturnType<typeof vi.fn>
  clip: ReturnType<typeof vi.fn>
  translate: ReturnType<typeof vi.fn>
  scale: ReturnType<typeof vi.fn>
}
let ctxStub: CanvasContextStub
let canvasContexts = new WeakMap<HTMLCanvasElement, CanvasContextStub>()
let canvasSnapshotTimes = new WeakMap<HTMLCanvasElement, number>()
let canvasDraws: Array<{
  target: HTMLCanvasElement
  source: CanvasImageSource
  sourceSnapshotTime: number | null
  sourceMediaTime: number | null
}> = []

function makeCanvasContext(target?: HTMLCanvasElement): CanvasContextStub {
  return {
    fillStyle: '',
    font: '',
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn((source: CanvasImageSource) => {
      if (!target) return
      if (
        source instanceof HTMLCanvasElement &&
        source.dataset.testid === 'compare-canvas'
      ) {
        canvasSnapshotTimes.set(target, performance.now())
      }
      canvasDraws.push({
        target,
        source,
        sourceSnapshotTime:
          source instanceof HTMLCanvasElement
            ? (canvasSnapshotTimes.get(source) ?? null)
            : null,
        sourceMediaTime:
          source instanceof HTMLVideoElement ? source.currentTime : null,
      })
    }),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
  }
}

beforeAll(() => {
  // rAF no-op so the draw loop body never runs (it only paints the canvas).
  realRaf = globalThis.requestAnimationFrame
  realCaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as unknown as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

  realMediaRecorder = (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder
  ;(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = MockMediaRecorder

  ctxStub = makeCanvasContext()
  ;(
    HTMLCanvasElement.prototype as unknown as {
      getContext: (this: HTMLCanvasElement) => unknown
    }
  ).getContext = function (this: HTMLCanvasElement) {
    const existing = canvasContexts.get(this)
    if (existing) return existing
    const context = makeCanvasContext(this)
    if (this.dataset.testid === 'compare-canvas') ctxStub = context
    canvasContexts.set(this, context)
    return context
  }
  ;(
    HTMLCanvasElement.prototype as unknown as {
      captureStream: (this: HTMLCanvasElement) => unknown
    }
  ).captureStream = function (this: HTMLCanvasElement) {
    capturedCanvases.push(this)
    canvasAddTrackSpy = vi.fn()
    canvasVideoTrackStopSpy = vi.fn()
    return ({
      addTrack: canvasAddTrackSpy,
      getAudioTracks: () => [],
      getVideoTracks: () => [{ stop: canvasVideoTrackStopSpy }],
    }) as unknown as MediaStream
  }

  ;(window.HTMLMediaElement.prototype as unknown as { play: () => Promise<void> }).play =
    () => Promise.resolve()
  ;(window.HTMLMediaElement.prototype as unknown as { pause: () => void }).pause = () => {}
  ;(window.HTMLMediaElement.prototype as unknown as { load: () => void }).load = () => {}

  realCreateObjectURL = URL.createObjectURL
  realRevokeObjectURL = URL.revokeObjectURL
  createObjectURLSpy = vi.fn(() => 'blob:mock')
  URL.createObjectURL = createObjectURLSpy as typeof URL.createObjectURL
  URL.revokeObjectURL = () => {}

  if (!window.matchMedia) {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  }
})

beforeEach(() => {
  useLessonStore.getState().reset()
  deferRecorderStop = false
  pendingRecorderStops = []
  mediaRecorderInstances.length = 0
  recorderEvents.length = 0
  capturedCanvases = []
  canvasContexts = new WeakMap<HTMLCanvasElement, CanvasContextStub>()
  canvasSnapshotTimes = new WeakMap<HTMLCanvasElement, number>()
  canvasDraws = []
  createObjectURLSpy.mockClear()
  localStorage.removeItem(CAMERA_STORAGE_KEY)
  localStorage.removeItem(CAMERA_MIRROR_STORAGE_KEY)
  localStorage.removeItem(RECORDING_SYNC_STORAGE_KEY)
  comparisonAudioMock.cleanup.mockClear()
  comparisonAudioMock.play.mockReset()
  comparisonAudioMock.play.mockResolvedValue(undefined)
  comparisonAudioMock.prepare.mockReset()
  comparisonAudioMock.prepare.mockResolvedValue({
    track: comparisonAudioMock.track,
    cleanup: comparisonAudioMock.cleanup,
  })
  ctxStub.fillText.mockClear()
  ctxStub.scale.mockClear()
})

afterAll(() => {
  globalThis.requestAnimationFrame = realRaf
  globalThis.cancelAnimationFrame = realCaf
  ;(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = realMediaRecorder
  URL.createObjectURL = realCreateObjectURL
  URL.revokeObjectURL = realRevokeObjectURL
})

/** Returns the (stable) fake camera track so tests can assert it gets stopped. */
function mockCamera(resolved: boolean) {
  const track = { stop: vi.fn() }
  const fakeStream = {
    getTracks: () => [track],
    getAudioTracks: () => [],
  }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: resolved
        ? vi.fn().mockResolvedValue(fakeStream)
        : vi.fn().mockRejectedValue(
            Object.assign(new Error('denied'), { name: 'NotAllowedError' }),
          ),
    },
  })
  return track
}

function mockCameraRig() {
  type FakeDevice = {
    deviceId: string
    groupId: string
    kind: MediaDeviceKind
    label: string
    toJSON: () => object
  }
  type FakeTrack = {
    stop: ReturnType<typeof vi.fn>
    getSettings: () => MediaTrackSettings
  }
  type FakeStream = MediaStream & { fakeTrack: FakeTrack; fakeDeviceId: string }

  let devices: FakeDevice[] = [
    {
      deviceId: 'mac-camera',
      groupId: 'mac',
      kind: 'videoinput',
      label: 'FaceTime HD Camera',
      toJSON: () => ({}),
    },
    {
      deviceId: 'iphone-camera',
      groupId: 'iphone',
      kind: 'videoinput',
      label: 'Qiyue 的 iPhone 摄像头',
      toJSON: () => ({}),
    },
    {
      deviceId: 'microphone',
      groupId: 'audio',
      kind: 'audioinput',
      label: 'MacBook Microphone',
      toJSON: () => ({}),
    },
  ]
  const streams: FakeStream[] = []
  const listeners = new Set<EventListener>()
  const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
    const video = constraints.video as MediaTrackConstraints
    const exact = (video.deviceId as ConstrainDOMStringParameters | undefined)?.exact
    const requestedId =
      typeof exact === 'string'
        ? exact
        : devices.find((device) => device.kind === 'videoinput')?.deviceId
    const match = devices.find(
      (device) => device.kind === 'videoinput' && device.deviceId === requestedId,
    )
    if (!match) {
      throw Object.assign(new Error('camera not found'), { name: 'NotFoundError' })
    }
    const fakeTrack: FakeTrack = {
      stop: vi.fn(),
      getSettings: () => ({ deviceId: match.deviceId }),
    }
    const stream = {
      fakeTrack,
      fakeDeviceId: match.deviceId,
      getTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
      getAudioTracks: () => [],
    } as unknown as FakeStream
    streams.push(stream)
    return stream
  })
  const enumerateDevices = vi.fn(async () => devices as MediaDeviceInfo[])

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === 'devicechange') listeners.add(listener)
      },
      removeEventListener: (type: string, listener: EventListener) => {
        if (type === 'devicechange') listeners.delete(listener)
      },
    },
  })

  return {
    getUserMedia,
    enumerateDevices,
    streams,
    setDevices(next: FakeDevice[]) {
      devices = next
    },
    dispatchDeviceChange() {
      listeners.forEach((listener) => listener(new Event('devicechange')))
    },
  }
}

// ---- render helpers -------------------------------------------------------
/**
 * `CompareMode` no longer owns a teacher <video>: it reuses the page-level
 * element (the same one the control bar drives). The harness therefore renders
 * that element itself and hands the ref down, mirroring `LessonPage`.
 */
function mount(ui: Parameters<typeof createElement>[1]) {
  let currentUi = ui
  const container = document.createElement('div')
  document.body.appendChild(container)
  const teacherVideoRef = createRef<HTMLVideoElement>()
  const root = createRoot(container)
  const Harness = () =>
    createElement(
      'div',
      null,
      createElement('video', {
        ref: teacherVideoRef,
        'data-testid': 'teacher-video',
        src: '/video/abc',
      }),
      createElement(CompareMode, {
        ...(currentUi as Record<string, unknown>),
        teacherVideoRef,
      }),
    )
  act(() => {
    root.render(createElement(Harness))
  })
  return {
    root,
    container,
    teacherVideoRef,
    rerender: (next: Parameters<typeof createElement>[1]) => act(() => {
      currentUi = next
      root.render(createElement(Harness))
    }),
    unmount: () => act(() => root.unmount()),
  }
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

function installControlledAnimationFrame() {
  const previousRaf = globalThis.requestAnimationFrame
  const previousCaf = globalThis.cancelAnimationFrame
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextId++
    pending.set(id, callback)
    return id
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = ((id: number) => {
    pending.delete(id)
  }) as typeof cancelAnimationFrame

  return {
    pendingCount: () => pending.size,
    frame: async (timestamp: number) => {
      const first = pending.entries().next().value as
        | [number, FrameRequestCallback]
        | undefined
      expect(first, `expected a queued animation frame at ${timestamp}ms`).toBeTruthy()
      pending.delete(first![0])
      await act(async () => {
        first![1](timestamp)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
    restore: () => {
      globalThis.requestAnimationFrame = previousRaf
      globalThis.cancelAnimationFrame = previousCaf
    },
  }
}

function recordingDelayInput(container: ParentNode): HTMLInputElement {
  const input = container.querySelector(
    'input[aria-label="录制同步延迟（毫秒）"]',
  ) as HTMLInputElement | null
  expect(input).not.toBeNull()
  return input!
}

async function changeNumberInput(input: HTMLInputElement, value: number) {
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set
    setValue?.call(input, String(value))
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/**
 * Find a button by exact label. `scope` defaults to the whole document for the
 * older tests; pass the mount's own `container` when asserting the ABSENCE of a
 * button, since previous tests in this file leave their DOM mounted.
 */
function findButton(text: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  ) as HTMLButtonElement | undefined
}

function deferredEnumeration() {
  let resolve!: (devices: MediaDeviceInfo[]) => void
  let reject!: (error: Error) => void
  const promise = new Promise<MediaDeviceInfo[]>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function cameraOptions(container: ParentNode): string[] {
  const select = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement | null
  expect(select).not.toBeNull()
  return Array.from(select!.options).map((option) => option.textContent ?? '')
}

// ---- pure helpers ---------------------------------------------------------
describe('compare utils', () => {
  it('resolveCompareSegment picks the current segment', () => {
    const segs = [seg(1, 0, 4), seg(2, 4, 8), seg(3, 8, 12)]
    expect(resolveCompareSegment(segs, 2)?.index).toBe(2)
    expect(resolveCompareSegment(segs, 99)?.index).toBe(1)
    expect(resolveCompareSegment([], 1)).toBeNull()
  })

  it('compareFileName is filesystem-safe', () => {
    expect(compareFileName('my lesson', 3)).toBe('对比-小节3-my_lesson.webm')
    expect(compareFileName('a/b:c*?', 1)).toBe('对比-小节1-a_b_c_.webm')
  })

  it('pickMimeType retains VP8 over VP9 when MP4 is unavailable', () => {
    expect(pickMimeType()).toBe('video/webm;codecs=vp8,opus')
  })

  it('uses the recorder actual MP4 MIME for the reviewed blob and download filename', async () => {
    const support = vi.spyOn(MockMediaRecorder, 'isTypeSupported').mockReturnValue(true)
    mockCamera(true)
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'my lesson',
    })
    try {
      await flush()
      await act(async () => findButton('开始录制', container)!.click())
      await flush()
      const recorder = mediaRecorderInstances[0]
      expect(recorder.mimeType).toContain('video/mp4')
      // Browsers can normalize the codec string after choosing a MIME.
      recorder.mimeType = 'video/mp4;codecs=avc1.420020,mp4a.40.2'
      recorder.ondataavailable?.({ data: new Blob(['recorded'], { type: recorder.mimeType }) })
      await act(async () => findButton('停止录制', container)!.click())
      await flush()
      expect(container.querySelector('a[download="对比-小节3-my_lesson.mp4"]')).not.toBeNull()
      expect(createObjectURLSpy.mock.calls.at(-1)?.[0].type).toBe(recorder.mimeType)
      expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
      expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
    } finally {
      unmount()
      support.mockRestore()
    }
  })
})

describe('CompareMode — Stem work protection', () => {
  const props = {
    open: true, onClose: () => {}, src: '/video/abc',
    segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
  }
  const acknowledgement = (recording = false) => ({
    ok: true,
    json: async () => ({ ok: true, pauseRequested: true, pauseAcknowledged: true,
      recordingProtectionActive: recording }),
  }) as Response

  it('keeps the disabled backend path network-free and reports recording ownership', async () => {
    mockCamera(true)
    const fetcher = vi.spyOn(globalThis, 'fetch')
    const busy = vi.fn()
    const view = mount({ ...props, onRecordingStateChange: busy })
    try {
      await flush()
      await act(async () => findButton('开始录制', view.container)!.click())
      expect(busy.mock.calls.map(([value]) => value)).toEqual([true])
      await act(async () => findButton('停止录制', view.container)!.click())
      expect(busy.mock.calls.map(([value]) => value)).toEqual([true, false])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      fetcher.mockRestore()
    }
  })

  it('does not create recording resources, seek or play before sticky pause ACK', async () => {
    mockCamera(true)
    let confirm!: (response: Response) => void
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      if (body.busy && body.recording) return new Promise<Response>((resolve) => { confirm = resolve })
      return acknowledgement()
    })
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: true, onRecordingStateChange: busy })
    try {
      await flush()
      const play = vi.spyOn(view.teacherVideoRef.current!, 'play')
      view.teacherVideoRef.current!.currentTime = 9.25
      await act(async () => findButton('开始录制', view.container)!.click())
      expect(busy).toHaveBeenLastCalledWith(true)
      expect(mediaRecorderInstances).toHaveLength(0)
      expect(capturedCanvases).toHaveLength(0)
      expect(comparisonAudioMock.prepare).not.toHaveBeenCalled()
      expect(view.teacherVideoRef.current!.currentTime).toBe(9.25)
      expect(play).not.toHaveBeenCalled()
      await act(async () => confirm(acknowledgement(true)))
      await flush()
      expect(mediaRecorderInstances).toHaveLength(1)
      expect(mediaRecorderInstances[0].state).toBe('recording')
      expect(play).toHaveBeenCalled()
      await act(async () => findButton('停止录制', view.container)!.click())
      await flush()
      expect(busy).toHaveBeenLastCalledWith(false)
    } finally {
      view.unmount()
      await flush()
      fetcher.mockRestore()
    }
  })

  it('cancels a pending protected start without a late ghost recording', async () => {
    mockCamera(true)
    let confirm!: (response: Response) => void
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      if (body.busy && body.recording) return new Promise<Response>((resolve) => { confirm = resolve })
      return acknowledgement()
    })
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: true, onRecordingStateChange: busy })
    try {
      await flush()
      await act(async () => findButton('开始录制', view.container)!.click())
      await act(async () => findButton('取消录制', view.container)!.click())
      expect(busy.mock.calls.map(([value]) => value)).toEqual([true, false])
      await act(async () => confirm(acknowledgement(true)))
      await flush()
      expect(mediaRecorderInstances).toHaveLength(0)
      expect(comparisonAudioMock.prepare).not.toHaveBeenCalled()
      expect(findButton('开始录制', view.container)?.disabled).toBe(false)
      expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1]!.body as string))
        .toMatchObject({ busy: true, recording: false })
    } finally {
      view.unmount()
      await flush()
      fetcher.mockRestore()
    }
  })

  it('unmounts a waiting recording safely and releases its own lease', async () => {
    mockCamera(true)
    let confirm!: (response: Response) => void
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      if (body.busy && body.recording) return new Promise<Response>((resolve) => { confirm = resolve })
      return acknowledgement()
    })
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: true, onRecordingStateChange: busy })
    await flush()
    await act(async () => findButton('开始录制', view.container)!.click())
    view.unmount()
    await act(async () => confirm(acknowledgement(true)))
    await flush()
    expect(mediaRecorderInstances).toHaveLength(0)
    expect(comparisonAudioMock.prepare).not.toHaveBeenCalled()
    expect(busy).toHaveBeenLastCalledWith(false)
    expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1]!.body as string))
      .toMatchObject({ busy: false, recording: false })
    fetcher.mockRestore()
  })

  it('leaves the lesson usable but refuses recording if protection cannot be acknowledged', async () => {
    mockCamera(true)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      if (body.busy && body.recording) return { ok: false, status: 503 } as Response
      return acknowledgement()
    })
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: true, onRecordingStateChange: busy })
    try {
      await flush()
      await act(async () => findButton('开始录制', view.container)!.click())
      await flush()
      expect(mediaRecorderInstances).toHaveLength(0)
      expect(view.container.textContent).toContain('本次未开始录制')
      expect(view.container.textContent).toContain('503')
      expect(findButton('开始录制', view.container)?.disabled).toBe(false)
      expect(busy.mock.calls.map(([value]) => value)).toEqual([true, false])
    } finally {
      view.unmount()
      await flush()
      fetcher.mockRestore()
    }
  })

  it('stops on active practice-audio failure and refuses a retry until Original clears the error', async () => {
    mockCamera(true)
    const busy = vi.fn()
    const view = mount({ ...props, onRecordingStateChange: busy })
    try {
      await flush()
      await act(async () => findButton('开始录制', view.container)!.click())
      const recorder = mediaRecorderInstances[0]
      expect(recorder.state).toBe('recording')
      view.rerender({ ...props, onRecordingStateChange: busy, practiceAudioError: '鼓点音轨中断' })
      await flush()
      expect(recorder.state).toBe('inactive')
      expect(createObjectURLSpy).toHaveBeenCalled()
      expect(busy).toHaveBeenLastCalledWith(false)
      await act(async () => findButton('重新录制', view.container)!.click())
      expect(findButton('开始录制', view.container)?.disabled).toBe(true)
      view.rerender({ ...props, onRecordingStateChange: busy, practiceAudioError: null })
      expect(findButton('开始录制', view.container)?.disabled).toBe(false)
    } finally { view.unmount() }
  })

  it('cancels zero-delay cached-Stem audio preparation on a practice-audio failure', async () => {
    mockCamera(true)
    let finishAudio!: (mix: { track: MediaStreamTrack; cleanup: () => void }) => void
    comparisonAudioMock.prepare.mockImplementationOnce(() => new Promise((resolve) => { finishAudio = resolve }))
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: false, onRecordingStateChange: busy })
    const lateCleanup = vi.fn()
    try {
      await flush()
      const play = vi.spyOn(view.teacherVideoRef.current!, 'play')
      await act(async () => findButton('开始录制', view.container)!.click())
      expect(busy).toHaveBeenLastCalledWith(true)
      expect(mediaRecorderInstances).toHaveLength(0)
      expect(comparisonAudioMock.prepare).toHaveBeenCalled()
      view.rerender({ ...props, protectStemJobs: false, onRecordingStateChange: busy,
        practiceAudioError: '缓存鼓点音轨中断' })
      expect(busy).toHaveBeenLastCalledWith(false)
      await act(async () => finishAudio({ track: comparisonAudioMock.track, cleanup: lateCleanup }))
      await flush()
      expect(mediaRecorderInstances).toHaveLength(0)
      expect(play).not.toHaveBeenCalled()
      expect(lateCleanup).toHaveBeenCalledOnce()
      expect(findButton('开始录制', view.container)?.disabled).toBe(true)
      expect(view.container.textContent).toContain('缓存鼓点音轨中断')
    } finally { view.unmount() }
  })

  it('stops a recording on renewal failure instead of silently losing work protection', async () => {
    mockCamera(true)
    vi.useFakeTimers()
    let recordingRequests = 0
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string)
      if (body.busy && body.recording && ++recordingRequests > 1) throw new Error('connection lost')
      return acknowledgement(body.recording)
    })
    const busy = vi.fn()
    const view = mount({ ...props, protectStemJobs: true, onRecordingStateChange: busy })
    try {
      await act(async () => vi.advanceTimersByTimeAsync(0))
      await act(async () => findButton('开始录制', view.container)!.click())
      await act(async () => vi.advanceTimersByTimeAsync(0))
      const recorder = mediaRecorderInstances[0]
      expect(recorder.state).toBe('recording')
      await act(async () => vi.advanceTimersByTimeAsync(8000))
      expect(recorder.state).toBe('inactive')
      expect(createObjectURLSpy).toHaveBeenCalled()
      expect(busy).toHaveBeenLastCalledWith(false)
    } finally {
      view.unmount()
      await vi.runOnlyPendingTimersAsync()
      fetcher.mockRestore()
      vi.useRealTimers()
    }
  })
})

// ---- component ------------------------------------------------------------
describe('CompareMode', () => {
  it('lists every available video camera after permission is granted', async () => {
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    expect(cameraSelect).not.toBeNull()
    expect(Array.from(cameraSelect.options).map((option) => option.textContent)).toEqual([
      '系统默认摄像头',
      'FaceTime HD Camera',
      'Qiyue 的 iPhone 摄像头',
    ])
    expect(rig.enumerateDevices).toHaveBeenCalled()
    expect(cameraSelect.value).toBe('mac-camera')
    expect(localStorage.getItem(CAMERA_STORAGE_KEY)).toBeNull()
    unmount()
  })

  it('releases the previous capture before asking macOS for the next camera', async () => {
    const rig = mockCameraRig()
    const openCamera = rig.getUserMedia.getMockImplementation()!
    rig.getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
      if (rig.streams.length > 0) {
        expect(rig.streams[0].fakeTrack.stop).toHaveBeenCalled()
      }
      return openCamera(constraints)
    })
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    await flush()
    const cameraSelect = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement
    await act(async () => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(cameraSelect.value).toBe('iphone-camera')
    expect(rig.streams).toHaveLength(2)
    unmount()
  })

  it('restores the actual previous camera when switching fails', async () => {
    const rig = mockCameraRig()
    const openCamera = rig.getUserMedia.getMockImplementation()!
    rig.getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
      const exact = ((constraints.video as MediaTrackConstraints).deviceId as ConstrainDOMStringParameters | undefined)?.exact
      if (exact === 'iphone-camera') {
        throw Object.assign(new Error('iPhone unavailable'), { name: 'NotReadableError' })
      }
      return openCamera(constraints)
    })
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    await flush()
    const cameraSelect = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement
    await act(async () => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(rig.getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({
      video: expect.objectContaining({ deviceId: { exact: 'mac-camera' } }),
    }))
    expect(cameraSelect.value).toBe('mac-camera')
    expect(container.textContent).toContain('已恢复原摄像头')
    expect(rig.streams[0].fakeTrack.stop).toHaveBeenCalled()
    expect(rig.streams[1].fakeTrack.stop).not.toHaveBeenCalled()
    unmount()
  })

  it('retries an incompatible capture format without dropping the requested iPhone id', async () => {
    localStorage.setItem(CAMERA_STORAGE_KEY, 'iphone-camera')
    const rig = mockCameraRig()
    const openCamera = rig.getUserMedia.getMockImplementation()!
    rig.getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
      const video = constraints.video as MediaTrackConstraints
      if (video.width) {
        throw Object.assign(new Error('format unavailable'), { name: 'OverconstrainedError' })
      }
      return openCamera(constraints)
    })
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    await flush()
    expect(rig.getUserMedia).toHaveBeenLastCalledWith({
      video: { deviceId: { exact: 'iphone-camera' } }, audio: false,
    })
    expect((container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement).value).toBe('iphone-camera')
    unmount()
  })

  it('retains the preferred iPhone when it is temporarily absent', async () => {
    localStorage.setItem(CAMERA_STORAGE_KEY, 'missing-iphone')
    writeRecordingDelay('missing-iphone', 400)
    writeRecordingDelay('mac-camera', 66)
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    await flush()
    expect((container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement).value).toBe('mac-camera')
    expect(localStorage.getItem(CAMERA_STORAGE_KEY)).toBe('missing-iphone')
    expect(container.textContent).toContain('已改用系统默认摄像头')
    expect(rig.streams).toHaveLength(1)
    expect(recordingDelayInput(container).value).toBe('66')
    unmount()
  })

  it('does not overwrite teacher playback or loop while a camera request is pending', async () => {
    const rig = mockCameraRig()
    const openCamera = rig.getUserMedia.getMockImplementation()!
    let releaseCamera!: () => void
    rig.getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
      await new Promise<void>((resolve) => { releaseCamera = resolve })
      return openCamera(constraints)
    })
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const { teacherVideoRef, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    const teacher = teacherVideoRef.current!
    teacher.currentTime = 9.5
    teacher.loop = true
    Object.defineProperty(teacher, 'readyState', { configurable: true, value: 1 })
    await act(async () => releaseCamera())
    await flush()
    expect(teacher.currentTime).toBe(9.5)
    expect(teacher.loop).toBe(true)
    expect(pauseSpy).not.toHaveBeenCalled()
    unmount()
    pauseSpy.mockRestore()
  })

  it('still lets the learner choose an iPhone when the default camera is busy', async () => {
    const rig = mockCameraRig()
    const openCamera = rig.getUserMedia.getMockImplementation()!
    rig.getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
      const video = constraints.video as MediaTrackConstraints
      const exact = (video.deviceId as ConstrainDOMStringParameters | undefined)?.exact
      if (!exact) {
        throw Object.assign(new Error('Could not start video source'), {
          name: 'NotReadableError',
        })
      }
      return openCamera(constraints)
    })

    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    expect(container.textContent).toContain('Could not start video source')
    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    expect(Array.from(cameraSelect.options).map((option) => option.textContent)).toContain(
      'Qiyue 的 iPhone 摄像头',
    )
    act(() => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => findButton('重试此摄像头', container)!.click())
    await flush()

    expect(rig.getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ deviceId: { exact: 'iphone-camera' } }),
      }),
    )
    expect(findButton('开始录制', container)).toBeTruthy()
    unmount()
  })

  it('switches to an iPhone by exact device id and remembers the choice', async () => {
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    await act(async () => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()

    expect(rig.getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({
          deviceId: { exact: 'iphone-camera' },
          width: { ideal: 960 },
          height: { ideal: 540 },
          frameRate: { ideal: 30 },
        }),
      }),
    )
    expect(rig.streams[0].fakeTrack.stop).toHaveBeenCalled()
    expect(localStorage.getItem(CAMERA_STORAGE_KEY)).toBe('iphone-camera')
    expect(cameraSelect.value).toBe('iphone-camera')
    unmount()
  })

  it('restores the saved camera the next time compare mode opens', async () => {
    localStorage.setItem(CAMERA_STORAGE_KEY, 'iphone-camera')
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    expect(rig.getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ deviceId: { exact: 'iphone-camera' } }),
      }),
    )
    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    expect(cameraSelect.value).toBe('iphone-camera')
    unmount()
  })

  it('falls back to the default camera when the selected iPhone disconnects', async () => {
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    await act(async () => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()

    rig.setDevices([
      {
        deviceId: 'mac-camera',
        groupId: 'mac',
        kind: 'videoinput',
        label: 'FaceTime HD Camera',
        toJSON: () => ({}),
      },
    ])
    await act(async () => rig.dispatchDeviceChange())
    await flush()

    expect(rig.getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        video: expect.not.objectContaining({ deviceId: expect.anything() }),
      }),
    )
    expect(cameraSelect.value).toBe('mac-camera')
    expect(localStorage.getItem(CAMERA_STORAGE_KEY)).toBe('iphone-camera')
    unmount()
  })

  it('ignores an older missing-iPhone enumeration after a newer refresh without switching cameras', async () => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      const select = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement
      await act(async () => {
        select.value = 'iphone-camera'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flush()
      const activeTrack = rig.streams.at(-1)!.fakeTrack
      const acquisitions = rig.getUserMedia.mock.calls.length
      const older = deferredEnumeration()
      const newer = deferredEnumeration()
      rig.enumerateDevices.mockImplementationOnce(() => older.promise)
      rig.enumerateDevices.mockImplementationOnce(() => newer.promise)
      await act(async () => rig.dispatchDeviceChange())
      await act(async () => findButton('刷新摄像头', container)!.click())
      await act(async () => newer.resolve(available))
      await flush()
      await act(async () => older.resolve(available.filter((device) => device.deviceId !== 'iphone-camera')))
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(select.value).toBe('iphone-camera')
      expect(rig.getUserMedia).toHaveBeenCalledTimes(acquisitions)
      expect(activeTrack.stop).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it('ignores an older enumeration rejection after a newer successful refresh', async () => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      const older = deferredEnumeration()
      const newer = deferredEnumeration()
      rig.enumerateDevices.mockImplementationOnce(() => older.promise)
      rig.enumerateDevices.mockImplementationOnce(() => newer.promise)
      await act(async () => rig.dispatchDeviceChange())
      await act(async () => findButton('刷新摄像头', container)!.click())
      await act(async () => newer.resolve(available))
      await act(async () => older.reject(Object.assign(new Error('obsolete enumeration denied'), { name: 'NotAllowedError' })))
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).not.toContain('obsolete enumeration denied')
      expect(container.textContent).not.toContain('摄像头列表刷新失败')
    } finally {
      unmount()
    }
  })

  it('does not switch cameras when a newer refresh starts before an accepted devicechange result is consumed', async () => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    const newer = deferredEnumeration()
    try {
      await flush()
      const select = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement
      await act(async () => {
        select.value = 'iphone-camera'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flush()
      const acquisitions = rig.getUserMedia.mock.calls.length
      const activeTrack = rig.streams.at(-1)!.fakeTrack
      const older = deferredEnumeration()
      rig.enumerateDevices.mockImplementationOnce(() => older.promise)
      rig.enumerateDevices.mockImplementationOnce(() => newer.promise)
      await act(async () => rig.dispatchDeviceChange())
      await act(async () => {
        older.resolve(available.filter((device) => device.deviceId !== 'iphone-camera'))
        // The refresh continuation accepts this list first; the devicechange
        // consumer remains queued behind this continuation's manual refresh.
        await Promise.resolve()
        findButton('刷新摄像头', container)!.click()
      })
      await flush()
      expect(rig.getUserMedia).toHaveBeenCalledTimes(acquisitions)
      expect(activeTrack.stop).not.toHaveBeenCalled()
      await act(async () => newer.resolve(available))
      await flush()
      expect(select.value).toBe('iphone-camera')
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
    } finally {
      newer.resolve(available)
      unmount()
    }
  })

  it('keeps the last known cameras on a fresh enumeration failure and clears the notice on retry', async () => {
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      const acquisitions = rig.getUserMedia.mock.calls.length
      rig.enumerateDevices.mockRejectedValueOnce(Object.assign(new Error('temporary device service failure'), { name: 'NotReadableError' }))
      await act(async () => findButton('刷新摄像头', container)!.click())
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).toContain('摄像头列表刷新失败')
      expect(container.textContent).toContain('NotReadableError')
      expect(container.textContent).toContain('temporary device service failure')
      expect(findButton('刷新摄像头', container)).toBeTruthy()
      await act(async () => findButton('刷新摄像头', container)!.click())
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).not.toContain('摄像头列表刷新失败')
      expect(rig.getUserMedia).toHaveBeenCalledTimes(acquisitions)
    } finally {
      unmount()
    }
  })

  it.each([false, true])('accepts a successful latest enumeration without an iPhone (empty list: %s)', async (empty) => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      const acquisitions = rig.getUserMedia.mock.calls.length
      rig.enumerateDevices.mockResolvedValueOnce(empty ? [] : available.filter((device) => device.deviceId !== 'iphone-camera'))
      await act(async () => findButton('刷新摄像头', container)!.click())
      await flush()
      expect(cameraOptions(container)).toEqual(empty
        ? ['系统默认摄像头']
        : ['系统默认摄像头', 'FaceTime HD Camera'])
      expect(container.textContent).not.toContain('摄像头列表刷新失败')
      expect(rig.getUserMedia).toHaveBeenCalledTimes(acquisitions)
    } finally {
      unmount()
    }
  })

  it('shows a retained-list enumeration error while denied and clears it after a successful retry', async () => {
    const rig = mockCameraRig()
    rig.getUserMedia.mockRejectedValue(Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }))
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      expect(findButton('重试此摄像头', container)).toBeTruthy()
      rig.enumerateDevices.mockRejectedValueOnce(Object.assign(new Error('refresh permission changed'), { name: 'NotAllowedError' }))
      await act(async () => rig.dispatchDeviceChange())
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).toContain('摄像头列表刷新失败')
      expect(container.textContent).toContain('refresh permission changed')
      await act(async () => findButton('重试此摄像头', container)!.click())
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).not.toContain('摄像头列表刷新失败')
      expect(container.textContent).toContain('Could not start video source')
    } finally {
      unmount()
    }
  })

  it.each(['resolve', 'reject'] as const)('does not apply a pending enumeration %s after comparison closes and reopens', async (settlement) => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const props = {
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    }
    const { container, rerender, unmount } = mount(props)
    try {
      await flush()
      const obsolete = deferredEnumeration()
      rig.enumerateDevices.mockImplementationOnce(() => obsolete.promise)
      await act(async () => findButton('刷新摄像头', container)!.click())
      rerender({ ...props, open: false })
      await flush()
      rerender(props)
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      await act(async () => {
        if (settlement === 'resolve') obsolete.resolve(available.filter((device) => device.deviceId !== 'iphone-camera'))
        else obsolete.reject(Object.assign(new Error('closed instance failure'), { name: 'NotReadableError' }))
      })
      await flush()
      expect(cameraOptions(container)).toContain('Qiyue 的 iPhone 摄像头')
      expect(container.textContent).not.toContain('closed instance failure')
      expect(container.textContent).not.toContain('摄像头列表刷新失败')
      expect(rig.getUserMedia).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
    }
  })

  it('does not acquire a fallback camera when a pending devicechange enumeration resolves after unmount', async () => {
    const rig = mockCameraRig()
    const available = await rig.enumerateDevices()
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    await flush()
    const select = container.querySelector('select[aria-label="选择摄像头"]') as HTMLSelectElement
    await act(async () => {
      select.value = 'iphone-camera'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    const acquisitions = rig.getUserMedia.mock.calls.length
    const obsolete = deferredEnumeration()
    rig.enumerateDevices.mockImplementationOnce(() => obsolete.promise)
    await act(async () => rig.dispatchDeviceChange())
    unmount()
    await act(async () => obsolete.resolve(available.filter((device) => device.deviceId !== 'iphone-camera')))
    await flush()
    expect(rig.getUserMedia).toHaveBeenCalledTimes(acquisitions)
    expect(rig.streams.every((stream) => stream.fakeTrack.stop.mock.calls.length > 0)).toBe(true)
  })

  it('shows the start button once the camera is granted', async () => {
    mockCamera(true)
    mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    expect(findButton('开始录制')).toBeTruthy()
  })

  it('renders in place (no modal dialog) so the page controls stay reachable', async () => {
    mockCamera(true)
    mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    // A MUI Dialog would render a [role="dialog"] portal into <body> and trap
    // focus, hiding the segment list / control bar behind a backdrop.
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="compare-panel"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="compare-canvas"]')).not.toBeNull()
  })

  it('double-clicks fullscreen the visible comparison display using the shared page ref', async () => {
    const cameraTrack = mockCamera(true)
    const displayRef = createRef<HTMLDivElement>()
    const { container, teacherVideoRef, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true,
      videoName: 'my lesson', displayRef,
    })
    try {
      await flush()
      const display = container.querySelector('[data-testid="compare-display"]') as HTMLDivElement
      expect(displayRef.current).toBe(display)
      const requestFullscreen = vi.fn(() => Promise.resolve())
      Object.defineProperty(display, 'requestFullscreen', { value: requestFullscreen })
      const teacher = teacherVideoRef.current!
      teacher.currentTime = 9.5
      const pause = vi.spyOn(teacher, 'pause')
      const event = new MouseEvent('dblclick', { bubbles: true, cancelable: true })
      act(() => container.querySelector('[data-testid="compare-canvas"]')!.dispatchEvent(event))
      expect(event.defaultPrevented).toBe(true)
      expect(requestFullscreen).toHaveBeenCalledOnce()
      expect(requestFullscreen.mock.instances[0]).toBe(display)
      expect(teacher.currentTime).toBe(9.5)
      expect(pause).not.toHaveBeenCalled()
      expect(cameraTrack.stop).not.toHaveBeenCalled()
      expect(mediaRecorderInstances).toHaveLength(0)
      pause.mockRestore()
    } finally { unmount() }
  })

  it('double-click fullscreen while recording does not seek, pause or stop recording', async () => {
    const cameraTrack = mockCamera(true)
    const { container, teacherVideoRef, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      await act(async () => findButton('开始录制', container)!.click())
      await flush()
      const recorder = mediaRecorderInstances[0]
      expect(recorder.state).toBe('recording')
      const display = container.querySelector('[data-testid="compare-display"]') as HTMLDivElement
      const requestFullscreen = vi.fn(() => Promise.resolve())
      Object.defineProperty(display, 'requestFullscreen', { value: requestFullscreen })
      const teacher = teacherVideoRef.current!
      const pause = vi.spyOn(teacher, 'pause')
      const stop = vi.spyOn(recorder, 'stop')
      teacher.currentTime = 9.5
      act(() => display.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })))
      expect(requestFullscreen).toHaveBeenCalledOnce()
      expect(requestFullscreen.mock.instances[0]).toBe(display)
      expect(teacher.currentTime).toBe(9.5)
      expect(pause).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
      expect(recorder.state).toBe('recording')
      expect(cameraTrack.stop).not.toHaveBeenCalled()
      pause.mockRestore()
      stop.mockRestore()
    } finally { unmount() }
  })

  it('leaves recorded review video double-click and keyboard ownership native', async () => {
    mockCamera(true)
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      await act(async () => findButton('开始录制', container)!.click())
      await flush()
      const recorder = mediaRecorderInstances[0]
      act(() => recorder.ondataavailable?.({ data: new Blob(['recorded'], { type: recorder.mimeType }) }))
      act(() => findButton('停止录制', container)!.click())
      await flush()
      const display = container.querySelector('[data-testid="compare-display"]') as HTMLDivElement
      const review = container.querySelector('[data-testid="review-video"]') as HTMLVideoElement
      expect(review.controls).toBe(true)
      expect(review.dataset.playerShortcuts).toBe('native')
      const requestFullscreen = vi.fn(() => Promise.resolve())
      Object.defineProperty(display, 'requestFullscreen', { value: requestFullscreen })
      const event = new MouseEvent('dblclick', { bubbles: true, cancelable: true })
      act(() => review.dispatchEvent(event))
      expect(event.defaultPrevented).toBe(false)
      expect(requestFullscreen).not.toHaveBeenCalled()
    } finally { unmount() }
  })

  it('stops the camera tracks when the panel is unmounted (exit compare)', async () => {
    const track = mockCamera(true)
    const { unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    expect(track.stop).not.toHaveBeenCalled()
    unmount()
    expect(track.stop).toHaveBeenCalled()
  })

  it('shows an error when camera permission is denied', async () => {
    mockCamera(false)
    mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    expect(document.body.textContent).toContain('摄像头权限被拒绝')
  })

  it('stores the recording-only delay for the camera that actually opened', async () => {
    writeRecordingDelay('mac-camera', 66)
    writeRecordingDelay('iphone-camera', 330)
    const rig = mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    let delay = recordingDelayInput(container)
    expect(delay.type).toBe('number')
    expect(delay.min).toBe('0')
    expect(delay.max).toBe('500')
    expect(delay.step).toBe('33')
    expect(delay.value).toBe('66')

    await changeNumberInput(delay, 132)
    expect(readRecordingDelay('mac-camera')).toBe(132)

    const cameraSelect = container.querySelector(
      'select[aria-label="选择摄像头"]',
    ) as HTMLSelectElement
    await act(async () => {
      cameraSelect.value = 'iphone-camera'
      cameraSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()

    delay = recordingDelayInput(container)
    expect(cameraSelect.value).toBe('iphone-camera')
    expect(delay.value).toBe('330')
    expect(rig.streams.at(-1)?.fakeDeviceId).toBe('iphone-camera')
    expect(readRecordingDelay('mac-camera')).toBe(132)
    unmount()
  })

  it('keeps the zero-delay path on the visible canvas with the legacy audio call', async () => {
    const rig = mockCameraRig()
    act(() => useLessonStore.getState().setPlaybackRate(0.75))
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    expect(rig.streams[0].fakeDeviceId).toBe('mac-camera')
    expect(recordingDelayInput(container).value).toBe('0')
    const visibleCanvas = container.querySelector(
      '[data-testid="compare-canvas"]',
    ) as HTMLCanvasElement
    await act(async () => findButton('开始录制', container)!.click())
    await flush()

    expect(capturedCanvases).toEqual([visibleCanvas])
    expect(capturedCanvases[0].isConnected).toBe(true)
    expect(comparisonAudioMock.prepare.mock.calls[0]).toEqual([teacherVideoRef.current])
    expect(teacherVideoRef.current!.currentTime).toBe(8)
    expect(teacherVideoRef.current!.playbackRate).toBe(0.75)
    expect(mediaRecorderInstances).toHaveLength(1)
    expect(mediaRecorderInstances[0].state).toBe('recording')
    unmount()
  })

  it('warms positive delay from frame history without delaying the live preview', async () => {
    const scheduledCapture = vi.spyOn(BoundedTeacherFrameHistory.prototype, 'captureScheduledFrame')
    const uncappedCapture = vi.spyOn(BoundedTeacherFrameHistory.prototype, 'capture')
    writeRecordingDelay('mac-camera', 200)
    act(() => useLessonStore.getState().setPlaybackRate(0.5))
    const animation = installControlledAnimationFrame()
    let wallTimeMs = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => wallTimeMs)
    const rig = mockCameraRig()
    const mounted = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: { ...seg(3, 8, 12), startBeat: 5 },
      segmentIndex: 3,
      mirror: true,
      voiceEnabled: true,
      voiceVolume: 1.4,
      videoName: 'my lesson',
    })
    const { container, teacherVideoRef, unmount } = mounted

    try {
      await flush()
      const visibleCanvas = container.querySelector(
        '[data-testid="compare-canvas"]',
      ) as HTMLCanvasElement
      const camera = container.querySelector(
        '[data-testid="compare-panel"] video',
      ) as HTMLVideoElement
      for (const video of [teacherVideoRef.current!, camera]) {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
      }
      const teacherPlay = vi.fn(async () => {
        recorderEvents.push('teacher:play')
      })
      const teacherPause = vi.fn()
      teacherVideoRef.current!.play = teacherPlay
      teacherVideoRef.current!.pause = teacherPause
      comparisonAudioMock.play.mockImplementation(async () => {
        recorderEvents.push('voice')
      })

      await act(async () => {
        findButton('开始录制', container)!.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      const hiddenRecordingCanvas = capturedCanvases[0]
      expect(hiddenRecordingCanvas).toBeTruthy()
      expect(hiddenRecordingCanvas).not.toBe(visibleCanvas)
      expect(hiddenRecordingCanvas.isConnected).toBe(false)
      expect(comparisonAudioMock.prepare).toHaveBeenCalledWith(
        teacherVideoRef.current,
        200,
      )
      expect(teacherVideoRef.current!.currentTime).toBe(8)
      expect(teacherVideoRef.current!.playbackRate).toBe(0.5)
      expect(recorderEvents).toEqual(['voice', 'teacher:play'])
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      expect(container.textContent).toContain('正在准备同步录制…')
      expect(findButton('取消录制', container)).toBeTruthy()
      expect(recordingDelayInput(container).disabled).toBe(true)
      // The active take snapshots its actual-device calibration. A concurrent
      // storage change must not shorten either warmup or the later drain.
      writeRecordingDelay('mac-camera', 0)
      expect(readRecordingDelay('mac-camera')).toBe(0)
      expect(recordingDelayInput(container).value).toBe('200')

      wallTimeMs = 0
      await animation.frame(0)
      expect(mediaRecorderInstances[0].state).toBe('inactive')

      teacherVideoRef.current!.currentTime = 8.166
      wallTimeMs = 166
      await animation.frame(166)
      expect(mediaRecorderInstances[0].state).toBe('inactive')

      teacherVideoRef.current!.currentTime = 8.2
      wallTimeMs = 200
      await animation.frame(200)
      expect(scheduledCapture).toHaveBeenCalledWith(visibleCanvas, 200)
      expect(uncappedCapture).not.toHaveBeenCalled()
      expect(mediaRecorderInstances[0].state).toBe('recording')
      expect(recorderEvents).toEqual(['voice', 'teacher:play', 'recorder:start'])
      expect(findButton('停止录制', container)).toBeTruthy()

      await act(async () => {
        teacherVideoRef.current!.currentTime = 30
        teacherVideoRef.current!.dispatchEvent(new Event('timeupdate'))
        teacherVideoRef.current!.dispatchEvent(new Event('seeked'))
      })
      expect(mediaRecorderInstances[0].state).toBe('recording')

      const lastLiveTeacherDraw = canvasDraws
        .filter(
          (draw) => draw.target === visibleCanvas && draw.source === teacherVideoRef.current,
        )
        .at(-1)
      expect(lastLiveTeacherDraw?.sourceMediaTime).toBe(8.2)
      const encodedTeacherDraw = canvasDraws.find(
        (draw) =>
          draw.target === hiddenRecordingCanvas && draw.sourceSnapshotTime === 0,
      )
      expect(encodedTeacherDraw).toBeTruthy()

      let drain: (() => void) | null = null
      const nativeSetTimeout = window.setTimeout.bind(window)
      const timeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation(
        ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (timeout === 200) {
            drain = () => {
              if (typeof handler === 'function') handler(...args)
            }
            return 42
          }
          return nativeSetTimeout(handler, timeout, ...args)
        }) as typeof window.setTimeout,
      )
      act(() => findButton('停止录制', container)!.click())
      expect(teacherPause).toHaveBeenCalled()
      expect(container.textContent).toContain('正在完成同步…')
      expect(mediaRecorderInstances[0].state).toBe('recording')
      expect(recorderEvents).not.toContain('recorder:stop')

      await act(async () => drain?.())
      timeoutSpy.mockRestore()
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      expect(recorderEvents.at(-1)).toBe('recorder:stop')
      expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
      expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
      expect(hiddenRecordingCanvas.width).toBe(0)
      expect(findButton('重新录制', container)).toBeTruthy()
    } finally {
      unmount()
      nowSpy.mockRestore()
      scheduledCapture.mockRestore()
      uncappedCapture.mockRestore()
      animation.restore()
    }
  })

  it('aborts positive-delay audio setup without creating a recorder', async () => {
    writeRecordingDelay('mac-camera', 200)
    comparisonAudioMock.prepare.mockRejectedValueOnce(new Error('delay unavailable'))
    mockCameraRig()
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    await act(async () => {
      findButton('开始录制', container)!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(comparisonAudioMock.prepare).toHaveBeenCalledWith(teacherVideoRef.current, 200)
    expect(mediaRecorderInstances).toHaveLength(0)
    expect(capturedCanvases).toHaveLength(1)
    expect(capturedCanvases[0].isConnected).toBe(false)
    expect(capturedCanvases[0].width).toBe(0)
    expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
    expect(container.textContent).toContain('本次未开始录制')
    expect(findButton('开始录制', container)).toBeTruthy()
    unmount()
  })

  it.each([0, 200])('cleans a failed recorder start at %i ms without leaving warmup playback running', async (delayMs) => {
    writeRecordingDelay('mac-camera', delayMs)
    const animation = installControlledAnimationFrame()
    let wallTimeMs = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => wallTimeMs)
    const startSpy = vi.spyOn(MockMediaRecorder.prototype, 'start')
      .mockImplementation(() => { throw new Error('encoder failed') })
    mockCameraRig()
    act(() => useLessonStore.getState().setPlaybackRate(0.5))
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })

    try {
      await flush()
      const teacherPlay = vi.fn(async () => {})
      const teacherPause = vi.fn()
      teacherVideoRef.current!.play = teacherPlay
      teacherVideoRef.current!.pause = teacherPause
      const practiceState = useLessonStore.getState()

      await act(async () => {
        findButton('开始录制', container)!.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      if (delayMs > 0) {
        expect(findButton('取消录制', container)).toBeTruthy()
        expect(teacherPlay).toHaveBeenCalledTimes(1)
        await animation.frame(0)
        wallTimeMs = delayMs
        await animation.frame(delayMs)
      }

      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(teacherPause).toHaveBeenCalledTimes(delayMs > 0 ? 1 : 0)
      expect(teacherPlay).toHaveBeenCalledTimes(delayMs > 0 ? 1 : 0)
      expect(container.textContent).toContain('当前浏览器不支持摄像头录制')
      expect(container.textContent).not.toContain('正在准备同步录制')
      expect(findButton('取消录制', container)).toBeUndefined()
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      expect(comparisonAudioMock.cleanup).toHaveBeenCalledTimes(1)
      expect(canvasVideoTrackStopSpy).toHaveBeenCalledTimes(1)
      if (delayMs > 0) expect(capturedCanvases[0].width).toBe(0)
      expect(createObjectURLSpy).not.toHaveBeenCalled()
      expect(useLessonStore.getState()).toEqual(practiceState)
      expect(teacherVideoRef.current!.currentTime).toBe(8)
      expect(teacherVideoRef.current!.playbackRate).toBe(0.5)
    } finally {
      unmount()
      startSpy.mockRestore()
      nowSpy.mockRestore()
      animation.restore()
    }
  })

  it('times out an unready positive-delay history and releases every capture resource', async () => {
    writeRecordingDelay('mac-camera', 200)
    mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    let readinessTimeout: (() => void) | null = null
    const nativeSetTimeout = window.setTimeout.bind(window)
    const timeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation(
      ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 5000) {
          readinessTimeout = () => {
            if (typeof handler === 'function') handler(...args)
          }
          return 5001
        }
        return nativeSetTimeout(handler, timeout, ...args)
      }) as typeof window.setTimeout,
    )
    await act(async () => {
      findButton('开始录制', container)!.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(readinessTimeout).toBeTruthy()
    expect(mediaRecorderInstances).toHaveLength(1)
    expect(mediaRecorderInstances[0].state).toBe('inactive')
    expect(findButton('取消录制', container)).toBeTruthy()
    const hiddenRecordingCanvas = capturedCanvases[0]

    await act(async () => {
      readinessTimeout?.()
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    timeoutSpy.mockRestore()

    expect(mediaRecorderInstances[0].state).toBe('inactive')
    expect(recorderEvents).not.toContain('recorder:start')
    expect(findButton('开始录制', container)).toBeTruthy()
    expect(container.textContent).toContain('同步录制未准备完成')
    expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
    expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
    expect(hiddenRecordingCanvas.width).toBe(0)
    expect(createObjectURLSpy).not.toHaveBeenCalled()
    unmount()
  })

  it('cancels positive-delay warmup and releases its detached capture on unmount', async () => {
    writeRecordingDelay('mac-camera', 200)
    const animation = installControlledAnimationFrame()
    mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })

    try {
      await flush()
      await act(async () => {
        findButton('开始录制', container)!.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(findButton('取消录制', container)).toBeTruthy()
      expect(mediaRecorderInstances).toHaveLength(1)
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      const hiddenRecordingCanvas = capturedCanvases[0]

      unmount()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(animation.pendingCount()).toBe(0)
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      expect(recorderEvents).not.toContain('recorder:start')
      expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
      expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
      expect(hiddenRecordingCanvas.width).toBe(0)
      expect(createObjectURLSpy).not.toHaveBeenCalled()
    } finally {
      animation.restore()
    }
  })

  it('cancels the positive-delay drain on unmount without publishing a late blob', async () => {
    writeRecordingDelay('mac-camera', 200)
    const animation = installControlledAnimationFrame()
    let wallTimeMs = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => wallTimeMs)
    mockCameraRig()
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })

    try {
      await flush()
      await act(async () => {
        findButton('开始录制', container)!.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await animation.frame(0)
      wallTimeMs = 200
      await animation.frame(200)
      expect(mediaRecorderInstances[0].state).toBe('recording')

      let lateDrain: (() => void) | null = null
      const nativeSetTimeout = window.setTimeout.bind(window)
      const timeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation(
        ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (timeout === 200) {
            lateDrain = () => {
              if (typeof handler === 'function') handler(...args)
            }
            return 77
          }
          return nativeSetTimeout(handler, timeout, ...args)
        }) as typeof window.setTimeout,
      )
      const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout')
      act(() => findButton('停止录制', container)!.click())
      expect(container.textContent).toContain('正在完成同步…')
      expect(mediaRecorderInstances[0].state).toBe('recording')

      unmount()
      expect(clearTimeoutSpy).toHaveBeenCalledWith(77)
      expect(mediaRecorderInstances[0].state).toBe('inactive')
      expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
      expect(createObjectURLSpy).not.toHaveBeenCalled()

      await act(async () => lateDrain?.())
      expect(recorderEvents.filter((event) => event === 'recorder:stop')).toHaveLength(1)
      expect(createObjectURLSpy).not.toHaveBeenCalled()
      clearTimeoutSpy.mockRestore()
      timeoutSpy.mockRestore()
    } finally {
      nowSpy.mockRestore()
      animation.restore()
    }
  })

  it('announces the selected loop target before start and re-record seeks', async () => {
    mockCamera(true)
    const target = seg(9, 33.64632543804909, 37.71390061349041)
    const order: string[] = []
    const beforeSeek = vi.fn((segment: Segment) => {
      expect(segment).toBe(target)
      order.push(`target:${segment.index}`)
    })
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: target,
      segmentIndex: 9,
      onBeforeTeacherSeek: beforeSeek,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    let decodedTime = 34
    Object.defineProperty(teacherVideoRef.current!, 'currentTime', {
      configurable: true,
      get: () => decodedTime,
      set: (requested: number) => {
        order.push('seek')
        // Real compressed video can land fractionally before the bar line.
        decodedTime = requested - 1e-6
      },
    })
    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    expect(order).toEqual(['target:9', 'seek'])
    expect(decodedTime).toBeLessThan(target.startTime)
    await act(async () => findButton('停止录制', container)!.click())
    await flush()
    act(() => findButton('重新录制', container)!.click())
    expect(order).toEqual(['target:9', 'seek', 'target:9', 'seek'])
    expect(beforeSeek).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('keeps recording past the segment end — only a manual stop ends it', async () => {
    mockCamera(true)
    // Scope every query to THIS mount: earlier tests leave their DOM in <body>,
    // so a document-wide search would see their stale "开始录制" buttons.
    const { container } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    const startBtn = findButton('开始录制', container)
    expect(startBtn).toBeTruthy()
    await act(async () => {
      startBtn!.click()
    })
    await flush()

    // recording phase
    expect(findButton('停止录制', container)).toBeTruthy()

    // Drive the teacher playhead WELL past the segment end (8..12) and fire
    // timeupdate repeatedly — the learner is drilling the phrase over and over,
    // so the recording must keep running instead of auto-stopping at the bar
    // line the way it used to.
    const tv = container.querySelector(
      '[data-testid="teacher-video"]',
    ) as HTMLVideoElement
    await act(async () => {
      tv.currentTime = 12.1
      tv.dispatchEvent(new Event('timeupdate'))
      tv.currentTime = 30
      tv.dispatchEvent(new Event('timeupdate'))
    })
    await flush()

    expect(findButton('停止录制', container)).toBeTruthy()
    expect(findButton('开始录制', container)).toBeUndefined()
    expect(
      container.querySelector('a[download="对比-小节3-my_lesson.webm"]'),
    ).toBeNull()

    // Manual stop -> review phase with the download link.
    await act(async () => {
      findButton('停止录制', container)!.click()
    })
    await flush()

    const a = container.querySelector('a[download="对比-小节3-my_lesson.webm"]')
    expect(a).not.toBeNull()
    expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
  })

  it('draws the live beat counter into the same canvas that becomes the recording', async () => {
    mockCamera(true)
    let frame: FrameRequestCallback | null = null
    const previousRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback
      return 1
    }) as typeof requestAnimationFrame

    const { container, teacherVideoRef } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      beatIndex: 4,
      pulse: true,
      beatMirror: false,
      videoName: 'my lesson',
    })
    await flush()
    const camera = container.querySelector('[data-testid="compare-panel"] video') as HTMLVideoElement
    Object.defineProperty(teacherVideoRef.current!, 'videoWidth', { configurable: true, value: 640 })
    Object.defineProperty(teacherVideoRef.current!, 'videoHeight', { configurable: true, value: 360 })
    Object.defineProperty(camera, 'videoWidth', { configurable: true, value: 640 })
    Object.defineProperty(camera, 'videoHeight', { configurable: true, value: 360 })

    act(() => frame?.(0))
    expect(ctxStub.fillText).toHaveBeenCalledWith('4', expect.any(Number), expect.any(Number))
    expect(container.querySelector('[data-testid="compare-canvas"]')).not.toBeNull()
    globalThis.requestAnimationFrame = previousRaf
  })

  it('caps the expensive two-video canvas paint loop at 30 frames per second', async () => {
    mockCamera(true)
    let frame: FrameRequestCallback | null = null
    const previousRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback
      return 1
    }) as typeof requestAnimationFrame
    ctxStub.drawImage.mockClear()

    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    const camera = container.querySelector(
      '[data-testid="compare-panel"] video',
    ) as HTMLVideoElement
    Object.defineProperty(teacherVideoRef.current!, 'videoWidth', {
      configurable: true,
      value: 640,
    })
    Object.defineProperty(teacherVideoRef.current!, 'videoHeight', {
      configurable: true,
      value: 360,
    })
    Object.defineProperty(camera, 'videoWidth', { configurable: true, value: 640 })
    Object.defineProperty(camera, 'videoHeight', { configurable: true, value: 360 })

    act(() => frame?.(0))
    expect(ctxStub.drawImage).toHaveBeenCalledTimes(2)
    act(() => frame?.(10))
    expect(ctxStub.drawImage).toHaveBeenCalledTimes(2)
    act(() => frame?.(34))
    expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)

    unmount()
    globalThis.requestAnimationFrame = previousRaf
  })

  it.each([
    { label: '60 Hz', refreshHz: 60, jitterMs: 0, minimumGapMs: 32 },
    { label: '59.94 Hz with sub-millisecond jitter', refreshHz: 59.94, jitterMs: 0.4, minimumGapMs: 32 },
    { label: '90 Hz', refreshHz: 90, jitterMs: 0, minimumGapMs: 32 },
    { label: '120 Hz', refreshHz: 120, jitterMs: 0, minimumGapMs: 32 },
    { label: '144 Hz', refreshHz: 144, jitterMs: 0, minimumGapMs: 27 },
  ])('keeps the 30 FPS paint cadence at $label without losing fractional time', async ({
    refreshHz,
    jitterMs,
    minimumGapMs,
  }) => {
    mockCamera(true)
    const animation = installControlledAnimationFrame()
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      const camera = container.querySelector(
        '[data-testid="compare-panel"] video',
      ) as HTMLVideoElement
      for (const video of [teacherVideoRef.current!, camera]) {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
      }
      container.querySelector<HTMLCanvasElement>('[data-testid="compare-canvas"]')!
        .getContext('2d')
      // A paused teacher does not stop the learner's live camera preview.
      Object.defineProperty(teacherVideoRef.current!, 'paused', {
        configurable: true,
        value: true,
      })
      const paintedAt: number[] = []
      const callbackCount = Math.floor(refreshHz * 4)
      for (let index = 0; index <= callbackCount; index += 1) {
        const timestamp = index * 1000 / refreshHz +
          (index ? Math.sin(index * 0.71) * jitterMs : 0)
        const previousDrawCount = ctxStub.drawImage.mock.calls.length
        await animation.frame(timestamp)
        const drawCount = ctxStub.drawImage.mock.calls.length - previousDrawCount
        expect([0, 2]).toContain(drawCount)
        if (drawCount) paintedAt.push(timestamp)
        expect(animation.pendingCount()).toBe(1)
      }
      const frameGaps = paintedAt.slice(1).map((time, index) => time - paintedAt[index])
      const elapsed = paintedAt.at(-1)! - paintedAt[0]
      expect((paintedAt.length - 1) * 1000 / elapsed).toBeCloseTo(30, 0)
      expect(paintedAt.length).toBeLessThanOrEqual(121)
      expect(Math.max(...frameGaps)).toBeLessThan(35)
      expect(Math.min(...frameGaps)).toBeGreaterThan(minimumGapMs)
    } finally {
      unmount()
      expect(animation.pendingCount()).toBe(0)
      animation.restore()
    }
  })

  it('drops missed canvas deadlines after a long stall without burst catch-up', async () => {
    mockCamera(true)
    const animation = installControlledAnimationFrame()
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      const camera = container.querySelector(
        '[data-testid="compare-panel"] video',
      ) as HTMLVideoElement
      for (const video of [teacherVideoRef.current!, camera]) {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
      }
      container.querySelector<HTMLCanvasElement>('[data-testid="compare-canvas"]')!
        .getContext('2d')
      await animation.frame(0)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(2)
      await animation.frame(1034)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      // Neither missed deadlines nor closely-spaced callbacks may repaint.
      for (const timestamp of [1034.1, 1035, 1050]) await animation.frame(timestamp)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      await animation.frame(1067.4)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(6)
      expect(animation.pendingCount()).toBe(1)
    } finally {
      unmount()
      expect(animation.pendingCount()).toBe(0)
      animation.restore()
    }
  })

  it.each([66.7, 83.333])('does not catch up at %sms after a near-two-interval stall', async (
    followingTimestamp,
  ) => {
    mockCamera(true)
    const animation = installControlledAnimationFrame()
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      const camera = container.querySelector(
        '[data-testid="compare-panel"] video',
      ) as HTMLVideoElement
      for (const video of [teacherVideoRef.current!, camera]) {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
      }
      container.querySelector<HTMLCanvasElement>('[data-testid="compare-canvas"]')!
        .getContext('2d')
      await animation.frame(0)
      await animation.frame(66)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      await animation.frame(followingTimestamp)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      await animation.frame(99.4)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(6)
      expect(animation.pendingCount()).toBe(1)
    } finally {
      unmount()
      expect(animation.pendingCount()).toBe(0)
      animation.restore()
    }
  })

  it('rebases after callback delivery stalls just below the old half-period lateness boundary', async () => {
    mockCamera(true)
    const animation = installControlledAnimationFrame()
    const { container, teacherVideoRef, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    try {
      await flush()
      const camera = container.querySelector(
        '[data-testid="compare-panel"] video',
      ) as HTMLVideoElement
      for (const video of [teacherVideoRef.current!, camera]) {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
      }
      container.querySelector<HTMLCanvasElement>('[data-testid="compare-canvas"]')!
        .getContext('2d')
      await animation.frame(0)
      await animation.frame(49.9)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      await animation.frame(66.6667)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(4)
      await animation.frame(83.3333)
      expect(ctxStub.drawImage).toHaveBeenCalledTimes(6)
    } finally {
      unmount()
      expect(animation.pendingCount()).toBe(0)
      animation.restore()
    }
  })

  it('adds the shared teacher + count-command audio mix to the recorded canvas stream', async () => {
    mockCamera(true)
    const { container, teacherVideoRef } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    expect(comparisonAudioMock.prepare).toHaveBeenCalledWith(teacherVideoRef.current)
    expect(canvasAddTrackSpy).toHaveBeenCalledWith(comparisonAudioMock.track)

    await act(async () => findButton('停止录制', container)!.click())
    await flush()
    expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
  })

  it.each(['prepare rejects', 'prepare returns null', 'adding track throws'] as const)(
    'does not silently record video-only at zero delay when %s',
    async (failure) => {
      const rig = mockCameraRig()
      if (failure === 'prepare rejects') {
        comparisonAudioMock.prepare.mockRejectedValueOnce(new Error('Original capture failed'))
      } else if (failure === 'prepare returns null') {
        comparisonAudioMock.prepare.mockResolvedValueOnce(null)
      } else {
        comparisonAudioMock.prepare.mockImplementationOnce(async () => {
          canvasAddTrackSpy.mockImplementationOnce(() => { throw new Error('Audio track rejected') })
          return { track: comparisonAudioMock.track, cleanup: comparisonAudioMock.cleanup }
        })
      }
      const { container, unmount } = mount({
        open: true, onClose: () => {}, src: '/video/abc',
        segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
      })
      try {
        await flush()
        expect(recordingDelayInput(container).value).toBe('0')
        await act(async () => findButton('开始录制', container)!.click())
        await flush()

        expect(mediaRecorderInstances).toHaveLength(0)
        expect(createObjectURLSpy).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="review-video"]')).toBeNull()
        expect(canvasVideoTrackStopSpy).toHaveBeenCalledOnce()
        if (failure === 'adding track throws') expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
        expect(rig.streams[0].fakeTrack.stop).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="compare-canvas"]')).not.toBeNull()
        expect(findButton('开始录制', container)).toBeTruthy()
        expect(container.textContent).toMatch(/声音|音频|录音/)
        await act(async () => findButton('开始录制', container)!.click())
        await flush()
        expect(mediaRecorderInstances).toHaveLength(1)
        expect(mediaRecorderInstances[0].state).toBe('recording')
      } finally {
        unmount()
      }
    },
  )

  it('discards a started recording if Original audio never becomes ready, while retaining camera preview', async () => {
    const rig = mockCameraRig()
    const animation = installControlledAnimationFrame()
    let rejectReady!: (error: Error) => void
    const readiness = new Promise<void>((_resolve, reject) => { rejectReady = reject })
    const waitForAudio = vi.fn(() => readiness)
    comparisonAudioMock.prepare.mockResolvedValueOnce({
      track: comparisonAudioMock.track,
      cleanup: comparisonAudioMock.cleanup,
      waitForAudio,
    })
    const { container, teacherVideoRef, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      const play = vi.spyOn(teacherVideoRef.current!, 'play').mockResolvedValue(undefined)
      act(() => findButton('开始录制', container)!.click())
      await flush()
      expect(play).toHaveBeenCalledOnce()
      expect(waitForAudio).toHaveBeenCalledOnce()
      expect(mediaRecorderInstances).toHaveLength(1)
      const recorder = mediaRecorderInstances[0]
      expect(recorder.state).toBe('recording')
      expect(animation.pendingCount()).toBeGreaterThan(0)
      // Even already emitted encoded chunks must not be offered as a silent file.
      recorder.ondataavailable?.({ data: new Blob(['silent provisional recording']) })
      await act(async () => rejectReady(new Error('Original audio did not become ready')))
      await flush()

      expect(recorder.state).toBe('inactive')
      expect(recorderEvents).toContain('recorder:stop')
      expect(createObjectURLSpy).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="review-video"]')).toBeNull()
      expect(container.querySelector('a[download]')).toBeNull()
      expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
      expect(canvasVideoTrackStopSpy).toHaveBeenCalledOnce()
      expect(rig.streams[0].fakeTrack.stop).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="compare-canvas"]')).not.toBeNull()
      expect(animation.pendingCount()).toBeGreaterThan(0)
      expect(findButton('开始录制', container)).toBeTruthy()
      expect(container.textContent).toMatch(/声音|音频|录音/)
    } finally {
      unmount()
      animation.restore()
    }
  })

  it.each(['resolve', 'reject'] as const)(
    'discards a manual stop during audio readiness even if readiness later %s',
    async (settlement) => {
      const cameraTrack = mockCamera(true)
      let resolveReady!: () => void
      let rejectReady!: (error: Error) => void
      const readiness = new Promise<void>((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      const waitForAudio = vi.fn(() => readiness)
      comparisonAudioMock.prepare.mockResolvedValueOnce({
        track: comparisonAudioMock.track,
        cleanup: comparisonAudioMock.cleanup,
        waitForAudio,
      })
      const { container, unmount } = mount({
        open: true, onClose: () => {}, src: '/video/abc',
        segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
      })
      try {
        await flush()
        act(() => findButton('开始录制', container)!.click())
        await flush()
        expect(waitForAudio).toHaveBeenCalledOnce()
        const recorder = mediaRecorderInstances[0]
        recorder.ondataavailable?.({ data: new Blob(['silent provisional recording']) })
        const stop = findButton('停止录制', container) ?? findButton('取消录制', container)
        expect(stop).toBeTruthy()
        act(() => stop!.click())
        await flush()

        expect(recorder.state).toBe('inactive')
        expect(createObjectURLSpy).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="review-video"]')).toBeNull()
        expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
        expect(cameraTrack.stop).not.toHaveBeenCalled()
        expect(findButton('开始录制', container)).toBeTruthy()
        await act(async () => findButton('开始录制', container)!.click())
        await flush()
        expect(mediaRecorderInstances).toHaveLength(2)
        const retry = mediaRecorderInstances[1]
        expect(retry.state).toBe('recording')
        await act(async () => {
          if (settlement === 'resolve') resolveReady()
          else rejectReady(new Error('late audio readiness failure'))
        })
        await flush()
        expect(createObjectURLSpy).not.toHaveBeenCalled()
        expect(mediaRecorderInstances).toHaveLength(2)
        expect(retry.state).toBe('recording')
        expect(findButton('停止录制', container)).toBeTruthy()
      } finally {
        unmount()
      }
    },
  )

  it('saves a normal recording after the late Original audio readiness check succeeds', async () => {
    mockCamera(true)
    let resolveReady!: () => void
    const readiness = new Promise<void>((resolve) => { resolveReady = resolve })
    const waitForAudio = vi.fn(() => readiness)
    comparisonAudioMock.prepare.mockResolvedValueOnce({
      track: comparisonAudioMock.track,
      cleanup: comparisonAudioMock.cleanup,
      waitForAudio,
    })
    const { container, unmount } = mount({
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    })
    try {
      await flush()
      act(() => findButton('开始录制', container)!.click())
      await flush()
      expect(waitForAudio).toHaveBeenCalledOnce()
      const recorder = mediaRecorderInstances[0]
      expect(recorder.state).toBe('recording')
      await act(async () => resolveReady())
      await flush()
      recorder.ondataavailable?.({ data: new Blob(['recording after audio ready']) })
      act(() => findButton('停止录制', container)!.click())
      await flush()
      expect(createObjectURLSpy).toHaveBeenCalledOnce()
      expect(container.querySelector('[data-testid="review-video"]')).not.toBeNull()
      expect(container.querySelector('a[download]')).not.toBeNull()
      expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
    } finally {
      unmount()
    }
  })

  it.each(['resolve', 'reject'] as const)(
    'does not revive a cancelled recording when late audio readiness promises %s',
    async (settlement) => {
      const cameraTrack = mockCamera(true)
      let resolveReady!: () => void
      let rejectReady!: (error: Error) => void
      const readiness = new Promise<void>((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      const waitForAudio = vi.fn(() => readiness)
      comparisonAudioMock.prepare.mockResolvedValueOnce({
        track: comparisonAudioMock.track,
        cleanup: comparisonAudioMock.cleanup,
        waitForAudio,
      })
      const { container, unmount } = mount({
        open: true, onClose: () => {}, src: '/video/abc',
        segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
      })
      try {
        await flush()
        act(() => findButton('开始录制', container)!.click())
        await flush()
        expect(waitForAudio).toHaveBeenCalledOnce()
        const recorder = mediaRecorderInstances[0]
        expect(recorder.state).toBe('recording')
        deferRecorderStop = true
        unmount()
        expect(recorder.state).toBe('inactive')
        expect(cameraTrack.stop).toHaveBeenCalled()
        expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
        await act(async () => {
          if (settlement === 'resolve') resolveReady()
          else rejectReady(new Error('late audio readiness failure'))
          pendingRecorderStops.splice(0).forEach((stop) => stop())
        })
        await flush()
        expect(mediaRecorderInstances).toHaveLength(1)
        expect(recorderEvents.filter((event) => event === 'recorder:start')).toHaveLength(1)
        expect(createObjectURLSpy).not.toHaveBeenCalled()
        expect(comparisonAudioMock.cleanup).toHaveBeenCalledOnce()
      } finally {
        unmount()
      }
    },
  )

  it('ignores a late MediaRecorder stop event after exiting comparison mode', async () => {
    mockCamera(true)
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    deferRecorderStop = true
    unmount()
    expect(pendingRecorderStops).toHaveLength(1)

    await act(async () => pendingRecorderStops.shift()?.())
    await flush()
    expect(createObjectURLSpy).not.toHaveBeenCalled()
    expect(canvasVideoTrackStopSpy).toHaveBeenCalled()
    expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
  })

  it('locks duplicate starts and cancels an audio setup that finishes after exit', async () => {
    mockCamera(true)
    let resolveAudio!: (value: {
      track: MediaStreamTrack
      cleanup: () => void
    }) => void
    comparisonAudioMock.prepare.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAudio = resolve
        }),
    )
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    const start = findButton('开始录制', container)!
    act(() => {
      start.click()
      start.click()
    })
    expect(comparisonAudioMock.prepare).toHaveBeenCalledTimes(1)
    unmount()
    expect(canvasVideoTrackStopSpy).toHaveBeenCalled()

    await act(async () => {
      resolveAudio({
        track: comparisonAudioMock.track,
        cleanup: comparisonAudioMock.cleanup,
      })
      await Promise.resolve()
    })
    await flush()
    expect(mediaRecorderInstances).toHaveLength(0)
    expect(comparisonAudioMock.cleanup).toHaveBeenCalled()
    expect(createObjectURLSpy).not.toHaveBeenCalled()
  })

  it('does not start the elapsed timer if playback resolves after recording was stopped', async () => {
    mockCamera(true)
    let resolveTeacherPlay!: () => void
    const priorPlay = window.HTMLMediaElement.prototype.play
    const playSpy = vi
      .spyOn(window.HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        if ((this as HTMLElement).dataset.testid === 'teacher-video') {
          return new Promise<void>((resolve) => {
            resolveTeacherPlay = resolve
          })
        }
        return Promise.resolve()
      })
    const intervalSpy = vi.spyOn(window, 'setInterval')
    const { container, unmount } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    act(() => findButton('开始录制', container)!.click())
    await flush()
    expect(findButton('停止录制', container)).toBeTruthy()
    act(() => findButton('停止录制', container)!.click())
    await flush()

    await act(async () => {
      resolveTeacherPlay()
      await Promise.resolve()
    })
    expect(intervalSpy).not.toHaveBeenCalled()

    unmount()
    intervalSpy.mockRestore()
    playSpy.mockRestore()
    window.HTMLMediaElement.prototype.play = priorPlay
  })

  it('replays the first count when recording starts on an already-selected beat', async () => {
    mockCamera(true)
    const segment = {
      ...seg(3, 8, 12),
      startBeat: 5,
      beats: [8, 8.5, 9, 9.5],
    }
    const { container } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment,
      segmentIndex: 3,
      mirror: true,
      beatIndex: 5,
      voiceEnabled: true,
      voiceVolume: 1.6,
      videoName: 'my lesson',
    })
    await flush()

    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    expect(comparisonAudioMock.play).toHaveBeenCalledWith(5, 1.6)
  })

  it('offers an actual recording mirror before capture and a review mirror afterwards', async () => {
    mockCamera(true)
    const { container } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()
    const mirrorControls = container.querySelector(
      '[data-testid="compare-mirror-controls"]',
    ) as HTMLElement
    const canvas = container.querySelector('[data-testid="compare-canvas"]') as HTMLElement
    expect(mirrorControls).toBeTruthy()
    expect(
      mirrorControls.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
    expect(findButton('老师镜像', container)).toBeTruthy()
    expect(findButton('摄像头镜像', container)).toBeTruthy()

    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    await act(async () => findButton('停止录制', container)!.click())
    await flush()

    const review = container.querySelector('[data-testid="review-video"]') as HTMLVideoElement
    expect(review.style.transform).toBe('none')
    expect(review.classList.contains('review-video--mirrored')).toBe(false)
    act(() => findButton('回看镜像', container)!.click())
    expect(review.style.transform).toBe('scaleX(-1)')
    expect(review.classList.contains('review-video--mirrored')).toBe(true)
  })

  it('persists the camera mirror independently from the teacher mirror', async () => {
    mockCameraRig()
    localStorage.setItem(CAMERA_MIRROR_STORAGE_KEY, 'false')
    const props = {
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'lesson',
    }
    const first = mount(props)
    await flush()

    expect(findButton('老师镜像', first.container)?.getAttribute('aria-pressed')).toBe('true')
    expect(findButton('摄像头镜像', first.container)?.getAttribute('aria-pressed')).toBe('false')
    act(() => findButton('摄像头镜像', first.container)!.click())
    expect(localStorage.getItem(CAMERA_MIRROR_STORAGE_KEY)).toBe('true')
    first.unmount()

    const second = mount({ ...props, mirror: false })
    await flush()
    expect(findButton('老师镜像', second.container)?.getAttribute('aria-pressed')).toBe('false')
    expect(findButton('摄像头镜像', second.container)?.getAttribute('aria-pressed')).toBe('true')
    second.unmount()
  })

  it('mirrors the camera independently of the teacher in the preview and recorded canvas', async () => {
    const rig = mockCameraRig()
    localStorage.setItem(CAMERA_MIRROR_STORAGE_KEY, 'false')
    useLessonStore.getState().setMirror(true)
    let frame: FrameRequestCallback | null = null
    const previousRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback
      return 1
    }) as typeof requestAnimationFrame
    const props = {
      open: true, onClose: () => {}, src: '/video/abc',
      segment: seg(3, 8, 12), segmentIndex: 3, mirror: true, videoName: 'lesson',
    }
    const { container, teacherVideoRef, rerender, unmount } = mount(props)
    await flush()
    const camera = container.querySelector('[data-testid="compare-panel"] video') as HTMLVideoElement
    for (const video of [teacherVideoRef.current!, camera]) {
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
    }
    const paint = (timestamp: number) => {
      ctxStub.scale.mockClear()
      act(() => frame?.(timestamp))
      return ctxStub.scale.mock.calls.length
    }
    expect(paint(0)).toBe(1) // teacher only
    expect(findButton('摄像头镜像', container)!.getAttribute('aria-pressed')).toBe('false')
    rerender({ ...props, mirror: false })
    expect(paint(34)).toBe(0)
    act(() => findButton('摄像头镜像', container)!.click())
    expect(paint(68)).toBe(1) // camera only
    expect(useLessonStore.getState().mirror).toBe(true)
    expect(localStorage.getItem(CAMERA_MIRROR_STORAGE_KEY)).toBe('true')
    expect(rig.getUserMedia).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="compare-canvas"]')?.getAttribute('style')).not.toContain('transform')

    await act(async () => findButton('开始录制', container)!.click())
    await flush()
    expect(paint(102)).toBe(1)
    expect(findButton('老师镜像', container)?.disabled).toBe(true)
    expect(findButton('摄像头镜像', container)?.disabled).toBe(true)
    expect(container.querySelector('[data-testid="recording-mirror-status"]')?.textContent).toBe(
      '本次录制：老师镜像 关 · 摄像头镜像 开（已锁定）',
    )

    // The page-level teacher mirror may still change underneath the compare
    // panel, but an in-progress recording must keep the direction frozen at
    // the instant MediaRecorder started.
    rerender({ ...props, mirror: true })
    expect(findButton('老师镜像', container)?.getAttribute('aria-pressed')).toBe('false')
    expect(paint(136)).toBe(1)
    expect(container.querySelector('[data-testid="recording-mirror-status"]')?.textContent).toBe(
      '本次录制：老师镜像 关 · 摄像头镜像 开（已锁定）',
    )
    await act(async () => findButton('停止录制', container)!.click())
    await flush()
    expect(container.textContent).toContain('老师镜像未开启 · 摄像头镜像已开启')
    unmount()
    globalThis.requestAnimationFrame = previousRaf
  })

  it('ticks the 录制中 elapsed badge while recording and clears it on stop', async () => {
    mockCamera(true)
    const { container } = mount({
      open: true,
      onClose: () => {},
      src: '/video/abc',
      segment: seg(3, 8, 12),
      segmentIndex: 3,
      mirror: true,
      videoName: 'my lesson',
    })
    await flush()

    await act(async () => {
      findButton('开始录制', container)!.click()
    })
    await flush()

    const elapsedOf = (): number => {
      const m = /录制中 · (\d+\.\d)s/.exec(container.textContent ?? '')
      expect(m, 'recording badge should be on screen').not.toBeNull()
      return parseFloat(m![1])
    }
    // Capture the initial reading instead of requiring an exact wall-clock
    // value: a busy full-suite run may let one or more 200 ms ticks fire first.
    const initialElapsed = elapsedOf()
    expect(initialElapsed).toBeLessThan(1)

    // ...and advances on its own. The interval ticks every 200ms, so a 250ms
    // window is enough to see it move. (Regression guard: `timerRef` used to be
    // cleared but never *set*, so the badge was frozen at 0.0s forever — which
    // now matters much more since recordings run for minutes, not one bar.)
    const clearSpy = vi.spyOn(window, 'clearInterval')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250))
    })
    expect(elapsedOf()).toBeGreaterThan(initialElapsed)

    // Stopping tears the interval down so it cannot leak past the recording.
    await act(async () => {
      findButton('停止录制', container)!.click()
    })
    await flush()
    expect(clearSpy).toHaveBeenCalled()
    clearSpy.mockRestore()
    expect(container.textContent).not.toContain('录制中')
  })
})
