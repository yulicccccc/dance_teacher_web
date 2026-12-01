// Shared wire types — field names mirror the backend JSON (snake_case).
// Keep this file in sync with backend/app/schemas/analysis.py.

export interface Segment {
  index: number // 1-based
  startTime: number // seconds
  endTime: number // seconds
  type: string // dance | intro | break
  beats: number[] // length 8, per-beat timestamps (seconds)
  /** First displayed count in a leading partial phrase; full phrases start at 1. */
  startBeat?: number
}

/** A custom A→B loop anchored on beats or the media endpoints. */
export interface ABLoop {
  /** Whether the loop is currently active (drives `useBeatSync`). */
  enabled: boolean
  /** Loop start time on the real video timeline (seconds). */
  aTime: number
  /** Loop end time on the real video timeline (seconds). */
  bTime: number
  /** Display-only global beat ordinal (1-based); 0 for the media endpoint. */
  aBeat: number
  /** Display-only global beat ordinal (1-based); 0 for the media endpoint. */
  bBeat: number
}

export interface AnalysisResult {
  taskId: string
  videoName: string
  bpm: number
  confidence: number // 0~1
  duration: number // seconds
  createdAt: string // ISO-8601
  segments: Segment[]
  beatLowConfidence?: boolean
  rhythm_revision?: string | null
  can_undo_rhythm?: boolean
}

/** Cached overview waveform derived from the lesson's canonical analysis WAV. */
export interface WaveformPeaks {
  version: number
  peakCount: number
  sampleRate: number
  duration: number
  peaks: number[]
}

export type TaskStatusValue =
  | 'queued'
  | 'extracting'
  | 'beat_detecting'
  | 'segmenting'
  | 'done'
  | 'failed'

export interface TaskStatus {
  taskId: string
  status: TaskStatusValue
  progress: number // 0~100
  result: AnalysisResult | null
  error: string | null
}

export interface UploadResponse {
  taskId: string
  status: string
}

export interface ApiError {
  code: string
  message: string
  data: null
}

export type RecomputeMode =
  | 'auto'
  | 'fixed120'
  | 'fixedBpm'
  | 'manual_first_beat'

export interface RecomputeRequest {
  mode: RecomputeMode
  firstBeatTime?: number
  /** User-typed BPM for the `fixedBpm` mode (range 40-300, validated server-side). */
  bpm?: number
  rhythm_revision?: string | null
}
