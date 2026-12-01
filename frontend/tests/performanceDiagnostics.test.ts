import { afterEach, describe, expect, it, vi } from 'vitest'
import { Stage0ADiagnostics } from '../src/perf/performanceDiagnostics'

const originalUrl = window.location.href

afterEach(() => {
  window.history.replaceState({}, '', originalUrl)
  delete window.__DANCE_STAGE0A__
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Stage 0A diagnostic gate and raw capture', () => {
  it('is inert unless the explicit perf query flag is present', () => {
    window.history.replaceState({}, '', '/lesson/test')
    const diagnostics = new Stage0ADiagnostics()

    expect(diagnostics.enabled).toBe(false)
    expect(window.__DANCE_STAGE0A__).toBeUndefined()
    expect(() => diagnostics.startSession('normal-playback')).toThrow(
      'require ?perf=1',
    )
  })

  it('captures seek-to-visible samples and strips stable camera identifiers', () => {
    window.history.replaceState({}, '', '/lesson/test?perf=1')
    const diagnostics = new Stage0ADiagnostics()
    const video = document.createElement('video')
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true })
    Object.defineProperty(video, 'videoWidth', { value: 1920 })
    Object.defineProperty(video, 'videoHeight', { value: 1080 })
    video.playbackRate = 1

    diagnostics.updateContext({
      testVideo: {
        taskId: 'fixture',
        videoIdentity: 'fixture',
        durationSeconds: 60,
        sourceUrl: '/api/v1/video/fixture',
      },
      effectiveBeatTimesSeconds: [0, 0.5, 1, 1.5, 2],
      camera: {
        selectedDeviceId: 'explicit',
        selectedLabel: 'Fixture camera',
        requested: {
          width: { ideal: 960 },
          deviceId: { exact: 'raw-device-id' },
        },
        actual: {
          width: 960,
          height: 540,
          frameRate: 30,
          deviceId: 'raw-device-id',
          groupId: 'raw-group-id',
        },
      },
    })
    const detach = diagnostics.attachTeacherVideo(video)
    diagnostics.startSession('repeated-beat-seek', 'fixture')

    video.dispatchEvent(new Event('timeupdate'))
    diagnostics.markSeekIntent('user-or-navigation', 0, 2)
    video.currentTime = 2
    video.dispatchEvent(new Event('seeking'))
    video.dispatchEvent(new Event('seeked'))
    video.dispatchEvent(new Event('timeupdate'))

    const result = diagnostics.stopSession()
    detach()

    expect(result?.raw.teacherFrames).toHaveLength(2)
    expect(result?.raw.seeks).toHaveLength(1)
    expect(result?.raw.seeks[0].seekedAtMs).not.toBeNull()
    expect(result?.raw.seeks[0].visibleAtMs).not.toBeNull()
    expect(result?.raw.seeks[0].visibleMethod).toBe('timeupdate')
    expect(result?.raw.camera.selectedDeviceId).toBe('explicit')
    expect(result?.raw.camera.selectedLabel).toBe('external-camera')
    expect(result?.raw.camera.requested?.deviceId).toBeUndefined()
    expect(result?.raw.camera.actual?.deviceId).toBeUndefined()
    expect(result?.raw.camera.actual?.groupId).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('raw-device-id')
    expect(JSON.stringify(result)).not.toContain('raw-group-id')
    expect(JSON.stringify(result)).not.toContain('Fixture camera')
  })

  it('measures double-time metronome clicks against their explicit midpoint target', () => {
    window.history.replaceState({}, '', '/lesson/test?perf=1')
    const diagnostics = new Stage0ADiagnostics()
    const video = document.createElement('video')
    Object.defineProperty(video, 'currentTime', { value: 1.26, writable: true })
    video.playbackRate = 1
    const detach = diagnostics.attachTeacherVideo(video)
    diagnostics.updateContext({ effectiveBeatTimesSeconds: [1, 1.5] })
    diagnostics.startSession('voice-metronome')

    diagnostics.markAudioCue(
      'metronome',
      1,
      {
        currentTime: 2,
        baseLatency: 0.01,
        state: 'running',
      } as AudioContext,
      1.25,
    )

    const result = diagnostics.stopSession()
    detach()
    expect(result?.raw.audioCues[0]).toMatchObject({
      targetKind: 'beat-midpoint',
      targetTeacherTimeSeconds: 1.25,
    })
    expect(result?.raw.audioCues[0].teacherToTargetDeltaMs).toBeCloseTo(10)
  })

  it('does not let a no-op seek claim a later direct seek', () => {
    window.history.replaceState({}, '', '/lesson/test?perf=1')
    const diagnostics = new Stage0ADiagnostics()
    const video = document.createElement('video')
    Object.defineProperty(video, 'currentTime', { value: 2, writable: true })
    video.playbackRate = 1
    const detach = diagnostics.attachTeacherVideo(video)
    diagnostics.startSession('repeated-beat-seek')

    expect(diagnostics.markSeekIntent('user-or-navigation', 2, 2)).toBe(-1)
    video.currentTime = 4
    video.dispatchEvent(new Event('seeking'))
    video.dispatchEvent(new Event('seeked'))
    video.dispatchEvent(new Event('timeupdate'))

    const result = diagnostics.stopSession()
    detach()
    expect(result?.raw.seeks).toHaveLength(1)
    expect(result?.raw.seeks[0].fromTimeSeconds).toBe(2)
    expect(result?.raw.seeks[0].requestedTimeSeconds).toBe(4)
    expect(result?.raw.seeks[0].visibleMediaTimeSeconds).toBe(4)
  })

  it('keeps canvas gaps inside comparison-phase epochs', () => {
    window.history.replaceState({}, '', '/lesson/test?perf=1')
    const diagnostics = new Stage0ADiagnostics()
    diagnostics.startSession('repeated-recordings')

    diagnostics.setComparisonPhase('recording')
    diagnostics.markCanvasPaint(0, 1, 0, 0, 'recording')
    diagnostics.markCanvasPaint(33, 1, 0.033, 0.033, 'recording')
    diagnostics.setComparisonPhase('review')
    diagnostics.setComparisonPhase('recording')
    diagnostics.markCanvasPaint(5_000, 1, 5, 5, 'recording')
    diagnostics.markCanvasPaint(5_034, 1, 5.034, 5.034, 'recording')

    const result = diagnostics.stopSession()
    expect(result?.raw.canvasPaints.map((sample) => sample.epoch)).toEqual([
      1, 1, 3, 3,
    ])
    expect(result?.summary.canvas).toMatchObject({
      gapCount: 2,
      maxMs: 34,
      over250MsCount: 0,
    })
  })

  it('keeps late recorder callbacks and save bound to their originating run', async () => {
    window.history.replaceState({}, '', '/lesson/test?perf=1')
    let resolveEnvironment!: (response: Response) => void
    const environmentResponse = new Promise<Response>((resolve) => {
      resolveEnvironment = resolve
    })
    const postedPayloads: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/v1/diagnostics/environment')) {
        return environmentResponse
      }
      if (String(input).endsWith('/api/v1/diagnostics/results')) {
        postedPayloads.push(JSON.parse(String(init?.body)))
        return Promise.resolve({
          ok: true,
          json: async () => ({ path: 'saved.json' }),
        } as Response)
      }
      throw new Error(`Unexpected request: ${String(input)}`)
    }))

    const originalCreateObjectUrl = URL.createObjectURL
    const originalRevokeObjectUrl = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:stage0a-test'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    })
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(
      ((tagName: string, options?: ElementCreationOptions) => {
        const element = createElement(tagName, options)
        if (tagName.toLowerCase() === 'video') {
          Object.defineProperty(element, 'duration', {
            configurable: true,
            value: 1.25,
          })
          queueMicrotask(() => {
            ;(element as HTMLVideoElement).onloadedmetadata?.(new Event('loadedmetadata'))
          })
        }
        return element
      }) as typeof document.createElement,
    )

    try {
      const diagnostics = new Stage0ADiagnostics()
      resolveEnvironment({
        ok: true,
        json: async () => ({
          appVersion: '1.3.1',
          gitCommit: 'abc123',
          baselineCommit: 'abc123',
          gitDirty: false,
          hostMachine: 'test',
          hostCpu: 'test',
          hostOs: 'test',
          serverPlatform: 'test',
          pythonVersion: 'test',
        }),
      } as Response)
      await Promise.resolve()
      await Promise.resolve()

      const first = diagnostics.startSession('comparison-recording')
      const recordingId = diagnostics.beginRecordingAttempt(1, 3)
      diagnostics.markRecordingCreated(recordingId, 'video/webm')
      diagnostics.markRecordingStarted(recordingId)
      diagnostics.markRecordingStopRequested(recordingId)
      diagnostics.stopSession()

      const savePromise = diagnostics.saveExport()
      const second = diagnostics.startSession('normal-playback')
      window.setTimeout(() => {
        diagnostics.markRecordingChunk(recordingId, 512)
        diagnostics.markRecordingStopped(
          recordingId,
          new Blob(['recording'], { type: 'video/webm' }),
        )
      }, 0)

      await expect(savePromise).resolves.toBe('saved.json')
      expect(diagnostics.status()).toMatchObject({
        active: true,
        sessionId: second.sessionId,
      })
      expect(postedPayloads).toHaveLength(1)
      const saved = postedPayloads[0] as {
        raw: { sessionId: string; recordings: Array<Record<string, unknown>> }
      }
      expect(saved.raw.sessionId).toBe(first.sessionId)
      expect(saved.raw.recordings[0]).toMatchObject({
        id: recordingId,
        chunkCount: 1,
        chunkBytes: 512,
        blobBytes: 9,
        blobDurationSeconds: 1.25,
      })
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectUrl,
      })
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: originalRevokeObjectUrl,
      })
    }
  })
})
