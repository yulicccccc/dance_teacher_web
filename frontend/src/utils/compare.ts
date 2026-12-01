import type { Segment } from '../types/api'

/**
 * Video-comparison helpers for the "对照练习" feature.
 *
 * The comparison records the teacher video (left) and the learner's camera
 * (right) as ONE side-by-side canvas stream, so the recording is already
 * composited — playback and download share the same file.
 */

/**
 * Pick which segment the comparison should record, given the learner's current
 * segment index. Falls back to the first segment when the index is missing.
 * Returns null only when there are no segments at all.
 */
export function resolveCompareSegment(
  segments: Segment[],
  currentSegment: number,
): Segment | null {
  if (!segments || segments.length === 0) return null
  return (
    segments.find((s) => s.index === currentSegment) ?? segments[0] ?? null
  )
}

/**
 * Build a safe download filename for the composited comparison video, e.g.
 * `对比-小节3-my_lesson.webm`. Strips filesystem-unsafe characters.
 */
export function compareFileName(
  videoName: string,
  segmentIndex: number,
  mimeType = 'video/webm',
): string {
  const safe = (videoName || '对比')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60)
  const container = mimeType.split(';', 1)[0].trim().toLowerCase()
  const extension = container === 'video/mp4'
    ? 'mp4'
    : container === 'video/x-matroska' || container === 'video/matroska'
      ? 'mkv'
      : 'webm'
  return `对比-小节${segmentIndex}-${safe}.${extension}`
}

const COMPARISON_MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm',
]

function supportedComparisonMimeTypes(): string[] {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) {
    return []
  }
  return COMPARISON_MIME_CANDIDATES.filter((mime) =>
    MediaRecorder.isTypeSupported(mime),
  )
}

/**
 * Pick the best MediaRecorder mime type supported by this browser, or '' when
 * none of the candidates are supported.
 */
export function pickMimeType(): string {
  return supportedComparisonMimeTypes()[0] ?? ''
}

/** Try supported encoders before starting, never restart an active recording. */
export function createComparisonRecorder(stream: MediaStream): MediaRecorder {
  for (const mimeType of supportedComparisonMimeTypes()) {
    try {
      return new MediaRecorder(stream, { mimeType })
    } catch {
      // A support declaration does not guarantee this stream can use it.
    }
  }
  return new MediaRecorder(stream)
}
