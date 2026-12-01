import type {
  DistributionSummary,
  GapSummary,
  Stage0ARawSession,
  Stage0ASummary,
  TimelineSample,
  TimelineSummary,
} from './perfTypes'

function finite(values: number[]): number[] {
  return values.filter(Number.isFinite)
}

export function percentile(values: number[], quantile: number): number | null {
  const sorted = finite(values).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const q = Math.max(0, Math.min(1, quantile))
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  const fraction = position - lower
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction
}

export function summarizeGaps(
  timestamps: number[],
  epochs?: number[],
): GapSummary {
  // Epoch changes mark lifecycle discontinuities, so only time spent between
  // frames in the same epoch belongs in media-frame duration and FPS.
  const monotonic: { timestamp: number; epoch: number | undefined }[] = []
  for (const [index, value] of timestamps.entries()) {
    if (!Number.isFinite(value)) continue
    const previous = monotonic[monotonic.length - 1]
    if (previous === undefined || value > previous.timestamp) {
      monotonic.push({ timestamp: value, epoch: epochs?.[index] })
    }
  }
  const gaps = monotonic.slice(1).flatMap((current, index) => {
    const previous = monotonic[index]
    if (
      epochs !== undefined &&
      (!Number.isFinite(previous.epoch) || previous.epoch !== current.epoch)
    ) {
      return []
    }
    return [current.timestamp - previous.timestamp]
  })
  const durationMs = gaps.reduce((total, value) => total + value, 0)
  const meanMs =
    gaps.length > 0 ? gaps.reduce((total, value) => total + value, 0) / gaps.length : null
  return {
    frameCount: monotonic.length,
    gapCount: gaps.length,
    durationMs,
    fps: durationMs > 0 ? (gaps.length * 1000) / durationMs : null,
    minMs: gaps.length > 0 ? Math.min(...gaps) : null,
    meanMs,
    p50Ms: percentile(gaps, 0.5),
    p95Ms: percentile(gaps, 0.95),
    p99Ms: percentile(gaps, 0.99),
    maxMs: gaps.length > 0 ? Math.max(...gaps) : null,
    over50MsCount: gaps.filter((gap) => gap > 50).length,
    over100MsCount: gaps.filter((gap) => gap > 100).length,
    over250MsCount: gaps.filter((gap) => gap > 250).length,
  }
}

function summarizeDistribution(values: number[]): DistributionSummary {
  const samples = finite(values)
  return {
    count: samples.length,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
    max: samples.length > 0 ? Math.max(...samples) : null,
  }
}

export function summarizeTimeline(
  samples: Pick<TimelineSample, 'wallTimeMs' | 'mediaTimeSeconds'>[],
  playbackRate: number,
): TimelineSummary {
  const valid = samples.filter(
    (sample) =>
      Number.isFinite(sample.wallTimeMs) && Number.isFinite(sample.mediaTimeSeconds),
  )
  if (valid.length < 2) {
    return {
      sampleCount: valid.length,
      wallDurationMs: 0,
      mediaDurationMs: 0,
      expectedMediaDurationMs: 0,
      driftMs: null,
      driftMsPerMinute: null,
    }
  }
  const first = valid[0]
  const last = valid[valid.length - 1]
  const wallDurationMs = Math.max(0, last.wallTimeMs - first.wallTimeMs)
  const mediaDurationMs = (last.mediaTimeSeconds - first.mediaTimeSeconds) * 1000
  const expectedMediaDurationMs = wallDurationMs * playbackRate
  const driftMs = mediaDurationMs - expectedMediaDurationMs
  return {
    sampleCount: valid.length,
    wallDurationMs,
    mediaDurationMs,
    expectedMediaDurationMs,
    driftMs,
    driftMsPerMinute:
      wallDurationMs > 0 ? driftMs * (60_000 / wallDurationMs) : null,
  }
}

/**
 * Collapse only naturally advancing frame pairs. Backward loop seeks, manual
 * seeks, stalls and rate transitions are discontinuities rather than clock
 * drift, so counting them would make a loop benchmark look catastrophically
 * slow or fast even when every continuous playback run is correct.
 */
function summarizeContinuousTimeline(samples: TimelineSample[]): TimelineSummary {
  let wallDurationMs = 0
  let mediaDurationMs = 0
  let expectedMediaDurationMs = 0
  let pairCount = 0
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1]
    const current = samples[index]
    const wallDelta = current.wallTimeMs - previous.wallTimeMs
    const mediaDeltaMs = (current.mediaTimeSeconds - previous.mediaTimeSeconds) * 1000
    const expectedDelta = wallDelta * previous.playbackRate
    if (
      previous.epoch !== current.epoch ||
      !Number.isFinite(wallDelta) ||
      !Number.isFinite(mediaDeltaMs) ||
      wallDelta <= 0 ||
      wallDelta > 500 ||
      mediaDeltaMs < 0 ||
      Math.abs(mediaDeltaMs - expectedDelta) > Math.max(500, expectedDelta * 5)
    ) {
      continue
    }
    wallDurationMs += wallDelta
    mediaDurationMs += mediaDeltaMs
    expectedMediaDurationMs += expectedDelta
    pairCount += 1
  }
  const driftMs = pairCount > 0 ? mediaDurationMs - expectedMediaDurationMs : null
  return {
    sampleCount: pairCount > 0 ? pairCount + 1 : 0,
    wallDurationMs,
    mediaDurationMs,
    expectedMediaDurationMs,
    driftMs,
    driftMsPerMinute:
      driftMs !== null && wallDurationMs > 0
        ? driftMs * (60_000 / wallDurationMs)
        : null,
  }
}

function delta(first: number | undefined, last: number | undefined): number | null {
  return first === undefined || last === undefined ? null : Math.max(0, last - first)
}

export function summarizeSession(raw: Stage0ARawSession): Stage0ASummary {
  const firstQuality = raw.teacherFrames.find(
    (sample) => sample.totalVideoFrames !== undefined,
  )
  const lastQuality = [...raw.teacherFrames]
    .reverse()
    .find((sample) => sample.totalVideoFrames !== undefined)
  const totalFramesDelta = delta(
    firstQuality?.totalVideoFrames,
    lastQuality?.totalVideoFrames,
  )
  const droppedFramesDelta = delta(
    firstQuality?.droppedVideoFrames,
    lastQuality?.droppedVideoFrames,
  )
  const seekedLatencies = raw.seeks.flatMap((seek) =>
    seek.seekedAtMs === null ? [] : [seek.seekedAtMs - seek.startedAtMs],
  )
  const visibleLatencies = raw.seeks.flatMap((seek) =>
    seek.visibleAtMs === null ? [] : [seek.visibleAtMs - seek.startedAtMs],
  )
  const triggerErrors = raw.loopSeams.map((loop) => loop.triggerErrorMs)
  const completedLoopSeeks = raw.loopSeams.flatMap((loop) => {
    const seek = raw.seeks.find((candidate) => candidate.id === loop.seekId)
    return seek?.visibleAtMs === null || seek?.visibleAtMs === undefined
      ? []
      : [{ loop, seek }]
  })
  const loopLandingErrors = completedLoopSeeks.flatMap(({ loop, seek }) =>
    seek.visibleMediaTimeSeconds === null
      ? []
      : [(seek.visibleMediaTimeSeconds - loop.requestedLandingSeconds) * 1000],
  )
  const loopVisibleLatencies = completedLoopSeeks.map(
    ({ seek }) => (seek.visibleAtMs ?? seek.startedAtMs) - seek.startedAtMs,
  )
  const absoluteCueDeltas = raw.audioCues.flatMap((cue) =>
    cue.teacherToTargetDeltaMs === null
      ? []
      : [Math.abs(cue.teacherToTargetDeltaMs)],
  )
  const durationErrors = raw.recordings.flatMap((recording) => {
    if (
      recording.blobDurationSeconds === null ||
      recording.startedAtMs === null ||
      recording.stoppedAtMs === null
    ) {
      return []
    }
    return [
      recording.blobDurationSeconds * 1000 -
        (recording.stoppedAtMs - recording.startedAtMs),
    ]
  })
  const recordingStartLatencies = raw.recordings.flatMap((recording) =>
    recording.startedAtMs === null
      ? []
      : [recording.startedAtMs - recording.attemptAtMs],
  )
  const recordingStopLatencies = raw.recordings.flatMap((recording) =>
    recording.stopRequestedAtMs === null || recording.stoppedAtMs === null
      ? []
      : [recording.stoppedAtMs - recording.stopRequestedAtMs],
  )
  const cleanupFailures = raw.recordings.filter((recording) => {
    const cleanup = recording.cleanup
    if (!cleanup) return recording.stoppedAtMs !== null
    const beforeCameraLive =
      recording.resourcesBefore?.cameraTrackStates.filter(
        (state) => state === 'live',
      ).length ?? null
    const afterCameraLive = cleanup.cameraTrackStates.filter(
      (state) => state === 'live',
    ).length
    return (
      cleanup.recorderState !== 'inactive' ||
      cleanup.canvasVideoTrackStates.some((state) => state !== 'ended') ||
      cleanup.rafActive === true ||
      cleanup.timerActive === true ||
      cleanup.recorderRefAttached === true ||
      cleanup.audioMixCleanupRefAttached === true ||
      cleanup.componentRecordingFlag === true ||
      (beforeCameraLive !== null && beforeCameraLive !== afterCameraLive)
    )
  }).length
  const resourceSnapshots = raw.recordings.filter(
    (recording) => recording.resourcesBefore !== null && recording.cleanup !== null,
  ).length
  const longTaskDurations = raw.longTasks.map((task) => task.durationMs)
  return {
    scenario: raw.scenario,
    elapsedMs:
      raw.endedAtPerformanceMs === null
        ? null
        : raw.endedAtPerformanceMs - raw.startedAtPerformanceMs,
    canvas: summarizeGaps(
      raw.canvasPaints.map((sample) => sample.wallTimeMs),
      raw.canvasPaints.map((sample) => sample.epoch),
    ),
    canvasDrawDurationMs: summarizeDistribution(
      raw.canvasPaints.map((sample) => sample.drawDurationMs),
    ),
    teacherFrames: summarizeGaps(
      raw.teacherFrames.map((sample) => sample.wallTimeMs),
      raw.teacherFrames.map((sample) => sample.epoch),
    ),
    cameraFrames: summarizeGaps(
      raw.cameraFrames.map((sample) => sample.wallTimeMs),
      raw.cameraFrames.map((sample) => sample.epoch),
    ),
    teacherTimeline: summarizeContinuousTimeline(raw.teacherFrames),
    teacherVideo: {
      totalFramesDelta,
      droppedFramesDelta,
      droppedFrameRatio:
        totalFramesDelta !== null && totalFramesDelta > 0 && droppedFramesDelta !== null
          ? droppedFramesDelta / totalFramesDelta
          : null,
    },
    longTasks: {
      supported: raw.capabilities.longTaskObserver,
      count: raw.capabilities.longTaskObserver ? raw.longTasks.length : null,
      totalDurationMs: raw.capabilities.longTaskObserver
        ? longTaskDurations.reduce((total, value) => total + value, 0)
        : null,
      maxDurationMs: raw.capabilities.longTaskObserver && longTaskDurations.length > 0
        ? Math.max(...longTaskDurations)
        : null,
    },
    seeks: {
      count: raw.seeks.length,
      completedSeeked: seekedLatencies.length,
      completedVisible: visibleLatencies.length,
      seekedLatencyP50Ms: percentile(seekedLatencies, 0.5),
      seekedLatencyP95Ms: percentile(seekedLatencies, 0.95),
      visibleLatencyP50Ms: percentile(visibleLatencies, 0.5),
      visibleLatencyP95Ms: percentile(visibleLatencies, 0.95),
      visibleLatencyP99Ms: percentile(visibleLatencies, 0.99),
      maxVisibleLatencyMs:
        visibleLatencies.length > 0 ? Math.max(...visibleLatencies) : null,
    },
    loops: {
      count: raw.loopSeams.length,
      completedVisible: completedLoopSeeks.length,
      triggerErrorP50Ms: percentile(triggerErrors, 0.5),
      triggerErrorP95Ms: percentile(triggerErrors, 0.95),
      maxAbsoluteTriggerErrorMs:
        triggerErrors.length > 0
          ? Math.max(...triggerErrors.map((value) => Math.abs(value)))
          : null,
      landingErrorP50Ms: percentile(loopLandingErrors, 0.5),
      landingErrorP95Ms: percentile(loopLandingErrors, 0.95),
      maxAbsoluteLandingErrorMs:
        loopLandingErrors.length > 0
          ? Math.max(...loopLandingErrors.map((value) => Math.abs(value)))
          : null,
      visibleLatencyP50Ms: percentile(loopVisibleLatencies, 0.5),
      visibleLatencyP95Ms: percentile(loopVisibleLatencies, 0.95),
    },
    recordings: {
      attempts: raw.recordings.length,
      started: raw.recordings.filter((recording) => recording.startedAtMs !== null)
        .length,
      completed: raw.recordings.filter((recording) => recording.stoppedAtMs !== null)
        .length,
      startLatencyP50Ms: percentile(recordingStartLatencies, 0.5),
      startLatencyP95Ms: percentile(recordingStartLatencies, 0.95),
      stopLatencyP50Ms: percentile(recordingStopLatencies, 0.5),
      stopLatencyP95Ms: percentile(recordingStopLatencies, 0.95),
      errors: raw.recordings.filter((recording) => recording.error !== null).length,
      zeroByteChunks: raw.recordings.reduce(
        (total, recording) => total + recording.zeroByteChunkCount,
        0,
      ),
      totalBlobBytes: raw.recordings.reduce(
        (total, recording) => total + (recording.blobBytes ?? 0),
        0,
      ),
      totalBlobDurationSeconds: raw.recordings.reduce(
        (total, recording) => total + (recording.blobDurationSeconds ?? 0),
        0,
      ),
      durationErrorMs: durationErrors,
      resourceSnapshots,
      cleanupFailures,
    },
    audioCues: {
      countVoiceCount: raw.audioCues.filter((cue) => cue.kind === 'count-voice').length,
      metronomeCount: raw.audioCues.filter((cue) => cue.kind === 'metronome').length,
      absoluteDeltaP50Ms: percentile(absoluteCueDeltas, 0.5),
      absoluteDeltaP95Ms: percentile(absoluteCueDeltas, 0.95),
      maxAbsoluteDeltaMs:
        absoluteCueDeltas.length > 0 ? Math.max(...absoluteCueDeltas) : null,
    },
  }
}
