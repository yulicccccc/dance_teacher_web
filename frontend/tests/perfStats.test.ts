import { describe, expect, it } from 'vitest'
import {
  percentile,
  summarizeGaps,
  summarizeSession,
  summarizeTimeline,
} from '../src/perf/perfStats'
import type { Stage0ARawSession } from '../src/perf/perfTypes'

function rawSession(
  overrides: Partial<Stage0ARawSession> = {},
): Stage0ARawSession {
  return {
    schemaVersion: 1,
    diagnosticsVersion: 'stage0a-v1',
    status: 'complete',
    sessionId: 'test-session',
    scenario: 'normal-playback',
    notes: '',
    startedAtIso: '2026-09-28T13:00:00.000Z',
    endedAtIso: '2026-09-28T13:01:00.000Z',
    startedAtPerformanceMs: 1_000,
    endedAtPerformanceMs: 61_000,
    environment: {
      client: {
        userAgent: 'test',
        browserName: 'Test Browser',
        browserVersion: '1',
        platform: 'test',
        language: 'en-US',
        hardwareConcurrency: 4,
        deviceMemoryGiB: null,
        screen: { width: 1280, height: 720, devicePixelRatio: 1 },
        viewport: { width: 1280, height: 720 },
      },
      server: null,
    },
    capabilities: {
      requestVideoFrameCallback: true,
      playbackQuality: true,
      longTaskObserver: true,
      cameraFrameCallback: true,
      mediaRecorder: true,
      canvasCaptureStream: true,
    },
    testVideo: {
      taskId: 'fixture',
      videoIdentity: 'fixture',
      durationSeconds: 60,
      sourceUrl: '/video/fixture',
    },
    practiceAtStart: {
      playbackRate: 1,
      playing: true,
      comparisonOpen: false,
      comparisonPhase: 'closed',
      recording: false,
      voiceEnabled: false,
      metronomeEnabled: false,
      metronomeRate: 'normal',
      loopEnabled: false,
      loopMode: 'single',
      currentSegment: 1,
    },
    practiceAtEnd: null,
    camera: {
      selectedDeviceId: '',
      selectedLabel: '',
      requested: null,
      actual: null,
    },
    effectiveBeatTimesSeconds: [],
    teacherFrames: [],
    cameraFrames: [],
    canvasPaints: [],
    longTasks: [],
    seeks: [],
    loopSeams: [],
    recordings: [],
    audioCues: [],
    lifecycle: [],
    limitations: [],
    ...overrides,
  }
}

describe('Stage 0A performance statistics', () => {
  describe('percentile', () => {
    it('uses linear interpolation without mutating the caller samples', () => {
      const samples = [10, 20, 30, 40]

      expect(percentile(samples, 0)).toBe(10)
      expect(percentile(samples, 0.5)).toBe(25)
      expect(percentile(samples, 0.95)).toBeCloseTo(38.5)
      expect(percentile(samples, 1)).toBe(40)
      expect(samples).toEqual([10, 20, 30, 40])
    })

    it('sorts a copy and ignores non-finite observations', () => {
      const samples = [30, Number.NaN, 10, Number.POSITIVE_INFINITY, 20]

      expect(percentile(samples, 0.5)).toBe(20)
      expect(samples[0]).toBe(30)
      expect(samples[2]).toBe(10)
    })

    it('returns null when there is no trustworthy observation', () => {
      expect(percentile([], 0.5)).toBeNull()
      expect(percentile([Number.NaN, Number.NEGATIVE_INFINITY], 0.5)).toBeNull()
    })
  })

  describe('summarizeGaps', () => {
    it('summarizes painted-frame timestamps rather than requestAnimationFrame callbacks', () => {
      const summary = summarizeGaps([100, 133, 167, 220])

      expect(summary.frameCount).toBe(4)
      expect(summary.gapCount).toBe(3)
      expect(summary.durationMs).toBe(120)
      expect(summary.fps).toBeCloseTo(25)
      expect(summary.minMs).toBe(33)
      expect(summary.p50Ms).toBe(34)
      expect(summary.p95Ms).toBeCloseTo(51.1)
      expect(summary.p99Ms).toBeCloseTo(52.62)
      expect(summary.maxMs).toBe(53)
    })

    it('does not manufacture an FPS or frame gap from one timestamp', () => {
      expect(summarizeGaps([42])).toEqual({
        frameCount: 1,
        gapCount: 0,
        durationMs: 0,
        fps: null,
        minMs: null,
        meanMs: null,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        maxMs: null,
        over50MsCount: 0,
        over100MsCount: 0,
        over250MsCount: 0,
      })
    })

    it('drops invalid and non-monotonic timestamps instead of reporting negative gaps', () => {
      const summary = summarizeGaps([100, Number.NaN, 90, 140])

      expect(summary.frameCount).toBe(2)
      expect(summary.gapCount).toBe(1)
      expect(summary.minMs).toBe(40)
      expect(summary.maxMs).toBe(40)
    })
  })

  describe('summarizeTimeline', () => {
    it('reports teacher-media drift relative to wall clock at the selected speed', () => {
      const summary = summarizeTimeline(
        [
          { wallTimeMs: 1_000, mediaTimeSeconds: 10, playbackRate: 1 },
          { wallTimeMs: 3_000, mediaTimeSeconds: 11.96, playbackRate: 1 },
        ],
        1,
      )

      expect(summary.sampleCount).toBe(2)
      expect(summary.wallDurationMs).toBe(2_000)
      expect(summary.mediaDurationMs).toBeCloseTo(1_960)
      expect(summary.expectedMediaDurationMs).toBe(2_000)
      expect(summary.driftMs).toBeCloseTo(-40)
      expect(summary.driftMsPerMinute).toBeCloseTo(-1_200)
    })

    it('compensates for playbackRate instead of misclassifying slow motion as drift', () => {
      const summary = summarizeTimeline(
        [
          { wallTimeMs: 0, mediaTimeSeconds: 4, playbackRate: 0.5 },
          { wallTimeMs: 4_000, mediaTimeSeconds: 6, playbackRate: 0.5 },
        ],
        0.5,
      )

      expect(summary.expectedMediaDurationMs).toBe(2_000)
      expect(summary.mediaDurationMs).toBe(2_000)
      expect(summary.driftMs).toBeCloseTo(0)
      expect(summary.driftMsPerMinute).toBeCloseTo(0)
    })

    it('does not report drift when fewer than two valid samples exist', () => {
      expect(summarizeTimeline([], 1)).toEqual({
        sampleCount: 0,
        wallDurationMs: 0,
        mediaDurationMs: 0,
        expectedMediaDurationMs: 0,
        driftMs: null,
        driftMsPerMinute: null,
      })
    })
  })

  describe('summarizeSession', () => {
    it('derives report metrics from raw samples without discarding the raw run', () => {
      const raw = rawSession({
        scenario: 'comparison-recording',
        canvasPaints: [0, 34, 67].map((wallTimeMs) => ({
          wallTimeMs,
          teacherTimeSeconds: wallTimeMs / 1_000,
          cameraTimeSeconds: wallTimeMs / 1_000,
          phase: 'recording' as const,
          epoch: 0,
          drawDurationMs: 2,
        })),
        teacherFrames: [
          {
            wallTimeMs: 0,
            mediaTimeSeconds: 10,
            playbackRate: 1,
            epoch: 0,
            totalVideoFrames: 100,
            droppedVideoFrames: 2,
          },
          {
            wallTimeMs: 100,
            mediaTimeSeconds: 10.1,
            playbackRate: 1,
            epoch: 0,
            totalVideoFrames: 103,
            droppedVideoFrames: 2,
          },
          {
            wallTimeMs: 200,
            mediaTimeSeconds: 10.2,
            playbackRate: 1,
            epoch: 0,
            totalVideoFrames: 106,
            droppedVideoFrames: 3,
          },
        ],
        longTasks: [
          { startTimeMs: 5, durationMs: 60 },
          { startTimeMs: 100, durationMs: 110 },
        ],
        seeks: [
          {
            id: 1,
            kind: 'user-or-navigation',
            startedAtMs: 1_000,
            fromTimeSeconds: 10,
            requestedTimeSeconds: 12,
            seekedAtMs: 1_025,
            visibleAtMs: 1_060,
            visibleMediaTimeSeconds: 12,
            visibleMethod: 'requestVideoFrameCallback',
          },
          {
            id: 2,
            kind: 'user-or-navigation',
            startedAtMs: 2_000,
            fromTimeSeconds: 12,
            requestedTimeSeconds: 11,
            seekedAtMs: null,
            visibleAtMs: null,
            visibleMediaTimeSeconds: null,
            visibleMethod: null,
          },
        ],
        loopSeams: [
          {
            seekId: 3,
            mode: 'loop-single',
            expectedBoundarySeconds: 14,
            observedBeforeSeekSeconds: 14.012,
            requestedLandingSeconds: 10,
            triggerErrorMs: 12,
          },
          {
            seekId: 4,
            mode: 'loop-single',
            expectedBoundarySeconds: 14,
            observedBeforeSeekSeconds: 13.992,
            requestedLandingSeconds: 10,
            triggerErrorMs: -8,
          },
        ],
        recordings: [
          {
            id: 1,
            attemptAtMs: 1_000,
            createdAtMs: 1_010,
            startedAtMs: 1_020,
            stopRequestedAtMs: 3_010,
            stoppedAtMs: 3_020,
            teacherTimeAtStartSeconds: 10,
            teacherTimeAtStopSeconds: 12,
            playbackRate: 1,
            mimeType: 'video/webm',
            chunkCount: 2,
            zeroByteChunkCount: 1,
            chunkBytes: 1_000,
            blobBytes: 1_000,
            blobDurationSeconds: 2.02,
            error: null,
            resourcesBefore: {
              wallTimeMs: 990,
              recorderState: 'unavailable',
              canvasVideoTrackStates: [],
              canvasAudioTrackStates: [],
              cameraTrackStates: ['live'],
              rafActive: true,
              timerActive: false,
              recorderRefAttached: false,
              audioMixCleanupRefAttached: false,
              objectUrlActive: false,
              componentRecordingFlag: false,
            },
            cleanup: {
              wallTimeMs: 3_030,
              recorderState: 'inactive',
              canvasVideoTrackStates: ['ended'],
              canvasAudioTrackStates: ['ended'],
              cameraTrackStates: ['live'],
              rafActive: false,
              timerActive: false,
              recorderRefAttached: false,
              audioMixCleanupRefAttached: false,
              objectUrlActive: true,
              componentRecordingFlag: false,
            },
          },
        ],
        audioCues: [
          {
            kind: 'count-voice',
            beat: 1,
            wallTimeMs: 1_000,
            audioContextTimeSeconds: 1,
            audioContextState: 'running',
            teacherTimeSeconds: 10,
            targetKind: 'beat-boundary',
            targetTeacherTimeSeconds: 10.02,
            teacherToTargetDeltaMs: -20,
            baseLatencySeconds: null,
            outputLatencySeconds: null,
          },
          {
            kind: 'metronome',
            beat: 2,
            wallTimeMs: 1_500,
            audioContextTimeSeconds: 1.5,
            audioContextState: 'running',
            teacherTimeSeconds: 10.5,
            targetKind: 'beat-midpoint',
            targetTeacherTimeSeconds: 10.46,
            teacherToTargetDeltaMs: 40,
            baseLatencySeconds: null,
            outputLatencySeconds: null,
          },
        ],
      })

      const summary = summarizeSession(raw)

      expect(summary.scenario).toBe('comparison-recording')
      expect(summary.elapsedMs).toBe(60_000)
      expect(summary.canvas.frameCount).toBe(3)
      expect(summary.teacherVideo).toEqual({
        totalFramesDelta: 6,
        droppedFramesDelta: 1,
        droppedFrameRatio: 1 / 6,
      })
      expect(summary.longTasks).toEqual({
        supported: true,
        count: 2,
        totalDurationMs: 170,
        maxDurationMs: 110,
      })
      expect(summary.seeks.count).toBe(2)
      expect(summary.seeks.visibleLatencyP50Ms).toBe(60)
      expect(summary.loops.maxAbsoluteTriggerErrorMs).toBe(12)
      expect(summary.recordings).toEqual({
        attempts: 1,
        started: 1,
        completed: 1,
        startLatencyP50Ms: 20,
        startLatencyP95Ms: 20,
        stopLatencyP50Ms: 10,
        stopLatencyP95Ms: 10,
        errors: 0,
        zeroByteChunks: 1,
        totalBlobBytes: 1_000,
        totalBlobDurationSeconds: 2.02,
        durationErrorMs: [20],
        resourceSnapshots: 1,
        cleanupFailures: 0,
      })
      expect(summary.audioCues).toEqual({
        countVoiceCount: 1,
        metronomeCount: 1,
        absoluteDeltaP50Ms: 30,
        absoluteDeltaP95Ms: 39,
        maxAbsoluteDeltaMs: 40,
      })
      expect(raw.teacherFrames).toHaveLength(3)
      expect(raw.recordings[0].blobBytes).toBe(1_000)
    })

    it('excludes loop-back discontinuities from teacher clock drift', () => {
      const summary = summarizeSession(
        rawSession({
          teacherFrames: [
            { wallTimeMs: 0, mediaTimeSeconds: 0, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 100, mediaTimeSeconds: 0.1, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 200, mediaTimeSeconds: 0, playbackRate: 1, epoch: 1 },
            { wallTimeMs: 300, mediaTimeSeconds: 0.1, playbackRate: 1, epoch: 1 },
          ],
        }),
      )

      expect(summary.teacherTimeline.wallDurationMs).toBe(200)
      expect(summary.teacherTimeline.mediaDurationMs).toBeCloseTo(200)
      expect(summary.teacherTimeline.expectedMediaDurationMs).toBe(200)
      expect(summary.teacherTimeline.driftMs).toBeCloseTo(0)
    })

    it('keeps teacher and camera frame gaps inside continuous epochs', () => {
      const summary = summarizeSession(
        rawSession({
          teacherFrames: [
            { wallTimeMs: 0, mediaTimeSeconds: 0, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 40, mediaTimeSeconds: 0.04, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 1_040, mediaTimeSeconds: 2, playbackRate: 1, epoch: 1 },
            { wallTimeMs: 1_080, mediaTimeSeconds: 2.04, playbackRate: 1, epoch: 1 },
            { wallTimeMs: 2_080, mediaTimeSeconds: 8, playbackRate: 0.5, epoch: 2 },
            { wallTimeMs: 2_380, mediaTimeSeconds: 8.15, playbackRate: 0.5, epoch: 2 },
          ],
          cameraFrames: [
            { wallTimeMs: 0, mediaTimeSeconds: 0, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 30, mediaTimeSeconds: 0.03, playbackRate: 1, epoch: 0 },
            { wallTimeMs: 1_030, mediaTimeSeconds: 1, playbackRate: 1, epoch: 1 },
            { wallTimeMs: 1_060, mediaTimeSeconds: 1.03, playbackRate: 1, epoch: 1 },
          ],
        }),
      )

      expect(summary.teacherFrames).toMatchObject({
        frameCount: 6,
        gapCount: 3,
        durationMs: 380,
        maxMs: 300,
        over250MsCount: 1,
      })
      expect(summary.teacherFrames.fps).toBeCloseTo((3 * 1000) / 380)
      expect(summary.cameraFrames).toMatchObject({
        frameCount: 4,
        gapCount: 2,
        durationMs: 60,
        maxMs: 30,
        over250MsCount: 0,
      })
      expect(summary.cameraFrames.fps).toBeCloseTo(1000 / 30)
    })

    it('excludes intentional comparison stop/restart time from canvas gaps', () => {
      const summary = summarizeSession(
        rawSession({
          canvasPaints: [
            {
              wallTimeMs: 0,
              teacherTimeSeconds: 0,
              cameraTimeSeconds: 0,
              phase: 'recording',
              epoch: 0,
              drawDurationMs: 1,
            },
            {
              wallTimeMs: 33,
              teacherTimeSeconds: 0.033,
              cameraTimeSeconds: 0.033,
              phase: 'recording',
              epoch: 0,
              drawDurationMs: 1,
            },
            {
              wallTimeMs: 5_000,
              teacherTimeSeconds: 5,
              cameraTimeSeconds: 5,
              phase: 'recording',
              epoch: 2,
              drawDurationMs: 1,
            },
            {
              wallTimeMs: 5_034,
              teacherTimeSeconds: 5.034,
              cameraTimeSeconds: 5.034,
              phase: 'recording',
              epoch: 2,
              drawDurationMs: 1,
            },
          ],
        }),
      )

      expect(summary.canvas).toMatchObject({
        frameCount: 4,
        gapCount: 2,
        durationMs: 67,
        maxMs: 34,
        over250MsCount: 0,
      })
      expect(summary.canvas.fps).toBeCloseTo((2 * 1000) / 67)
    })

    it('reports unsupported Long Task instrumentation distinctly from zero tasks', () => {
      const raw = rawSession()
      raw.capabilities.longTaskObserver = false
      const summary = summarizeSession(raw)

      expect(summary.longTasks).toEqual({
        supported: false,
        count: null,
        totalDurationMs: null,
        maxDurationMs: null,
      })
    })
  })
})
