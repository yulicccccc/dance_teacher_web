export const MAX_RECORDING_DELAY_MS = 500
export const RECORDING_SYNC_STORAGE_KEY = 'dance-teacher:recording-sync:v1'

const RECORDING_FPS = 30
const FRAME_INTERVAL_MS = 1000 / RECORDING_FPS
const FRAME_CADENCE_TOLERANCE_MS = 1
const DEFAULT_CAMERA_KEY = 'default'

type StoredRecordingDelays = Record<string, unknown>

function cameraStorageKey(deviceId: string): string {
  return deviceId.trim() || DEFAULT_CAMERA_KEY
}

function parseStoredDelays(raw: string | null): StoredRecordingDelays {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as StoredRecordingDelays
  } catch {
    return {}
  }
}

export function normalizeRecordingDelayMs(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX_RECORDING_DELAY_MS, Math.max(0, Math.round(value)))
}

export function readRecordingDelay(deviceId: string): number {
  try {
    const stored = parseStoredDelays(
      window.localStorage.getItem(RECORDING_SYNC_STORAGE_KEY),
    )
    const value = stored[cameraStorageKey(deviceId)]
    return typeof value === 'number' ? normalizeRecordingDelayMs(value) : 0
  } catch {
    return 0
  }
}

export function writeRecordingDelay(deviceId: string, delayMs: number): void {
  try {
    const stored = parseStoredDelays(
      window.localStorage.getItem(RECORDING_SYNC_STORAGE_KEY),
    )
    const next = { ...stored }
    next[cameraStorageKey(deviceId)] = normalizeRecordingDelayMs(delayMs)
    window.localStorage.setItem(RECORDING_SYNC_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage can be unavailable in private browsing. Recording still works
    // with the in-memory value owned by CompareMode.
  }
}

interface FrameSlot {
  canvas: HTMLCanvasElement
  context: CanvasRenderingContext2D
  wallTimeMs: number | null
}

/**
 * Fixed-memory history of the teacher half of the live comparison canvas.
 *
 * The caller supplies a monotonic wall clock at the comparison compositor's
 * 30 FPS cadence. Media time is deliberately absent: normal playback, slow
 * motion and loop seeks must all remain one continuous real-time recording.
 */
export class BoundedTeacherFrameHistory {
  readonly delayMs: number
  readonly capacity: number

  private readonly width: number
  private readonly height: number
  private readonly slots: FrameSlot[]
  private nextSlot = 0
  private firstWallTimeMs: number | null = null
  private lastStoredWallTimeMs: number | null = null
  private lastScheduledSnapshotMs: number | null = null
  private disposed = false

  constructor(delayMs: number, width: number, height: number) {
    this.delayMs = normalizeRecordingDelayMs(delayMs)
    this.capacity = Math.ceil(this.delayMs / FRAME_INTERVAL_MS) + 3
    this.width = Math.max(1, Math.round(width))
    this.height = Math.max(1, Math.round(height))
    this.slots = Array.from({ length: this.capacity }, () => {
      const canvas = document.createElement('canvas')
      canvas.width = this.width
      canvas.height = this.height
      const context = canvas.getContext('2d', { alpha: false })
      if (!context) throw new Error('2D canvas is unavailable')
      return { canvas, context, wallTimeMs: null }
    })
  }

  get readyAtMs(): number | null {
    return this.firstWallTimeMs === null
      ? null
      : this.firstWallTimeMs + this.delayMs
  }

  canDraw(wallTimeMs: number): boolean {
    if (this.disposed || !Number.isFinite(wallTimeMs)) return false
    const readyAt = this.readyAtMs
    if (readyAt === null || wallTimeMs < readyAt) return false
    return this.findSnapshot(wallTimeMs - this.delayMs) !== null
  }

  capture(
    previewCanvas: HTMLCanvasElement,
    wallTimeMs: number,
  ): HTMLCanvasElement | null {
    return this.captureFrame(previewCanvas, wallTimeMs, false)
  }

  /**
   * Use only after the compositor has already applied its 30 FPS schedule.
   * Its actual paint timestamps can vary with draw cost or rAF quantization;
   * applying another interval gate would discard valid scheduled frames.
   * Prefer consecutive snapshots within one frame of the requested delay.
   * Strict floor/nearest lookup alone can alternate hold/skip at a frame
   * boundary even with sub-millisecond jitter. This is visual frame
   * quantization only: stored timestamps and the audio delay stay unchanged.
   */
  captureScheduledFrame(
    previewCanvas: HTMLCanvasElement,
    wallTimeMs: number,
  ): HTMLCanvasElement | null {
    return this.captureFrame(previewCanvas, wallTimeMs, true)
  }

  private captureFrame(
    previewCanvas: HTMLCanvasElement,
    wallTimeMs: number,
    alreadyRateLimited: boolean,
  ): HTMLCanvasElement | null {
    if (this.disposed || !Number.isFinite(wallTimeMs)) return null

    // performance.now() is monotonic in production. If a synthetic/test clock
    // moves backwards, start a new epoch rather than ever returning a future
    // frame for the regressed target.
    if (
      this.lastStoredWallTimeMs !== null &&
      wallTimeMs < this.lastStoredWallTimeMs
    ) {
      this.clear()
    }

    // Ordinary capture() can be called from an uncapped 60/120 Hz rAF:
    // fixed capacity then still spans the full configured wall-clock delay.
    // A small tolerance avoids dropping every slightly-early 30 FPS paint.
    // Reset from the actual sample (no catch-up debt); timestamps and delayed
    // frame selection remain strict actual wall time, not this tolerance.
    const shouldStore =
      alreadyRateLimited ||
      this.lastStoredWallTimeMs === null ||
      wallTimeMs - this.lastStoredWallTimeMs >=
        FRAME_INTERVAL_MS - FRAME_CADENCE_TOLERANCE_MS

    if (shouldStore) {
      const slot = this.slots[this.nextSlot]
      slot.context.clearRect(0, 0, this.width, this.height)
      slot.context.drawImage(
        previewCanvas,
        0,
        0,
        previewCanvas.width / 2,
        previewCanvas.height,
        0,
        0,
        this.width,
        this.height,
      )
      slot.wallTimeMs = wallTimeMs
      this.nextSlot = (this.nextSlot + 1) % this.capacity
      this.firstWallTimeMs ??= wallTimeMs
      this.lastStoredWallTimeMs = wallTimeMs
    }

    if (!this.canDraw(wallTimeMs)) return null
    if (!alreadyRateLimited) {
      return this.findSnapshot(wallTimeMs - this.delayMs)?.canvas ?? null
    }
    const snapshot = this.findScheduledSnapshot(wallTimeMs)
    if (snapshot) this.lastScheduledSnapshotMs = snapshot.wallTimeMs
    return snapshot?.canvas ?? null
  }

  clear(): void {
    if (this.disposed) return
    for (const slot of this.slots) slot.wallTimeMs = null
    this.nextSlot = 0
    this.firstWallTimeMs = null
    this.lastStoredWallTimeMs = null
    this.lastScheduledSnapshotMs = null
  }

  dispose(): void {
    if (this.disposed) return
    this.clear()
    this.disposed = true
    for (const slot of this.slots) {
      slot.canvas.width = 0
      slot.canvas.height = 0
    }
  }

  private findSnapshot(targetWallTimeMs: number): FrameSlot | null {
    let selected: FrameSlot | null = null
    for (const slot of this.slots) {
      if (slot.wallTimeMs === null || slot.wallTimeMs > targetWallTimeMs) continue
      if (selected === null || slot.wallTimeMs > (selected.wallTimeMs ?? -Infinity)) {
        selected = slot
      }
    }
    return selected
  }

  private findScheduledSnapshot(wallTimeMs: number): FrameSlot | null {
    const target = wallTimeMs - this.delayMs
    const latest = Math.min(wallTimeMs, target + FRAME_INTERVAL_MS)
    let nearest: FrameSlot | null = null
    let next: FrameSlot | null = null
    for (const slot of this.slots) {
      const time = slot.wallTimeMs
      if (time === null || time > latest ||
        (this.lastScheduledSnapshotMs !== null && time < this.lastScheduledSnapshotMs)) continue
      const distance = Math.abs(time - target)
      const nearestDistance = nearest === null ? Infinity : Math.abs(nearest.wallTimeMs! - target)
      if (distance < nearestDistance ||
        (distance === nearestDistance && time < nearest!.wallTimeMs!)) nearest = slot
      if (this.lastScheduledSnapshotMs !== null && time > this.lastScheduledSnapshotMs &&
        (next === null || time < next.wallTimeMs!)) next = slot
    }
    // Follow source cadence while it is close to the real wall-clock target;
    // after an actual gap, re-anchor instead of playing a backlog of old frames.
    if (next && Math.abs(next.wallTimeMs! - target) <= FRAME_INTERVAL_MS) return next
    return nearest
  }
}
