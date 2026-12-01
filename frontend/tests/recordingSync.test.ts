import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BoundedTeacherFrameHistory,
  MAX_RECORDING_DELAY_MS,
  RECORDING_SYNC_STORAGE_KEY,
  normalizeRecordingDelayMs,
  readRecordingDelay,
  writeRecordingDelay,
} from '../src/utils/recordingSync'

type SnapshotCanvas = HTMLCanvasElement & { copiedFrame?: string }

const originalGetContext = HTMLCanvasElement.prototype.getContext
let createdCanvases: SnapshotCanvas[]
let drawImageCalls: unknown[][]

beforeEach(() => {
  window.localStorage.removeItem(RECORDING_SYNC_STORAGE_KEY)
  createdCanvases = []
  drawImageCalls = []

  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: function getContext(this: SnapshotCanvas) {
      const canvas = this
      createdCanvases.push(canvas)
      return {
        clearRect: vi.fn(),
        drawImage: vi.fn((source: SnapshotCanvas, ...args: unknown[]) => {
          canvas.copiedFrame = source.copiedFrame
          drawImageCalls.push([source, ...args])
        }),
      }
    },
  })
})

afterEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: originalGetContext,
  })
  vi.restoreAllMocks()
})

function preview(frame: string): SnapshotCanvas {
  const canvas = document.createElement('canvas') as SnapshotCanvas
  canvas.width = 1280
  canvas.height = 720
  canvas.copiedFrame = frame
  return canvas
}

describe('recording delay normalization and persistence', () => {
  it('rounds and clamps finite delays, and rejects non-finite values', () => {
    expect(normalizeRecordingDelayMs(-10)).toBe(0)
    expect(normalizeRecordingDelayMs(0.49)).toBe(0)
    expect(normalizeRecordingDelayMs(0.5)).toBe(1)
    expect(normalizeRecordingDelayMs(123.6)).toBe(124)
    expect(normalizeRecordingDelayMs(500.9)).toBe(MAX_RECORDING_DELAY_MS)
    expect(normalizeRecordingDelayMs(Number.NaN)).toBe(0)
    expect(normalizeRecordingDelayMs(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('stores independent values for actual camera ids and the default camera', () => {
    writeRecordingDelay('', 41.6)
    writeRecordingDelay('iphone-camera', 127.6)
    writeRecordingDelay('mac-camera', 600)

    expect(readRecordingDelay('')).toBe(42)
    expect(readRecordingDelay('iphone-camera')).toBe(128)
    expect(readRecordingDelay('mac-camera')).toBe(500)
    expect(readRecordingDelay('unknown-camera')).toBe(0)
    expect(JSON.parse(localStorage.getItem(RECORDING_SYNC_STORAGE_KEY)!)).toEqual({
      default: 42,
      'iphone-camera': 128,
      'mac-camera': 500,
    })
  })

  it('returns zero for malformed maps or values and recovers on the next write', () => {
    localStorage.setItem(RECORDING_SYNC_STORAGE_KEY, '{bad json')
    expect(readRecordingDelay('iphone-camera')).toBe(0)

    writeRecordingDelay('iphone-camera', 90)
    expect(readRecordingDelay('iphone-camera')).toBe(90)

    localStorage.setItem(
      RECORDING_SYNC_STORAGE_KEY,
      JSON.stringify({
        'iphone-camera': '120',
        'mac-camera': null,
        huge: 999,
        negative: -20,
      }),
    )
    expect(readRecordingDelay('iphone-camera')).toBe(0)
    expect(readRecordingDelay('mac-camera')).toBe(0)
    expect(readRecordingDelay('huge')).toBe(500)
    expect(readRecordingDelay('negative')).toBe(0)
  })

  it('treats storage access failures as a non-fatal zero/default', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    expect(readRecordingDelay('iphone-camera')).toBe(0)
    expect(() => writeRecordingDelay('iphone-camera', 100)).not.toThrow()
  })
})

describe('BoundedTeacherFrameHistory', () => {
  it('copies only the preview left half and becomes drawable at first-frame + delay', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('wall=100')

    expect(history.capacity).toBe(Math.ceil(500 / (1000 / 30)) + 3)
    expect(createdCanvases).toHaveLength(history.capacity)
    expect(history.readyAtMs).toBeNull()
    expect(history.capture(source, 100)).toBeNull()
    expect(history.readyAtMs).toBe(600)
    expect(history.canDraw(599.999)).toBe(false)

    source.copiedFrame = 'wall=600'
    const delayed = history.capture(source, 600) as SnapshotCanvas
    expect(history.canDraw(600)).toBe(true)
    expect(delayed.copiedFrame).toBe('wall=100')
    expect(drawImageCalls[0]).toEqual([
      source,
      0,
      0,
      640,
      720,
      0,
      0,
      640,
      720,
    ])
  })

  it('selects the latest snapshot at or before the strict wall-clock target', () => {
    const history = new BoundedTeacherFrameHistory(100, 640, 720)
    const source = preview('wall=0')
    history.capture(source, 0)
    source.copiedFrame = 'wall=80'
    history.capture(source, 80)

    source.copiedFrame = 'wall=150'
    expect((history.capture(source, 150) as SnapshotCanvas).copiedFrame).toBe('wall=0')
    source.copiedFrame = 'wall=180'
    expect((history.capture(source, 180) as SnapshotCanvas).copiedFrame).toBe('wall=80')
  })

  it('uses the newest available old frame when sampling has gaps', () => {
    const history = new BoundedTeacherFrameHistory(100, 640, 720)
    const source = preview('wall=0')
    history.capture(source, 0)
    source.copiedFrame = 'wall=40'
    history.capture(source, 40)
    source.copiedFrame = 'wall=250'

    expect((history.capture(source, 250) as SnapshotCanvas).copiedFrame).toBe('wall=40')
  })

  it('follows monotonic wall time across loop-like media resets', () => {
    const history = new BoundedTeacherFrameHistory(100, 640, 720)
    const source = preview('wall=0 media=8.00')
    history.capture(source, 0)
    source.copiedFrame = 'wall=40 media=8.04'
    history.capture(source, 40)
    source.copiedFrame = 'wall=80 media=8.08'
    history.capture(source, 80)
    source.copiedFrame = 'wall=120 media=8.00 loop'
    history.capture(source, 120)

    source.copiedFrame = 'wall=160 media=8.04'
    expect((history.capture(source, 160) as SnapshotCanvas).copiedFrame).toBe(
      'wall=40 media=8.04',
    )
    source.copiedFrame = 'wall=220 media=8.10'
    expect((history.capture(source, 220) as SnapshotCanvas).copiedFrame).toBe(
      'wall=120 media=8.00 loop',
    )
  })

  it('stays fixed-size over thousands of frames, including an uncapped caller', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame=0')
    const slotCount = createdCanvases.length
    let result: HTMLCanvasElement | null = null

    for (let index = 0; index < 5_000; index += 1) {
      source.copiedFrame = `frame=${index}`
      result = history.capture(source, index)
    }

    expect(slotCount).toBe(18)
    expect(createdCanvases).toHaveLength(slotCount)
    expect(result).not.toBeNull()
    expect(drawImageCalls.length).toBeLessThan(200)
  })

  it('retains every nominal 30 FPS frame with sub-millisecond paint jitter', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('frame=0')
    let seed = 0x5eed
    let maxTargetUndershootMs = 0

    for (let index = 0; index < 900; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const wallTime = 100 + index * (1000 / 30) + (seed / 2 ** 32) * 0.8 - 0.4
      source.copiedFrame = `wall=${wallTime}`
      const delayed = history.capture(source, wallTime) as SnapshotCanvas | null
      if (wallTime >= history.readyAtMs!) {
        expect(delayed).not.toBeNull()
        const snapshotTime = Number(delayed!.copiedFrame!.slice('wall='.length))
        expect(snapshotTime).toBeLessThanOrEqual(wallTime - 200)
        maxTargetUndershootMs = Math.max(maxTargetUndershootMs, wallTime - 200 - snapshotTime)
      }
    }

    expect(drawImageCalls).toHaveLength(900)
    expect(maxTargetUndershootMs).toBeLessThan(35)
    expect(createdCanvases).toHaveLength(history.capacity)
  })

  it.each([60, 120])('caps an uncapped %s Hz caller near 30 stored FPS without losing delay coverage', (fps) => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame=0')
    let seed = 0x5eed
    let maxTargetUndershootMs = 0

    for (let index = 0; index <= fps * 10; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const wallTime = 100 + index * (1000 / fps) + (seed / 2 ** 32) * 0.8 - 0.4
      source.copiedFrame = `wall=${wallTime}`
      const delayed = history.capture(source, wallTime) as SnapshotCanvas | null
      if (wallTime >= history.readyAtMs!) {
        expect(delayed).not.toBeNull()
        const snapshotTime = Number(delayed!.copiedFrame!.slice('wall='.length))
        expect(snapshotTime).toBeLessThanOrEqual(wallTime - 500)
        maxTargetUndershootMs = Math.max(maxTargetUndershootMs, wallTime - 500 - snapshotTime)
      }
    }

    expect(drawImageCalls).toHaveLength(301)
    expect(maxTargetUndershootMs).toBeLessThan(35)
    expect(createdCanvases).toHaveLength(18)
  })

  it('does not burst or catch up immediately after a late sample near the next deadline', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('wall=0')
    for (const wallTime of [0, 66, 66.7, 67, 68, 80, 90, 98, 99]) {
      source.copiedFrame = `wall=${wallTime}`
      history.capture(source, wallTime)
    }
    expect(drawImageCalls).toHaveLength(3)
    expect(createdCanvases.filter((canvas) => canvas.copiedFrame).map((canvas) => canvas.copiedFrame))
      .toEqual(['wall=0', 'wall=66', 'wall=99'])
  })

  it('allows only sub-millisecond cadence tolerance and never fills missed historical frames', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('wall=0')
    history.capture(source, 0)
    source.copiedFrame = 'wall=32'
    history.capture(source, 32)
    expect(drawImageCalls).toHaveLength(1)
    source.copiedFrame = 'wall=32.5'
    history.capture(source, 32.5)
    expect(drawImageCalls).toHaveLength(2)

    source.copiedFrame = 'wall=1000'
    history.capture(source, 1000)
    expect(drawImageCalls).toHaveLength(3)
    history.capture(source, 1000)
    history.capture(source, 1000.7)
    expect(drawImageCalls).toHaveLength(3)
  })

  it('starts a new actual-wall-clock epoch when the supplied clock moves backwards', () => {
    const history = new BoundedTeacherFrameHistory(100, 640, 720)
    const source = preview('wall=100')
    history.capture(source, 100)
    source.copiedFrame = 'wall=200'
    expect((history.capture(source, 200) as SnapshotCanvas).copiedFrame).toBe('wall=100')

    source.copiedFrame = 'wall=80 epoch=2'
    expect(history.capture(source, 80)).toBeNull()
    expect(history.readyAtMs).toBe(180)
    expect(history.canDraw(179.99)).toBe(false)
    source.copiedFrame = 'wall=180 epoch=2'
    expect((history.capture(source, 180) as SnapshotCanvas).copiedFrame).toBe('wall=80 epoch=2')
  })

  it.each([2, 5])('keeps every already-limited 30 FPS paint with ±%s ms draw-cost jitter', (jitterMs) => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame=0')
    let seed = 0x5eed
    let maxTargetUndershootMs = 0

    for (let index = 0; index < 900; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const wallTime = 100 + index * (1000 / 30) + (seed / 2 ** 32) * jitterMs * 2 - jitterMs
      source.copiedFrame = `wall=${wallTime}`
      const delayed = history.captureScheduledFrame(source, wallTime) as SnapshotCanvas | null
      if (wallTime >= history.readyAtMs!) {
        expect(delayed).not.toBeNull()
        const snapshotTime = Number(delayed!.copiedFrame!.slice('wall='.length))
        expect(snapshotTime).toBeLessThanOrEqual(wallTime)
        maxTargetUndershootMs = Math.max(maxTargetUndershootMs, Math.abs(wallTime - 500 - snapshotTime))
      }
    }

    expect(drawImageCalls).toHaveLength(900)
    expect(maxTargetUndershootMs).toBeLessThanOrEqual(1000 / 30)
    expect(createdCanvases).toHaveLength(18)
  })

  it('preserves actual-wall delay coverage for a 30 FPS schedule quantized onto 144 Hz rAF', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame=0')
    let seed = 0x5eed
    let previousRafTime: number | null = null
    const quantizedIntervals = new Set<number>()

    for (let index = 0; index < 900; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const rafTime = Math.ceil(index * 144 / 30) * (1000 / 144)
      if (previousRafTime !== null) quantizedIntervals.add(Math.round((rafTime - previousRafTime) * 1000))
      previousRafTime = rafTime
      const wallTime = 100 + rafTime + (seed / 2 ** 32) * 10 - 5
      source.copiedFrame = `wall=${wallTime}`
      const delayed = history.captureScheduledFrame(source, wallTime) as SnapshotCanvas | null
      if (wallTime >= history.readyAtMs!) {
        expect(delayed).not.toBeNull()
        const snapshotTime = Number(delayed!.copiedFrame!.slice('wall='.length))
        expect(snapshotTime).toBeLessThanOrEqual(wallTime)
        expect(Math.abs(wallTime - 500 - snapshotTime)).toBeLessThanOrEqual(1000 / 30)
      }
    }

    expect(quantizedIntervals).toEqual(new Set([27778, 34722]))
    expect(drawImageCalls).toHaveLength(900)
    expect(createdCanvases).toHaveLength(18)
  })

  it.each([150, 200, 500])('presents consecutive scheduled frames at %s ms, not jitter-induced hold/skip pairs', (delayMs) => {
    for (const jitterMs of [0.4, 2, 5]) {
      const history = new BoundedTeacherFrameHistory(delayMs, 640, 720)
      const source = preview('0')
      let seed = 0x5eed
      let previousFrame: number | null = null
      const times: number[] = []
      for (let index = 0; index < 900; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const now = 100 + index * (1000 / 30) + (seed / 2 ** 32 * 2 - 1) * jitterMs
        times.push(now)
        source.copiedFrame = String(index)
        const delayed = history.captureScheduledFrame(source, now) as SnapshotCanvas | null
        if (!delayed) continue
        const frame = Number(delayed.copiedFrame)
        if (previousFrame !== null) expect(frame - previousFrame).toBe(1)
        expect(Math.abs(now - delayMs - times[frame])).toBeLessThanOrEqual(1000 / 30)
        expect(times[frame]).toBeLessThanOrEqual(now)
        previousFrame = frame
      }
      expect(previousFrame).not.toBeNull()
      history.dispose()
    }
  })

  it('does not introduce half-frame ambiguity at 150 ms on a 144 Hz display', () => {
    const history = new BoundedTeacherFrameHistory(150, 640, 720)
    const source = preview('0')
    let seed = 0x5eed
    let previousFrame: number | null = null
    for (let index = 0; index < 900; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const now = 100 + Math.ceil(index * 144 / 30) * (1000 / 144) +
        (seed / 2 ** 32 * 2 - 1) * 5
      source.copiedFrame = String(index)
      const delayed = history.captureScheduledFrame(source, now) as SnapshotCanvas | null
      if (!delayed) continue
      const frame = Number(delayed.copiedFrame)
      if (previousFrame !== null) expect(frame - previousFrame).toBe(1)
      previousFrame = frame
    }
    expect(previousFrame).not.toBeNull()
  })

  it('quantizes a one-millisecond scheduled delay without selecting a future frame', () => {
    const history = new BoundedTeacherFrameHistory(1, 640, 720)
    const source = preview('wall=100')
    expect(history.captureScheduledFrame(source, 100)).toBeNull()
    source.copiedFrame = 'wall=100.5'
    expect(history.captureScheduledFrame(source, 100.5)).toBeNull()
    expect(history.readyAtMs).toBe(101)

    for (const now of [133.3, 166.7, 200, 233.3]) {
      source.copiedFrame = `wall=${now}`
      const delayed = history.captureScheduledFrame(source, now) as SnapshotCanvas
      const snapshotTime = Number(delayed.copiedFrame!.slice('wall='.length))
      expect(snapshotTime).toBe(now)
      expect(snapshotTime).toBeLessThanOrEqual(now)
      expect(Math.abs(snapshotTime - (now - 1))).toBeLessThanOrEqual(1000 / 30)
    }
  })

  it.each([150, 200, 500])('keeps bounded phase and chronological presentation on a 59.94 Hz display at %s ms', (delayMs) => {
    const history = new BoundedTeacherFrameHistory(delayMs, 640, 720)
    const source = preview('0')
    const frameMs = 1000 / 30
    let deadline: number | null = null
    let seed = 0x5eed
    let index = 0
    let previousFrame: number | null = null
    let heldFrames = 0
    const storedTimes: number[] = []
    for (let callback = 0; index < 900; callback += 1) {
      const rafTime = 100 + callback * (1000 / 59.94)
      if (deadline !== null && rafTime + 0.5 < deadline) continue
      deadline = deadline === null ? rafTime + frameMs : deadline + frameMs
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const now = rafTime + (seed / 2 ** 32 * 2 - 1) * 5
      storedTimes.push(now)
      source.copiedFrame = String(index)
      index += 1
      const delayed = history.captureScheduledFrame(source, now) as SnapshotCanvas | null
      if (!delayed) continue
      const frame = Number(delayed.copiedFrame)
      if (previousFrame !== null) {
        const progress = frame - previousFrame
        expect(progress).toBeGreaterThanOrEqual(0)
        expect(progress).toBeLessThanOrEqual(1)
        if (progress === 0) heldFrames += 1
      }
      expect(storedTimes[frame]).toBeLessThanOrEqual(now)
      expect(Math.abs(storedTimes[frame] - (now - delayMs))).toBeLessThanOrEqual(frameMs)
      previousFrame = frame
    }
    // One cadence-phase adjustment is possible for half-frame delays;
    // hundreds of alternating hold/skip transitions are not.
    expect(heldFrames).toBeLessThanOrEqual(1)
    expect(previousFrame).not.toBeNull()
    history.dispose()
  })

  it('reuses only real old snapshots across a long stall, without inventing one-frame accuracy', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('wall=100')
    const realFrames = [100, 133, 166, 200, 233, 266, 300]
    for (const now of realFrames) {
      source.copiedFrame = `wall=${now}`
      history.captureScheduledFrame(source, now)
    }
    expect(drawImageCalls).toHaveLength(realFrames.length)

    for (const now of [1000, 1033, 1066]) {
      source.copiedFrame = `wall=${now}`
      const delayed = history.captureScheduledFrame(source, now) as SnapshotCanvas
      const snapshotTime = Number(delayed.copiedFrame!.slice('wall='.length))
      expect(snapshotTime).toBe(300)
      expect(snapshotTime).toBeLessThanOrEqual(now)
      // The target lies in a real missing-frame gap. Do not assert a false
      // absolute one-frame bound when the necessary source image is absent.
      expect(now - 200 - snapshotTime).toBeGreaterThan(1000 / 30)
    }
    expect(drawImageCalls).toHaveLength(realFrames.length + 3)
  })

  it('clear resets an already-used scheduled presentation cursor as well as the warmup', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('old')
    for (const now of [1000, 1100, 1200, 1300, 1400]) {
      source.copiedFrame = `old=${now}`
      history.captureScheduledFrame(source, now)
    }
    const slotCount = createdCanvases.length
    history.clear()
    source.copiedFrame = 'new=100'
    expect(history.captureScheduledFrame(source, 100)).toBeNull()
    expect(history.readyAtMs).toBe(300)
    source.copiedFrame = 'new=300'
    expect((history.captureScheduledFrame(source, 300) as SnapshotCanvas).copiedFrame).toBe('new=100')
    expect(createdCanvases).toHaveLength(slotCount)
  })

  it('scheduled capture neither invents missing frames nor retains an old clock epoch', () => {
    const history = new BoundedTeacherFrameHistory(200, 640, 720)
    const source = preview('wall=100')
    history.captureScheduledFrame(source, 100)
    source.copiedFrame = 'wall=133'
    history.captureScheduledFrame(source, 133)
    source.copiedFrame = 'wall=1000'
    const delayed = history.captureScheduledFrame(source, 1000) as SnapshotCanvas
    expect(delayed.copiedFrame).toBe('wall=133')
    expect(drawImageCalls).toHaveLength(3)

    source.copiedFrame = 'wall=80 epoch=2'
    expect(history.captureScheduledFrame(source, 80)).toBeNull()
    expect(history.readyAtMs).toBe(280)
    expect(history.canDraw(279.9)).toBe(false)
    source.copiedFrame = 'wall=280 epoch=2'
    expect((history.captureScheduledFrame(source, 280) as SnapshotCanvas).copiedFrame).toBe('wall=80 epoch=2')
    expect(drawImageCalls).toHaveLength(5)
  })

  it('scheduled capture fails closed if a misconfigured uncapped caller overwrites delay coverage', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame=0')
    for (let index = 0; index <= 120; index += 1) {
      const wallTime = index * (1000 / 120)
      source.copiedFrame = `wall=${wallTime}`
      const delayed = history.captureScheduledFrame(source, wallTime)
      if (wallTime >= 500) {
        expect(delayed).toBeNull()
        expect(history.canDraw(wallTime)).toBe(false)
      }
    }
    expect(createdCanvases).toHaveLength(18)
    expect(drawImageCalls).toHaveLength(121)
  })

  it('does not let a prior scheduled cursor bypass overwritten delay coverage and recovers once coverage returns', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('wall=0')
    let delayed: HTMLCanvasElement | null = null
    for (let index = 0; index <= 18; index += 1) {
      const now = index * (1000 / 30)
      source.copiedFrame = `wall=${now}`
      delayed = history.captureScheduledFrame(source, now)
    }
    expect(delayed).not.toBeNull()

    for (let index = 1; index <= 120; index += 1) {
      const now = 600 + index * (1000 / 120)
      source.copiedFrame = `wall=${now}`
      delayed = history.captureScheduledFrame(source, now)
      if (now >= 1100) {
        expect(delayed).toBeNull()
        expect(history.canDraw(now)).toBe(false)
      }
    }

    for (let index = 1; index <= 20; index += 1) {
      const now = 1600 + index * (1000 / 30)
      source.copiedFrame = `wall=${now}`
      delayed = history.captureScheduledFrame(source, now)
    }
    expect(delayed).not.toBeNull()
    expect(history.canDraw(1600 + 20 * (1000 / 30))).toBe(true)
    expect(createdCanvases).toHaveLength(history.capacity)
  })

  it('clear starts a fresh warmup epoch without reallocating slots', () => {
    const history = new BoundedTeacherFrameHistory(100, 640, 720)
    const source = preview('before-seek')
    history.capture(source, 0)
    expect(history.capture(source, 100)).not.toBeNull()
    const slotCount = createdCanvases.length

    history.clear()
    expect(history.readyAtMs).toBeNull()
    expect(history.canDraw(200)).toBe(false)
    source.copiedFrame = 'after-seek'
    expect(history.capture(source, 200)).toBeNull()
    expect((history.capture(source, 300) as SnapshotCanvas).copiedFrame).toBe('after-seek')
    expect(createdCanvases).toHaveLength(slotCount)
  })

  it('releases every slot canvas and dispose is idempotent', () => {
    const history = new BoundedTeacherFrameHistory(500, 640, 720)
    const source = preview('frame')
    history.capture(source, 0)
    const slots = [...createdCanvases]

    history.dispose()
    history.dispose()

    expect(slots.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true)
    expect(history.readyAtMs).toBeNull()
    expect(history.canDraw(1_000)).toBe(false)
    expect(history.capture(source, 1_000)).toBeNull()
    expect(history.captureScheduledFrame(source, 1_000)).toBeNull()
  })
})
