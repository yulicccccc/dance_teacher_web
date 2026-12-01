import { summarizeSession } from './perfStats'
import type {
  CameraSnapshot,
  ClientEnvironment,
  ComparisonPhase,
  LifecycleSample,
  PerformanceScenario,
  PracticeSnapshot,
  RecordingCleanupSample,
  RecordingReferenceSnapshot,
  RecordingSample,
  SeekSample,
  ServerEnvironment,
  Stage0AExport,
  Stage0ARawSession,
  TestVideoSnapshot,
  TimelineSample,
} from './perfTypes'

const COLLECTION_LIMIT = 120_000
const DIAGNOSTICS_QUERY_KEY = 'perf'
const DIAGNOSTICS_QUERY_VALUE = '1'

type FrameMetadata = {
  mediaTime: number
  presentedFrames?: number
  expectedDisplayTime?: number
  processingDuration?: number
  width?: number
  height?: number
}

type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: FrameMetadata) => void,
  ) => number
  cancelVideoFrameCallback?: (handle: number) => void
  getVideoPlaybackQuality?: () => {
    totalVideoFrames: number
    droppedVideoFrames: number
  }
}

interface DiagnosticContextUpdate {
  testVideo?: Partial<TestVideoSnapshot>
  practice?: Partial<PracticeSnapshot>
  effectiveBeatTimesSeconds?: number[]
  camera?: Partial<CameraSnapshot>
}

interface PendingSeek {
  sample: SeekSample
  sawSeeking: boolean
}

interface RecordingOrigin {
  sessionId: string
  sample: RecordingSample
  completion: Promise<void>
  resolveCompletion: () => void
}

interface DebugWindowApi {
  enabled: true
  start: (scenario?: PerformanceScenario, notes?: string) => Stage0ARawSession
  stop: () => Stage0AExport | null
  status: () => {
    active: boolean
    sessionId: string | null
    scenario: PerformanceScenario | null
    sampleCounts: Record<string, number>
  }
  export: () => Stage0AExport | null
  download: () => Promise<boolean>
  save: () => Promise<string | null>
}

declare global {
  interface Window {
    __DANCE_STAGE0A__?: DebugWindowApi
  }
}

function diagnosticsFlagEnabled(): boolean {
  if (typeof window === 'undefined') return false
  return (
    new URLSearchParams(window.location.search).get(DIAGNOSTICS_QUERY_KEY) ===
    DIAGNOSTICS_QUERY_VALUE
  )
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function safeNumber(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) ? value : null
}

function browserIdentity(userAgent: string): { name: string; version: string } {
  const candidates: Array<[string, RegExp]> = [
    ['Edge', /Edg\/(\d+(?:\.\d+)*)/],
    ['Chrome iOS', /CriOS\/(\d+(?:\.\d+)*)/],
    ['Chrome', /Chrome\/(\d+(?:\.\d+)*)/],
    ['Firefox iOS', /FxiOS\/(\d+(?:\.\d+)*)/],
    ['Firefox', /Firefox\/(\d+(?:\.\d+)*)/],
    ['Safari', /Version\/(\d+(?:\.\d+)*).*Safari/],
  ]
  for (const [name, pattern] of candidates) {
    const match = userAgent.match(pattern)
    if (match) return { name, version: match[1] }
  }
  return { name: 'Unknown', version: 'Unknown' }
}

function clientEnvironment(): ClientEnvironment {
  const userAgent = navigator.userAgent
  const browser = browserIdentity(userAgent)
  const nav = navigator as Navigator & { deviceMemory?: number }
  return {
    userAgent,
    browserName: browser.name,
    browserVersion: browser.version,
    platform: navigator.platform,
    language: navigator.language,
    hardwareConcurrency: safeNumber(navigator.hardwareConcurrency),
    deviceMemoryGiB: safeNumber(nav.deviceMemory),
    screen: {
      width: window.screen.width,
      height: window.screen.height,
      devicePixelRatio: window.devicePixelRatio,
    },
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
    },
  }
}

function defaultPractice(): PracticeSnapshot {
  return {
    playbackRate: 1,
    playing: false,
    comparisonOpen: false,
    comparisonPhase: 'closed',
    recording: false,
    voiceEnabled: false,
    metronomeEnabled: false,
    metronomeRate: 'normal',
    loopEnabled: false,
    loopMode: 'single',
    currentSegment: 1,
  }
}

function defaultTestVideo(): TestVideoSnapshot {
  return {
    taskId: '',
    videoIdentity: '',
    durationSeconds: 0,
    sourceUrl: '',
  }
}

function defaultCamera(): CameraSnapshot {
  return {
    selectedDeviceId: 'unknown',
    selectedLabel: '',
    requested: null,
    actual: null,
  }
}

function cameraLabelCategory(label: string): string {
  const normalized = label.trim().toLowerCase()
  if (!normalized) return 'unknown-camera'
  if (
    normalized === 'continuity-camera' ||
    ['iphone', 'continuity', 'desk view'].some((marker) =>
      normalized.includes(marker),
    )
  ) {
    return 'continuity-camera'
  }
  if (
    normalized === 'built-in-camera' ||
    ['facetime', 'built-in', 'builtin', 'macbook', 'integrated'].some((marker) =>
      normalized.includes(marker),
    )
  ) {
    return 'built-in-camera'
  }
  if (normalized === 'system-default-camera') return normalized
  return 'external-camera'
}

function sanitizedCameraSnapshot(camera: CameraSnapshot): CameraSnapshot {
  const requested = camera.requested
    ? ({ ...camera.requested, deviceId: undefined } as MediaTrackConstraints)
    : null
  const actual = camera.actual ? { ...camera.actual } : null
  if (actual) {
    delete actual.deviceId
    delete actual.groupId
  }
  return {
    ...camera,
    selectedLabel: cameraLabelCategory(camera.selectedLabel),
    requested,
    actual,
  }
}

function capability(name: keyof HTMLCanvasElement): boolean {
  return typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype[name] === 'function'
}

function buildCapabilities() {
  const prototype =
    typeof HTMLVideoElement === 'undefined'
      ? undefined
      : (HTMLVideoElement.prototype as FrameVideo)
  return {
    requestVideoFrameCallback:
      typeof prototype?.requestVideoFrameCallback === 'function',
    playbackQuality: typeof prototype?.getVideoPlaybackQuality === 'function',
    longTaskObserver:
      typeof PerformanceObserver !== 'undefined' &&
      (PerformanceObserver.supportedEntryTypes?.includes('longtask') ?? false),
    cameraFrameCallback:
      typeof prototype?.requestVideoFrameCallback === 'function',
    mediaRecorder: typeof MediaRecorder !== 'undefined',
    canvasCaptureStream: capability('captureStream'),
  }
}

function isoFilePart(value: string): string {
  return value.replace(/[:.]/g, '-').replace(/[^a-zA-Z0-9_-]/g, '')
}

function closestBeat(beats: number[], time: number): number | null {
  if (beats.length === 0 || !Number.isFinite(time)) return null
  let closest = beats[0]
  let distance = Math.abs(time - closest)
  for (let index = 1; index < beats.length; index += 1) {
    const nextDistance = Math.abs(time - beats[index])
    if (nextDistance < distance) {
      closest = beats[index]
      distance = nextDistance
    }
  }
  return closest
}

function recordingDuration(blob: Blob): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob)
    const video = document.createElement('video')
    let settled = false
    const finish = (value: number | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
      video.load()
      resolve(value)
    }
    const timeout = window.setTimeout(() => finish(null), 10_000)
    video.preload = 'metadata'
    video.onloadedmetadata = () =>
      finish(Number.isFinite(video.duration) ? video.duration : null)
    video.onerror = () => finish(null)
    video.src = url
  })
}

export class Stage0ADiagnostics {
  readonly enabled = diagnosticsFlagEnabled()

  private currentPractice = defaultPractice()
  private currentVideo = defaultTestVideo()
  private currentCamera = defaultCamera()
  private currentBeatTimes: number[] = []
  private active: Stage0ARawSession | null = null
  private lastExport: Stage0AExport | null = null
  private teacherVideo: FrameVideo | null = null
  private teacherCleanup: (() => void) | null = null
  private cameraVideo: FrameVideo | null = null
  private cameraCleanup: (() => void) | null = null
  private audioContext: AudioContext | null = null
  private audioContextCleanup: (() => void) | null = null
  private teacherEpoch = 0
  private cameraEpoch = 0
  private canvasEpoch = 0
  private lastTeacherMediaTime = 0
  private pendingSeek: PendingSeek | null = null
  private pendingSeekTimeout: number | null = null
  private nextSeekId = 1
  private nextRecordingId = 1
  private recordingOrigins = new Map<number, RecordingOrigin>()
  private longTaskObserver: PerformanceObserver | null = null
  private serverEnvironment: ServerEnvironment | null = null
  private serverEnvironmentPromise: Promise<ServerEnvironment | null> | null = null
  private pendingRecordingMetadata = new Map<string, Set<Promise<void>>>()

  constructor() {
    if (!this.enabled || typeof window === 'undefined') return
    window.__DANCE_STAGE0A__ = {
      enabled: true,
      start: (scenario = 'custom', notes = '') => this.startSession(scenario, notes),
      stop: () => this.stopSession(),
      status: () => this.status(),
      export: () => this.getExport(),
      download: () => this.downloadExport(),
      save: () => this.saveExport(),
    }
    // Start the reproducibility metadata request as soon as the explicitly
    // enabled diagnostics runtime is constructed. Export/save also await this
    // promise, so even a very short first run cannot be frozen with server=null.
    void this.loadServerEnvironment()
  }

  updateContext(update: DiagnosticContextUpdate): void {
    if (!this.enabled) return
    if (update.testVideo) {
      this.currentVideo = { ...this.currentVideo, ...update.testVideo }
    }
    if (update.practice) {
      this.currentPractice = { ...this.currentPractice, ...update.practice }
    }
    if (update.effectiveBeatTimesSeconds) {
      this.currentBeatTimes = update.effectiveBeatTimesSeconds.filter(Number.isFinite)
    }
    if (update.camera) {
      this.currentCamera = sanitizedCameraSnapshot({
        ...this.currentCamera,
        ...update.camera,
        selectedDeviceId: update.camera.selectedDeviceId ?? this.currentCamera.selectedDeviceId,
      })
      if (this.active) this.active.camera = clone(this.currentCamera)
    }
  }

  setComparisonPhase(phase: ComparisonPhase): void {
    if (!this.enabled) return
    if (this.currentPractice.comparisonPhase !== phase) this.canvasEpoch += 1
    this.currentPractice = {
      ...this.currentPractice,
      comparisonOpen: phase !== 'closed',
      comparisonPhase: phase,
      recording: phase === 'recording',
    }
  }

  attachAudioContext(audioContext: AudioContext): void {
    if (!this.enabled || this.audioContext === audioContext) return
    this.audioContextCleanup?.()
    this.audioContext = audioContext
    const onStateChange = () => {
      this.lifecycle('audio-context', 'statechange', this.teacherVideo?.currentTime, {
        state: audioContext.state,
      })
    }
    audioContext.addEventListener?.('statechange', onStateChange)
    this.audioContextCleanup = () => {
      audioContext.removeEventListener?.('statechange', onStateChange)
      if (this.audioContext === audioContext) this.audioContext = null
      this.audioContextCleanup = null
    }
  }

  attachTeacherVideo(video: HTMLVideoElement | null): () => void {
    if (!this.enabled || !video) return () => undefined
    if (this.teacherVideo === video && this.teacherCleanup) return this.teacherCleanup
    this.teacherCleanup?.()
    this.teacherVideo = video as FrameVideo
    this.lastTeacherMediaTime = video.currentTime
    let frameHandle: number | null = null

    const bumpEpoch = (event: Event) => {
      this.teacherEpoch += 1
      this.lifecycle('teacher', event.type, video.currentTime, {
        paused: video.paused,
        seeking: video.seeking,
        playbackRate: video.playbackRate,
      })
    }
    const onSeeking = () => {
      bumpEpoch(new Event('seeking'))
      if (!this.active) return
      if (
        this.pendingSeek &&
        Math.abs(
          video.currentTime - this.pendingSeek.sample.requestedTimeSeconds,
        ) > 0.1
      ) {
        // A previous no-event/no-op request must never claim an unrelated
        // native/direct seek. Keep its raw sample unresolved, clear only the
        // pending association, and start a truthful sample for this seek.
        this.clearPendingSeekAssociation()
      }
      if (!this.pendingSeek) {
        this.beginSeek(
          'user-or-navigation',
          this.lastTeacherMediaTime,
          video.currentTime,
        )
      }
      if (this.pendingSeek) this.pendingSeek.sawSeeking = true
    }
    const onSeeked = () => {
      bumpEpoch(new Event('seeked'))
      if (this.pendingSeek) this.pendingSeek.sample.seekedAtMs = performance.now()
    }
    const onVisibility = () => {
      this.teacherEpoch += 1
      this.lifecycle('page', 'visibilitychange', video.currentTime, {
        visibilityState: document.visibilityState,
      })
    }
    const discontinuityEvents = [
      'play',
      'pause',
      'ratechange',
      'ended',
      'emptied',
      'loadedmetadata',
    ] as const
    const stallEvents = ['waiting', 'stalled'] as const
    const recordStall = (event: Event) => {
      // A decode/camera stall is itself a performance signal. Keep the same
      // epoch so the next decoded-frame gap includes the freeze duration.
      this.lifecycle('teacher', event.type, video.currentTime, {
        paused: video.paused,
        seeking: video.seeking,
        playbackRate: video.playbackRate,
      })
    }
    for (const eventName of discontinuityEvents) {
      video.addEventListener(eventName, bumpEpoch)
    }
    for (const eventName of stallEvents) video.addEventListener(eventName, recordStall)
    video.addEventListener('seeking', onSeeking)
    video.addEventListener('seeked', onSeeked)
    document.addEventListener('visibilitychange', onVisibility)

    const pushFallbackFrame = () => {
      if (typeof this.teacherVideo?.requestVideoFrameCallback === 'function') return
      this.pushTeacherFrame(performance.now(), {
        mediaTime: video.currentTime,
        width: video.videoWidth,
        height: video.videoHeight,
      }, 'timeupdate')
    }
    video.addEventListener('timeupdate', pushFallbackFrame)

    const tick = (now: number, metadata: FrameMetadata) => {
      this.pushTeacherFrame(now, metadata, 'requestVideoFrameCallback')
      frameHandle = this.teacherVideo?.requestVideoFrameCallback?.(tick) ?? null
    }
    frameHandle = this.teacherVideo.requestVideoFrameCallback?.(tick) ?? null

    const cleanup = () => {
      if (frameHandle !== null) this.teacherVideo?.cancelVideoFrameCallback?.(frameHandle)
      for (const eventName of discontinuityEvents) {
        video.removeEventListener(eventName, bumpEpoch)
      }
      for (const eventName of stallEvents) {
        video.removeEventListener(eventName, recordStall)
      }
      video.removeEventListener('seeking', onSeeking)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('timeupdate', pushFallbackFrame)
      document.removeEventListener('visibilitychange', onVisibility)
      if (this.teacherVideo === video) this.teacherVideo = null
      if (this.teacherCleanup === cleanup) this.teacherCleanup = null
    }
    this.teacherCleanup = cleanup
    return cleanup
  }

  attachCameraVideo(video: HTMLVideoElement | null): () => void {
    if (!this.enabled || !video) return () => undefined
    if (this.cameraVideo === video && this.cameraCleanup) return this.cameraCleanup
    this.cameraCleanup?.()
    this.cameraVideo = video as FrameVideo
    let frameHandle: number | null = null
    const lifecycleEvents = ['play', 'pause', 'emptied'] as const
    const stallEvents = ['waiting', 'stalled'] as const
    const onLifecycle = (event: Event) => {
      this.cameraEpoch += 1
      this.lifecycle('camera', event.type, video.currentTime)
    }
    for (const eventName of lifecycleEvents) video.addEventListener(eventName, onLifecycle)
    const onStall = (event: Event) => {
      this.lifecycle('camera', event.type, video.currentTime)
    }
    for (const eventName of stallEvents) video.addEventListener(eventName, onStall)
    const pushFallback = () => {
      if (typeof this.cameraVideo?.requestVideoFrameCallback === 'function') return
      this.pushCameraFrame(performance.now(), {
        mediaTime: video.currentTime,
        width: video.videoWidth,
        height: video.videoHeight,
      })
    }
    video.addEventListener('timeupdate', pushFallback)
    const tick = (now: number, metadata: FrameMetadata) => {
      this.pushCameraFrame(now, metadata)
      frameHandle = this.cameraVideo?.requestVideoFrameCallback?.(tick) ?? null
    }
    frameHandle = this.cameraVideo.requestVideoFrameCallback?.(tick) ?? null
    const cleanup = () => {
      if (frameHandle !== null) this.cameraVideo?.cancelVideoFrameCallback?.(frameHandle)
      for (const eventName of lifecycleEvents) video.removeEventListener(eventName, onLifecycle)
      for (const eventName of stallEvents) video.removeEventListener(eventName, onStall)
      video.removeEventListener('timeupdate', pushFallback)
      if (this.cameraVideo === video) this.cameraVideo = null
      if (this.cameraCleanup === cleanup) this.cameraCleanup = null
    }
    this.cameraCleanup = cleanup
    return cleanup
  }

  markCanvasPaint(
    wallTimeMs: number,
    drawDurationMs: number,
    teacherTimeSeconds: number,
    cameraTimeSeconds: number | null,
    phase: ComparisonPhase,
  ): void {
    const raw = this.active
    if (!raw) return
    this.push(raw.canvasPaints, {
      wallTimeMs,
      drawDurationMs,
      teacherTimeSeconds,
      cameraTimeSeconds,
      phase,
      epoch: this.canvasEpoch,
    }, 'canvas paint sample cap reached')
  }

  markSeekIntent(
    kind: SeekSample['kind'],
    fromTimeSeconds: number,
    requestedTimeSeconds: number,
  ): number {
    if (!this.active) return -1
    if (Math.abs(requestedTimeSeconds - fromTimeSeconds) <= 0.0005) {
      this.lifecycle('teacher', 'seek-noop', fromTimeSeconds, {
        kind,
        requestedTimeSeconds,
      })
      return -1
    }
    return this.beginSeek(kind, fromTimeSeconds, requestedTimeSeconds).sample.id
  }

  markLoopSeek(
    kind: Exclude<SeekSample['kind'], 'user-or-navigation'>,
    expectedBoundarySeconds: number,
    observedBeforeSeekSeconds: number,
    requestedLandingSeconds: number,
  ): void {
    const raw = this.active
    if (!raw) return
    const seekId = this.markSeekIntent(
      kind,
      observedBeforeSeekSeconds,
      requestedLandingSeconds,
    )
    this.push(raw.loopSeams, {
      seekId,
      mode: kind,
      expectedBoundarySeconds,
      observedBeforeSeekSeconds,
      requestedLandingSeconds,
      triggerErrorMs: (observedBeforeSeekSeconds - expectedBoundarySeconds) * 1000,
    }, 'loop seam sample cap reached')
  }

  markAudioCue(
    kind: 'count-voice' | 'metronome',
    beat: number,
    audioContext: AudioContext,
    explicitTargetTeacherTimeSeconds?: number,
  ): void {
    const raw = this.active
    if (!raw) return
    const teacherTime = this.teacherVideo?.currentTime
    const nearestBeat = teacherTime === undefined
      ? null
      : closestBeat(raw.effectiveBeatTimesSeconds, teacherTime)
    const hasExplicitTarget = Number.isFinite(explicitTargetTeacherTimeSeconds)
    const target = hasExplicitTarget
      ? (explicitTargetTeacherTimeSeconds as number)
      : nearestBeat
    const audioContextWithOutput = audioContext as AudioContext & {
      outputLatency?: number
    }
    this.push(raw.audioCues, {
      kind,
      beat,
      wallTimeMs: performance.now(),
      audioContextTimeSeconds: audioContext.currentTime,
      audioContextState: audioContext.state,
      teacherTimeSeconds: teacherTime ?? null,
      targetKind: hasExplicitTarget
        ? 'beat-midpoint'
        : target === null
          ? 'unavailable'
          : 'beat-boundary',
      targetTeacherTimeSeconds: target,
      teacherToTargetDeltaMs:
        teacherTime !== undefined && target !== null
          ? (teacherTime - target) * 1000
          : null,
      baseLatencySeconds: safeNumber(audioContext.baseLatency),
      outputLatencySeconds: safeNumber(audioContextWithOutput.outputLatency),
    }, 'audio cue sample cap reached')
  }

  beginRecordingAttempt(playbackRate: number, teacherTime: number | null): number {
    const raw = this.active
    if (!raw) return -1
    const id = this.nextRecordingId++
    const sample: RecordingSample = {
      id,
      attemptAtMs: performance.now(),
      createdAtMs: null,
      startedAtMs: null,
      stopRequestedAtMs: null,
      stoppedAtMs: null,
      teacherTimeAtStartSeconds: teacherTime,
      teacherTimeAtStopSeconds: null,
      playbackRate,
      mimeType: null,
      chunkCount: 0,
      zeroByteChunkCount: 0,
      chunkBytes: 0,
      blobBytes: null,
      blobDurationSeconds: null,
      error: null,
      resourcesBefore: null,
      cleanup: null,
    }
    this.push(raw.recordings, sample, 'recording sample cap reached')
    if (raw.recordings.includes(sample)) {
      let resolveCompletion: () => void = () => undefined
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve
      })
      this.recordingOrigins.set(id, {
        sessionId: raw.sessionId,
        sample,
        completion,
        resolveCompletion,
      })
    }
    return id
  }

  markRecordingCreated(id: number, mimeType: string): void {
    const recording = this.recording(id)
    if (!recording) return
    recording.createdAtMs = performance.now()
    recording.mimeType = mimeType
  }

  markRecordingStarted(id: number): void {
    const recording = this.recording(id)
    if (!recording) return
    recording.startedAtMs = performance.now()
    recording.teacherTimeAtStartSeconds = this.teacherVideo?.currentTime ?? null
    this.recordingLifecycle(
      id,
      'start',
      recording.teacherTimeAtStartSeconds ?? undefined,
    )
  }

  markRecordingChunk(id: number, bytes: number): void {
    const recording = this.recording(id)
    if (!recording) return
    recording.chunkCount += 1
    recording.chunkBytes += bytes
    if (bytes === 0) recording.zeroByteChunkCount += 1
  }

  markRecordingStopRequested(id: number): void {
    const recording = this.recording(id)
    if (!recording || recording.stopRequestedAtMs !== null) return
    recording.stopRequestedAtMs = performance.now()
    this.recordingLifecycle(
      id,
      'stop-requested',
      this.teacherVideo?.currentTime,
    )
  }

  markRecordingError(id: number, error: unknown): void {
    const recording = this.recording(id)
    if (!recording) return
    recording.error = error instanceof Error ? error.message : String(error)
    this.recordingLifecycle(id, 'error', undefined, { message: recording.error })
  }

  markRecordingStopped(id: number, blob: Blob): void {
    const origin = this.recordingOrigin(id)
    if (!origin) return
    const { sample: recording, sessionId } = origin
    recording.stoppedAtMs = performance.now()
    recording.teacherTimeAtStopSeconds = this.teacherVideo?.currentTime ?? null
    recording.blobBytes = blob.size
    recording.mimeType = blob.type || recording.mimeType
    this.recordingLifecycle(
      id,
      'stop',
      recording.teacherTimeAtStopSeconds ?? undefined,
      { blobBytes: blob.size },
    )
    const pending = recordingDuration(blob)
      .then((duration) => {
        const current = this.recording(id, true, sessionId)
        if (current) current.blobDurationSeconds = duration
        this.refreshLastExport(sessionId)
      })
      .finally(() => {
        origin.resolveCompletion()
        const sessionPromises = this.pendingRecordingMetadata.get(sessionId)
        sessionPromises?.delete(pending)
        if (sessionPromises?.size === 0) {
          this.pendingRecordingMetadata.delete(sessionId)
        }
      })
    const sessionPromises = this.pendingRecordingMetadata.get(sessionId) ?? new Set()
    sessionPromises.add(pending)
    this.pendingRecordingMetadata.set(sessionId, sessionPromises)
  }

  markRecordingCleanup(
    id: number,
    recorder: MediaRecorder | null,
    canvasStream: MediaStream | null,
    cameraStream: MediaStream | null,
    refs?: RecordingReferenceSnapshot,
  ): void {
    const recording = this.recording(id, true)
    if (!recording) return
    const cleanup: RecordingCleanupSample = {
      wallTimeMs: performance.now(),
      recorderState: recorder?.state ?? 'unavailable',
      canvasVideoTrackStates:
        canvasStream?.getVideoTracks().map((track) => track.readyState) ?? [],
      canvasAudioTrackStates:
        canvasStream?.getAudioTracks().map((track) => track.readyState) ?? [],
      cameraTrackStates:
        cameraStream?.getVideoTracks().map((track) => track.readyState) ?? [],
      rafActive: refs?.rafActive ?? null,
      timerActive: refs?.timerActive ?? null,
      recorderRefAttached: refs?.recorderRefAttached ?? null,
      audioMixCleanupRefAttached: refs?.audioMixCleanupRefAttached ?? null,
      objectUrlActive: refs?.objectUrlActive ?? null,
      componentRecordingFlag: refs?.componentRecordingFlag ?? null,
    }
    recording.cleanup = cleanup
    if (recording.error !== null && recording.stoppedAtMs === null) {
      this.recordingOrigin(id)?.resolveCompletion()
    }
  }

  markRecordingResourcesBefore(
    id: number,
    recorder: MediaRecorder | null,
    canvasStream: MediaStream | null,
    cameraStream: MediaStream | null,
    refs: RecordingReferenceSnapshot,
  ): void {
    const recording = this.recording(id)
    if (!recording) return
    recording.resourcesBefore = {
      wallTimeMs: performance.now(),
      recorderState: recorder?.state ?? 'unavailable',
      canvasVideoTrackStates:
        canvasStream?.getVideoTracks().map((track) => track.readyState) ?? [],
      canvasAudioTrackStates:
        canvasStream?.getAudioTracks().map((track) => track.readyState) ?? [],
      cameraTrackStates:
        cameraStream?.getVideoTracks().map((track) => track.readyState) ?? [],
      ...refs,
    }
  }

  lifecycle(
    source: LifecycleSample['source'],
    event: string,
    mediaTimeSeconds?: number,
    detail?: Record<string, unknown>,
  ): void {
    const raw = this.active
    if (!raw) return
    this.push(raw.lifecycle, {
      wallTimeMs: performance.now(),
      source,
      event,
      mediaTimeSeconds,
      detail,
    }, 'lifecycle sample cap reached')
  }

  startSession(scenario: PerformanceScenario, notes = ''): Stage0ARawSession {
    if (!this.enabled) throw new Error('Stage 0A diagnostics require ?perf=1')
    if (this.active) this.stopSession()
    const startedAtIso = new Date().toISOString()
    this.nextSeekId = 1
    this.canvasEpoch = 0
    this.clearPendingSeekAssociation()
    const capabilities = buildCapabilities()
    const limitations: string[] = [
      'Voice/metronome values measure scheduler time against teacher media, not acoustic speaker latency.',
      'Audio route changes are observable only through AudioContext state and user notes; browser device routing itself is not exposed.',
      'Missed/duplicate voice or metronome triggers are not measurable without an independent expected-trigger log.',
      'Recorded A/V drift requires offline ffprobe or an acoustic/visual sync fixture.',
    ]
    if (!capabilities.requestVideoFrameCallback) {
      limitations.push('requestVideoFrameCallback unavailable; teacher/camera sampling falls back to timeupdate and is not decoded-frame cadence.')
    }
    if (!capabilities.longTaskObserver) {
      limitations.push('Long Task API unavailable in this browser.')
    }
    this.active = {
      schemaVersion: 1,
      diagnosticsVersion: 'stage0a-v1',
      status: 'active',
      sessionId: `stage0a-${isoFilePart(startedAtIso)}-${Math.random().toString(36).slice(2, 8)}`,
      scenario,
      notes,
      startedAtIso,
      endedAtIso: null,
      startedAtPerformanceMs: performance.now(),
      endedAtPerformanceMs: null,
      environment: {
        client: clientEnvironment(),
        server: this.serverEnvironment ? clone(this.serverEnvironment) : null,
      },
      capabilities,
      testVideo: clone(this.currentVideo),
      practiceAtStart: clone(this.currentPractice),
      practiceAtEnd: null,
      camera: clone(this.currentCamera),
      effectiveBeatTimesSeconds: [...this.currentBeatTimes],
      teacherFrames: [],
      cameraFrames: [],
      canvasPaints: [],
      longTasks: [],
      seeks: [],
      loopSeams: [],
      recordings: [],
      audioCues: [],
      lifecycle: [],
      limitations,
    }
    this.startLongTaskObserver()
    void this.loadServerEnvironment()
    this.lifecycle('page', 'session-start', this.teacherVideo?.currentTime)
    if (this.audioContext) {
      this.lifecycle(
        'audio-context',
        'session-state',
        this.teacherVideo?.currentTime,
        { state: this.audioContext.state },
      )
    }
    return clone(this.active)
  }

  stopSession(): Stage0AExport | null {
    const raw = this.active
    if (!raw) return this.getExport()
    this.lifecycle('page', 'session-stop', this.teacherVideo?.currentTime)
    raw.practiceAtEnd = clone(this.currentPractice)
    raw.status = 'complete'
    raw.endedAtPerformanceMs = performance.now()
    raw.endedAtIso = new Date().toISOString()
    this.longTaskObserver?.disconnect()
    this.longTaskObserver = null
    this.clearPendingSeekAssociation()
    // Keep one canonical raw object internally. Late MediaRecorder callbacks
    // retain references to its recording samples, so stopping diagnostics does
    // not silently discard blob/chunk/error metadata that arrives afterward.
    this.lastExport = { raw, summary: summarizeSession(raw) }
    this.active = null
    return clone(this.lastExport)
  }

  getExport(): Stage0AExport | null {
    if (this.active) {
      const snapshot = clone(this.active)
      return { raw: snapshot, summary: summarizeSession(snapshot) }
    }
    if (!this.lastExport) return null
    const raw = this.lastExport.raw
    this.lastExport = { raw, summary: summarizeSession(raw) }
    return clone(this.lastExport)
  }

  status() {
    const raw = this.active
    return {
      active: !!raw,
      sessionId: raw?.sessionId ?? this.lastExport?.raw.sessionId ?? null,
      scenario: raw?.scenario ?? this.lastExport?.raw.scenario ?? null,
      sampleCounts: {
        teacherFrames: raw?.teacherFrames.length ?? 0,
        cameraFrames: raw?.cameraFrames.length ?? 0,
        canvasPaints: raw?.canvasPaints.length ?? 0,
        longTasks: raw?.longTasks.length ?? 0,
        seeks: raw?.seeks.length ?? 0,
        loopSeams: raw?.loopSeams.length ?? 0,
        recordings: raw?.recordings.length ?? 0,
        audioCues: raw?.audioCues.length ?? 0,
      },
    }
  }

  async downloadExport(): Promise<boolean> {
    // Capture the selected run before the first await. Starting another run
    // while environment/blob metadata settles must not retarget this action.
    const target = this.exportTargetRaw()
    const data = await this.settleExport(target)
    if (!data) return false
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${data.raw.sessionId}.json`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
    return true
  }

  async saveExport(): Promise<string | null> {
    const target = this.exportTargetRaw()
    const data = await this.settleExport(target)
    if (!data) return null
    const response = await fetch('/api/v1/diagnostics/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
    if (!response.ok) throw new Error(`Stage 0A save failed (${response.status})`)
    const result = (await response.json()) as { path?: string; filename?: string }
    return result.path ?? result.filename ?? data.raw.sessionId
  }

  private beginSeek(
    kind: SeekSample['kind'],
    fromTimeSeconds: number,
    requestedTimeSeconds: number,
  ): PendingSeek {
    const raw = this.active
    if (!raw) {
      throw new Error('Cannot begin a Stage 0A seek outside an active session')
    }
    this.clearPendingSeekAssociation()
    const pending: PendingSeek = {
      sample: {
        id: this.nextSeekId++,
        kind,
        startedAtMs: performance.now(),
        fromTimeSeconds,
        requestedTimeSeconds,
        seekedAtMs: null,
        visibleAtMs: null,
        visibleMediaTimeSeconds: null,
        visibleMethod: null,
      },
      sawSeeking: false,
    }
    this.push(raw.seeks, pending.sample, 'seek sample cap reached')
    this.pendingSeek = pending
    this.pendingSeekTimeout = window.setTimeout(() => {
      if (this.pendingSeek?.sample.id !== pending.sample.id) return
      this.lifecycle('teacher', 'seek-timeout', this.teacherVideo?.currentTime, {
        seekId: pending.sample.id,
        requestedTimeSeconds: pending.sample.requestedTimeSeconds,
      })
      this.clearPendingSeekAssociation()
    }, 3_000)
    return pending
  }

  private pushTeacherFrame(
    now: number,
    metadata: FrameMetadata,
    method: 'requestVideoFrameCallback' | 'timeupdate',
  ): void {
    const video = this.teacherVideo
    if (!video) return
    this.lastTeacherMediaTime = metadata.mediaTime
    const raw = this.active
    if (!raw) return
    const quality = video.getVideoPlaybackQuality?.()
    const sample: TimelineSample = {
      wallTimeMs: now,
      mediaTimeSeconds: metadata.mediaTime,
      playbackRate: video.playbackRate,
      epoch: this.teacherEpoch,
      presentedFrames: metadata.presentedFrames,
      totalVideoFrames: quality?.totalVideoFrames,
      droppedVideoFrames: quality?.droppedVideoFrames,
      expectedDisplayTimeMs: metadata.expectedDisplayTime,
      processingDurationMs:
        metadata.processingDuration === undefined
          ? undefined
          : metadata.processingDuration * 1000,
      width: metadata.width ?? video.videoWidth,
      height: metadata.height ?? video.videoHeight,
    }
    this.push(raw.teacherFrames, sample, 'teacher frame sample cap reached')
    const pendingSeek = this.pendingSeek
    if (pendingSeek && pendingSeek.sample.seekedAtMs !== null) {
      pendingSeek.sample.visibleAtMs = now
      pendingSeek.sample.visibleMediaTimeSeconds = metadata.mediaTime
      pendingSeek.sample.visibleMethod = method
      this.clearPendingSeekAssociation()
    }
  }

  private pushCameraFrame(now: number, metadata: FrameMetadata): void {
    const raw = this.active
    const video = this.cameraVideo
    if (!raw || !video) return
    this.push(raw.cameraFrames, {
      wallTimeMs: now,
      mediaTimeSeconds: metadata.mediaTime,
      playbackRate: video.playbackRate || 1,
      epoch: this.cameraEpoch,
      presentedFrames: metadata.presentedFrames,
      expectedDisplayTimeMs: metadata.expectedDisplayTime,
      processingDurationMs:
        metadata.processingDuration === undefined
          ? undefined
          : metadata.processingDuration * 1000,
      width: metadata.width ?? video.videoWidth,
      height: metadata.height ?? video.videoHeight,
    }, 'camera frame sample cap reached')
  }

  private recording(
    id: number,
    _includeLast = false,
    sessionId?: string,
  ): RecordingSample | null {
    const origin = this.recordingOrigin(id)
    if (!origin || (sessionId && origin.sessionId !== sessionId)) return null
    return origin.sample
  }

  private recordingOrigin(id: number): RecordingOrigin | null {
    return this.recordingOrigins.get(id) ?? null
  }

  private recordingLifecycle(
    id: number,
    event: string,
    mediaTimeSeconds?: number,
    detail?: Record<string, unknown>,
  ): void {
    const origin = this.recordingOrigin(id)
    if (!origin) return
    const raw = this.active?.sessionId === origin.sessionId
      ? this.active
      : this.lastExport?.raw.sessionId === origin.sessionId
        ? this.lastExport.raw
        : null
    if (!raw) return
    this.pushTo(raw, raw.lifecycle, {
      wallTimeMs: performance.now(),
      source: 'recorder',
      event,
      mediaTimeSeconds,
      detail,
    }, 'lifecycle sample cap reached')
  }

  private clearPendingSeekAssociation(): void {
    if (this.pendingSeekTimeout !== null) {
      window.clearTimeout(this.pendingSeekTimeout)
      this.pendingSeekTimeout = null
    }
    this.pendingSeek = null
  }

  private startLongTaskObserver(): void {
    this.longTaskObserver?.disconnect()
    this.longTaskObserver = null
    if (!this.active?.capabilities.longTaskObserver) return
    try {
      this.longTaskObserver = new PerformanceObserver((list) => {
        const raw = this.active
        if (!raw) return
        for (const entry of list.getEntries()) {
          this.push(raw.longTasks, {
            startTimeMs: entry.startTime,
            durationMs: entry.duration,
          }, 'long task sample cap reached')
        }
      })
      this.longTaskObserver.observe({ entryTypes: ['longtask'] })
    } catch {
      if (this.active) {
        this.active.capabilities.longTaskObserver = false
        this.addLimitation(this.active, 'Long Task observer initialization failed.')
      }
    }
  }

  private async loadServerEnvironment(): Promise<ServerEnvironment | null> {
    if (!this.serverEnvironmentPromise) {
      this.serverEnvironmentPromise = fetch('/api/v1/diagnostics/environment')
        .then((response) => {
          if (!response.ok) throw new Error(String(response.status))
          return response.json() as Promise<ServerEnvironment>
        })
        .then((environment) => {
          this.serverEnvironment = environment
          return environment
        })
        .catch(() => null)
    }
    const environment = await this.serverEnvironmentPromise
    if (environment) {
      if (this.active) this.active.environment.server = clone(environment)
      if (this.lastExport && !this.lastExport.raw.environment.server) {
        this.lastExport.raw.environment.server = clone(environment)
        this.refreshLastExport(this.lastExport.raw.sessionId)
      }
      return environment
    }
    if (this.active) {
      this.addLimitation(
        this.active,
        'Server environment metadata unavailable; start the local app with PERF_DIAGNOSTICS=1.',
      )
    }
    return null
  }

  private refreshLastExport(sessionId: string): void {
    if (!this.lastExport || this.lastExport.raw.sessionId !== sessionId) return
    this.lastExport = {
      raw: this.lastExport.raw,
      summary: summarizeSession(this.lastExport.raw),
    }
  }

  private exportTargetRaw(): Stage0ARawSession | null {
    return this.active ?? this.lastExport?.raw ?? null
  }

  private async settleExport(
    target: Stage0ARawSession | null,
  ): Promise<Stage0AExport | null> {
    if (!target) return null
    const environment = await this.loadServerEnvironment()
    if (environment) target.environment.server = clone(environment)
    const awaitingRecorderCallbacks = target.recordings.flatMap((recording) => {
      if (recording.stopRequestedAtMs === null || recording.stoppedAtMs !== null) {
        return []
      }
      const origin = this.recordingOrigin(recording.id)
      return origin?.sessionId === target.sessionId ? [origin.completion] : []
    })
    if (awaitingRecorderCallbacks.length > 0) {
      let timeout: number | null = null
      const settled = await Promise.race([
        Promise.allSettled(awaitingRecorderCallbacks).then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = window.setTimeout(() => resolve(false), 12_000)
        }),
      ])
      if (timeout !== null) window.clearTimeout(timeout)
      if (!settled) {
        this.addLimitation(
          target,
          'Timed out waiting for MediaRecorder callbacks while exporting.',
        )
      }
    }
    const pending = this.pendingRecordingMetadata.get(target.sessionId)
    if (pending?.size) await Promise.allSettled([...pending])
    const raw = clone(target)
    return { raw, summary: summarizeSession(raw) }
  }

  private push<T>(collection: T[], value: T, limitation: string): void {
    const raw = this.active
    if (!raw) return
    this.pushTo(raw, collection, value, limitation)
  }

  private pushTo<T>(
    raw: Stage0ARawSession,
    collection: T[],
    value: T,
    limitation: string,
  ): void {
    if (collection.length < COLLECTION_LIMIT) {
      collection.push(value)
      return
    }
    this.addLimitation(raw, limitation)
  }

  private addLimitation(raw: Stage0ARawSession, limitation: string): void {
    if (!raw.limitations.includes(limitation)) raw.limitations.push(limitation)
  }
}

export const stage0aDiagnostics = new Stage0ADiagnostics()
