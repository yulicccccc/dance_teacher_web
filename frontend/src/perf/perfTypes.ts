import type { MetronomeRate } from '../audio/metronomeTiming'

export type PerformanceScenario =
  | 'normal-playback'
  | 'comparison-preview'
  | 'comparison-recording'
  | 'voice-metronome'
  | 'single-loop'
  | 'ab-loop'
  | 'repeated-beat-seek'
  | 'repeated-recordings'
  | 'endurance-10m'
  | 'custom'

export type ComparisonPhase =
  | 'closed'
  | 'loading'
  | 'denied'
  | 'ready'
  | 'recording'
  | 'review'
  | 'unsupported'

export interface TimelineSample {
  wallTimeMs: number
  mediaTimeSeconds: number
  playbackRate: number
  epoch: number
  presentedFrames?: number
  totalVideoFrames?: number
  droppedVideoFrames?: number
  expectedDisplayTimeMs?: number
  processingDurationMs?: number
  width?: number
  height?: number
}

export interface CanvasPaintSample {
  wallTimeMs: number
  drawDurationMs: number
  teacherTimeSeconds: number
  cameraTimeSeconds: number | null
  phase: ComparisonPhase
  /**
   * A continuous canvas-rendering interval. Comparison phase transitions bump
   * this value so an intentional stop/restart is not reported as a frame gap.
   */
  epoch: number
}

export interface LongTaskSample {
  startTimeMs: number
  durationMs: number
}

export interface SeekSample {
  id: number
  kind: 'user-or-navigation' | 'loop-current' | 'loop-front' | 'loop-back' | 'loop-single' | 'loop-multi' | 'loop-ab'
  startedAtMs: number
  fromTimeSeconds: number
  requestedTimeSeconds: number
  seekedAtMs: number | null
  visibleAtMs: number | null
  visibleMediaTimeSeconds: number | null
  visibleMethod: 'requestVideoFrameCallback' | 'timeupdate' | null
}

export interface LoopSeamSample {
  seekId: number
  mode: SeekSample['kind']
  expectedBoundarySeconds: number
  observedBeforeSeekSeconds: number
  requestedLandingSeconds: number
  triggerErrorMs: number
}

export interface AudioCueSample {
  kind: 'count-voice' | 'metronome'
  beat: number
  wallTimeMs: number
  audioContextTimeSeconds: number
  audioContextState: AudioContextState
  teacherTimeSeconds: number | null
  targetKind: 'beat-boundary' | 'beat-midpoint' | 'unavailable'
  targetTeacherTimeSeconds: number | null
  teacherToTargetDeltaMs: number | null
  baseLatencySeconds: number | null
  outputLatencySeconds: number | null
}

export interface RecordingCleanupSample {
  wallTimeMs: number
  recorderState: RecordingState | 'unavailable'
  canvasVideoTrackStates: MediaStreamTrackState[]
  canvasAudioTrackStates: MediaStreamTrackState[]
  cameraTrackStates: MediaStreamTrackState[]
  rafActive: boolean | null
  timerActive: boolean | null
  recorderRefAttached: boolean | null
  audioMixCleanupRefAttached: boolean | null
  objectUrlActive: boolean | null
  componentRecordingFlag: boolean | null
}

export interface RecordingReferenceSnapshot {
  rafActive: boolean
  timerActive: boolean
  recorderRefAttached: boolean
  audioMixCleanupRefAttached: boolean
  objectUrlActive: boolean
  componentRecordingFlag: boolean
}

export interface RecordingSample {
  id: number
  attemptAtMs: number
  createdAtMs: number | null
  startedAtMs: number | null
  stopRequestedAtMs: number | null
  stoppedAtMs: number | null
  teacherTimeAtStartSeconds: number | null
  teacherTimeAtStopSeconds: number | null
  playbackRate: number
  mimeType: string | null
  chunkCount: number
  zeroByteChunkCount: number
  chunkBytes: number
  blobBytes: number | null
  blobDurationSeconds: number | null
  error: string | null
  resourcesBefore: RecordingCleanupSample | null
  cleanup: RecordingCleanupSample | null
}

export interface LifecycleSample {
  wallTimeMs: number
  source: 'teacher' | 'camera' | 'recorder' | 'page' | 'audio-context'
  event: string
  mediaTimeSeconds?: number
  detail?: Record<string, unknown>
}

export interface CameraSnapshot {
  /** Deliberately redacted: raw stable device ids must not leave the browser. */
  selectedDeviceId: 'default' | 'explicit' | 'unknown'
  selectedLabel: string
  requested: MediaTrackConstraints | null
  actual: MediaTrackSettings | null
}

export interface PracticeSnapshot {
  playbackRate: number
  playing: boolean
  comparisonOpen: boolean
  comparisonPhase: ComparisonPhase
  recording: boolean
  voiceEnabled: boolean
  metronomeEnabled: boolean
  metronomeRate: MetronomeRate
  loopEnabled: boolean
  loopMode: string
  currentSegment: number
}

export interface TestVideoSnapshot {
  taskId: string
  videoIdentity: string
  durationSeconds: number
  sourceUrl: string
}

export interface ClientEnvironment {
  userAgent: string
  browserName: string
  browserVersion: string
  platform: string
  language: string
  hardwareConcurrency: number | null
  deviceMemoryGiB: number | null
  screen: {
    width: number
    height: number
    devicePixelRatio: number
  }
  viewport: {
    width: number
    height: number
  }
}

export interface ServerEnvironment {
  appVersion: string
  gitCommit: string
  baselineCommit: string
  gitDirty: boolean | null
  hostMachine: string
  hostCpu: string
  hostOs: string
  serverPlatform: string
  pythonVersion: string
}

export interface DiagnosticsCapabilities {
  requestVideoFrameCallback: boolean
  playbackQuality: boolean
  longTaskObserver: boolean
  cameraFrameCallback: boolean
  mediaRecorder: boolean
  canvasCaptureStream: boolean
}

export interface Stage0ARawSession {
  schemaVersion: 1
  diagnosticsVersion: 'stage0a-v1'
  status: 'active' | 'complete'
  sessionId: string
  scenario: PerformanceScenario
  notes: string
  startedAtIso: string
  endedAtIso: string | null
  startedAtPerformanceMs: number
  endedAtPerformanceMs: number | null
  environment: {
    client: ClientEnvironment
    server: ServerEnvironment | null
  }
  capabilities: DiagnosticsCapabilities
  testVideo: TestVideoSnapshot
  practiceAtStart: PracticeSnapshot
  practiceAtEnd: PracticeSnapshot | null
  camera: CameraSnapshot
  effectiveBeatTimesSeconds: number[]
  teacherFrames: TimelineSample[]
  cameraFrames: TimelineSample[]
  canvasPaints: CanvasPaintSample[]
  longTasks: LongTaskSample[]
  seeks: SeekSample[]
  loopSeams: LoopSeamSample[]
  recordings: RecordingSample[]
  audioCues: AudioCueSample[]
  lifecycle: LifecycleSample[]
  limitations: string[]
}

export interface GapSummary {
  frameCount: number
  gapCount: number
  durationMs: number
  fps: number | null
  minMs: number | null
  meanMs: number | null
  p50Ms: number | null
  p95Ms: number | null
  p99Ms: number | null
  maxMs: number | null
  over50MsCount: number
  over100MsCount: number
  over250MsCount: number
}

export interface DistributionSummary {
  count: number
  p50: number | null
  p95: number | null
  p99: number | null
  max: number | null
}

export interface TimelineSummary {
  sampleCount: number
  wallDurationMs: number
  mediaDurationMs: number
  expectedMediaDurationMs: number
  driftMs: number | null
  driftMsPerMinute: number | null
}

export interface Stage0ASummary {
  scenario: PerformanceScenario
  elapsedMs: number | null
  canvas: GapSummary
  canvasDrawDurationMs: DistributionSummary
  teacherFrames: GapSummary
  cameraFrames: GapSummary
  teacherTimeline: TimelineSummary
  teacherVideo: {
    totalFramesDelta: number | null
    droppedFramesDelta: number | null
    droppedFrameRatio: number | null
  }
  longTasks: {
    supported: boolean
    count: number | null
    totalDurationMs: number | null
    maxDurationMs: number | null
  }
  seeks: {
    count: number
    completedSeeked: number
    completedVisible: number
    seekedLatencyP50Ms: number | null
    seekedLatencyP95Ms: number | null
    visibleLatencyP50Ms: number | null
    visibleLatencyP95Ms: number | null
    visibleLatencyP99Ms: number | null
    maxVisibleLatencyMs: number | null
  }
  loops: {
    count: number
    completedVisible: number
    triggerErrorP50Ms: number | null
    triggerErrorP95Ms: number | null
    maxAbsoluteTriggerErrorMs: number | null
    landingErrorP50Ms: number | null
    landingErrorP95Ms: number | null
    maxAbsoluteLandingErrorMs: number | null
    visibleLatencyP50Ms: number | null
    visibleLatencyP95Ms: number | null
  }
  recordings: {
    attempts: number
    started: number
    completed: number
    startLatencyP50Ms: number | null
    startLatencyP95Ms: number | null
    stopLatencyP50Ms: number | null
    stopLatencyP95Ms: number | null
    errors: number
    zeroByteChunks: number
    totalBlobBytes: number
    totalBlobDurationSeconds: number
    durationErrorMs: number[]
    resourceSnapshots: number
    cleanupFailures: number
  }
  audioCues: {
    countVoiceCount: number
    metronomeCount: number
    absoluteDeltaP50Ms: number | null
    absoluteDeltaP95Ms: number | null
    maxAbsoluteDeltaMs: number | null
  }
}

export interface Stage0AExport {
  raw: Stage0ARawSession
  summary: Stage0ASummary
}
