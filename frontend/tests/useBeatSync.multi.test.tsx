import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRef, type MutableRefObject, type RefObject } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { useBeatSync } from '../src/hooks/useBeatSync'
import type { Segment } from '../src/types/api'

// Flag the React act() environment so state updates inside rAF flush correctly.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// ---- rAF control: capture the single callback so we can step frames manually.
type RafCb = (t: number) => void
let rafQueue: RafCb[] = []
let pendingSeeked: Array<() => void> = []
let inFrame = false
const realRaf = globalThis.requestAnimationFrame
const realCaf = globalThis.cancelAnimationFrame
beforeEach(() => {
  rafQueue = []
  pendingSeeked = []
  inFrame = false
  globalThis.requestAnimationFrame = ((cb: RafCb) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as unknown as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
})
afterEach(() => {
  globalThis.requestAnimationFrame = realRaf
  globalThis.cancelAnimationFrame = realCaf
})
function flushRaf() {
  const cbs = rafQueue
  rafQueue = []
  inFrame = true
  for (const cb of cbs) cb()
  inFrame = false
}
function step() {
  act(() => {
    flushRaf()
    const events = pendingSeeked
    pendingSeeked = []
    for (const dispatch of events) dispatch()
  })
}

// 5 contiguous 8-beat segments @ 120 BPM (0.5s/beat), 4s each.
// seg1 = [0,4)  padded window [0, 4.5)   -> loopStart 0
// seg3 = [8,12) padded window [7.5, 12.5) -> loopStart 7.5
function makeSegments(): Segment[] {
  return Array.from({ length: 5 }, (_, i) => {
    const start = i * 4
    return {
      index: i + 1,
      startTime: start,
      endTime: start + 4,
      type: 'dance',
      beats: Array.from({ length: 8 }, (_, k) => start + k * 0.5),
    }
  })
}

function makeVideo() {
  let current = 0
  const timeLog: number[] = []
  const video = document.createElement('video') as HTMLVideoElement & { __timeLog: number[] }
  // This harness advances playback frames, so model a playing media element.
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => current,
    set: (v: number) => {
      current = v
      timeLog.push(v)
      // Programmatic seeks made by the loop engine inside rAF settle with a
      // seeked event in a real <video>. Keep ordinary playback assignments
      // outside rAF silent so they are not mistaken for user scrubs.
      if (inFrame) {
        pendingSeeked.push(() => video.dispatchEvent(new Event('seeked')))
      }
    },
  })
  video.__timeLog = timeLog
  video.play = vi.fn(() => Promise.resolve()) as unknown as HTMLMediaElement['play']
  video.pause = vi.fn() as unknown as HTMLMediaElement['pause']
  return { video, timeLog }
}

interface Props {
  videoRef: RefObject<HTMLVideoElement>
  segments: Segment[]
  loop: boolean
  offset: number
  beatDuration: number
  loopMode: 'current' | 'front' | 'back' | 'single' | 'multi'
  loopSegmentIds: number[]
  active?: boolean
  forceLoopTargetRef?: MutableRefObject<number | null>
}
function Harness(props: Props) {
  useBeatSync(
    props.videoRef,
    props.segments,
    props.loop,
    props.offset,
    props.beatDuration,
    undefined,
    null,
    null,
    props.loopMode,
    props.loopSegmentIds,
    props.active ?? true,
    props.forceLoopTargetRef,
  )
  return null
}

function setup(props: Omit<Props, 'videoRef'>) {
  const videoRef = createRef<HTMLVideoElement>()
  const { video, timeLog } = makeVideo()
  videoRef.current = video
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => {
    root.render(<Harness {...props} videoRef={videoRef} />)
  })
  return { videoRef, video, timeLog, root, container }
}

// Advance the playhead in small steps, honouring any loop-back seek.
function drive(
  video: HTMLVideoElement & { __timeLog: number[] },
  timeLog: number[],
  fromT: number,
  frames: number,
  stepSize: number,
  onSeek?: (t: number) => void,
) {
  let position = fromT
  for (let i = 0; i < frames; i++) {
    position = Number((position + stepSize).toFixed(5))
    act(() => {
      video.currentTime = position
    })
    timeLog.length = 0
    step()
    for (const x of timeLog) onSeek?.(x)
    position = (video as unknown as { currentTime: number }).currentTime
  }
}

describe('useBeatSync — multi-segment loop (Part 2)', () => {
  it('current mode loops the locked beat with one beat of context on each side', () => {
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'current',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 5.1 // segment 2, beat 3
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    const loopBacks: number[] = []
    drive(video, timeLog, 5.1, 500, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.length).toBeGreaterThanOrEqual(3)
    expect(loopBacks.every((time) => Math.abs(time - 4.5) < 1e-3)).toBe(true)
    root.unmount()
    container.remove()
  })

  it('current mode re-locks to a new action after a genuine user seek', () => {
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'current',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 5.1
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    // Move to beat 6 (6.5s): the new three-beat window is 6.0..7.5.
    act(() => {
      video.currentTime = 6.6
      video.dispatchEvent(new Event('seeked'))
    })
    const loopBacks: number[] = []
    drive(video, timeLog, 6.6, 100, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 6) < 1e-3)).toBe(true)
    expect(loopBacks.some((time) => Math.abs(time - 4.5) < 1e-3)).toBe(false)
    root.unmount()
    container.remove()
  })

  it('front mode loops previous beat 8 through current beat 5', () => {
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'front',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 5.1
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    const loopBacks: number[] = []
    drive(video, timeLog, 5.1, 160, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 3.5) < 1e-3)).toBe(true)
    root.unmount()
    container.remove()
  })

  it('back mode loops current beat 4 through next beat 1', () => {
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'back',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 6
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    const loopBacks: number[] = []
    drive(video, timeLog, 6, 270, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 5.5) < 1e-3)).toBe(true)
    expect(loopBacks.some((time) => Math.abs(time - 3.5) < 1e-3)).toBe(false)
    root.unmount()
    container.remove()
  })

  it('switching focused modes during a lead-in keeps the selected section target', () => {
    const segments = makeSegments()
    const { videoRef, video, timeLog, root, container } = setup({
      segments,
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'front',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 5.1 // lock section 2
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    // The front loop has returned to section 1's beat 8 lead-in. Switching to
    // back must still mean "back half of selected section 2", not section 1.
    act(() => {
      video.currentTime = 3.6
      root.render(
        <Harness
          videoRef={videoRef}
          segments={segments}
          loop={true}
          offset={0}
          beatDuration={0.5}
          loopMode="back"
          loopSegmentIds={[]}
        />,
      )
    })
    const loopBacks: number[] = []
    drive(video, timeLog, 3.6, 500, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 5.5) < 1e-3)).toBe(true)
    expect(loopBacks.some((time) => Math.abs(time - 1.5) < 1e-3)).toBe(false)
    root.unmount()
    container.remove()
  })

  it('consumes a clicked single-loop target before the old target can clamp it back', () => {
    const forceLoopTargetRef = { current: null } as MutableRefObject<number | null>
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'single',
      loopSegmentIds: [],
      forceLoopTargetRef,
    })
    act(() => {
      video.currentTime = 1
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    forceLoopTargetRef.current = 3
    act(() => {
      video.currentTime = 8
    })
    timeLog.length = 0
    step()
    expect(forceLoopTargetRef.current).toBeNull()
    expect(timeLog.some((time) => Math.abs(time) < 1e-3)).toBe(false)

    const loopBacks: number[] = []
    drive(video, timeLog, 8, 1000, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 7.5) < 1e-3)).toBe(true)
    root.unmount()
    container.remove()
  })

  it('keeps an explicit target when rAF runs before seeked and the frame lands just before its boundary', () => {
    const forceLoopTargetRef = { current: null } as MutableRefObject<number | null>
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'single',
      loopSegmentIds: [],
      forceLoopTargetRef,
    })
    act(() => {
      video.currentTime = 1
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    // Real compressed video often lands a fraction before the requested 8.0s
    // boundary. Reproduce the failing browser order: rAF consumes target 3,
    // then the asynchronous seeked event arrives for a 7.999s decoded frame.
    forceLoopTargetRef.current = 3
    act(() => {
      video.currentTime = 7.999
    })
    step()
    expect(forceLoopTargetRef.current).toBeNull()
    act(() => {
      video.dispatchEvent(new Event('seeked'))
    })

    const loopBacks: number[] = []
    drive(video, timeLog, 7.999, 650, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 7.5) < 1e-3)).toBe(true)
    // Re-locking onto segment 2 would loop at 8.5s and cascade to 3.5s.
    expect(loopBacks.some((time) => Math.abs(time - 3.5) < 1e-3)).toBe(false)
    root.unmount()
    container.remove()
  })

  it('recovers a single-loop boundary even when the previous frame is already beyond it', () => {
    const forceLoopTargetRef = { current: null } as MutableRefObject<number | null>
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'single',
      loopSegmentIds: [],
      forceLoopTargetRef,
    })
    act(() => {
      video.currentTime = 13
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    forceLoopTargetRef.current = 3
    timeLog.length = 0
    step()
    expect(timeLog.some((time) => Math.abs(time - 7.5) < 1e-3)).toBe(true)
    root.unmount()
    container.remove()
  })

  it('merges contiguous selected segments into one padded loop block', () => {
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [2, 3],
    })
    act(() => {
      video.currentTime = 5
      video.dispatchEvent(new Event('seeked'))
    })
    step()
    const loopBacks: number[] = []
    drive(video, timeLog, 5, 2000, 0.01, (time) => loopBacks.push(time))
    expect(loopBacks.some((time) => Math.abs(time - 3.5) < 1e-3)).toBe(true)
    // It must not loop at the internal seam between segment 2 and segment 3.
    expect(loopBacks.some((time) => Math.abs(time - 7.5) < 1e-3)).toBe(false)
    root.unmount()
    container.remove()
  })

  it('cycles through the selected segments, wrapping last back to first', () => {
    // Select [1, 3]. Starting inside seg1, crossing seg1's padded loopEnd (4.5)
    // should seek to seg3's padded start (7.5); crossing seg3's padded loopEnd
    // (12.5) should wrap back to seg1's start (0).
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [1, 3],
    })
    act(() => {
      video.currentTime = 1.0
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    let sawSeg3Start = false
    let sawSeg1Start = false
    drive(video, timeLog, 1.0, 4000, 0.01, (x) => {
      if (Math.abs(x - 7.5) < 1e-3) sawSeg3Start = true
      if (Math.abs(x - 0) < 1e-3) sawSeg1Start = true
    })
    expect(sawSeg3Start).toBe(true)
    expect(sawSeg1Start).toBe(true)
    root.unmount()
    container.remove()
  })

  it('an explicit multi-mode list target re-anchors the very first block', () => {
    const forceLoopTargetRef = { current: null } as MutableRefObject<number | null>
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [3, 5],
      forceLoopTargetRef,
    })
    // Start on selected block 5 so the cursor is deliberately anchored there.
    act(() => {
      video.currentTime = 17
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    // Then click block 3 and reproduce rAF-before-seeked plus a slightly early
    // decoded landing. The first boundary must go 3 -> 5 (15.5s), not keep
    // playing through the gap until block 5 ends.
    forceLoopTargetRef.current = 3
    act(() => {
      video.currentTime = 7.999
    })
    step()
    act(() => {
      video.dispatchEvent(new Event('seeked'))
      video.currentTime = 12.51
    })
    timeLog.length = 0
    step()
    expect(timeLog.some((time) => Math.abs(time - 15.5) < 1e-3)).toBe(true)
    root.unmount()
    container.remove()
  })

  it('empty multi selection degrades to single-segment loop', () => {
    // loopMode 'multi' but no segments ticked -> behaves like single: loops the
    // segment the playhead is in (seg2 -> padded start 3.5), NOT 7.5/0.
    const { video, timeLog, root, container } = setup({
      segments: makeSegments(),
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [],
    })
    act(() => {
      video.currentTime = 6.0
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    let sawCurrent = false
    let sawMulti = false
    drive(video, timeLog, 6.0, 3000, 0.01, (x) => {
      if (Math.abs(x - 3.5) < 1e-3) sawCurrent = true
      if (Math.abs(x - 7.5) < 1e-3) sawMulti = true
    })
    expect(sawCurrent).toBe(true)
    expect(sawMulti).toBe(false)
    root.unmount()
    container.remove()
  })

  it('manual seek re-anchors the cursor onto the selected segment under the playhead', () => {
    // After looping seg1->seg3, a user seek into the seg1 area should NOT jump
    // to seg3's start on the next frame; the engine waits for the next loopEnd.
    const segs = makeSegments()
    const { video, timeLog, root, container } = setup({
      segments: segs,
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [1, 3],
    })
    act(() => {
      video.currentTime = 1.0
      video.dispatchEvent(new Event('seeked'))
    })
    step()
    // Get into the multi loop once so a target/cursor exist.
    drive(video, timeLog, 1.0, 2000, 0.01)
    // Manual seek back into seg1.
    act(() => {
      video.currentTime = 2.0
      video.dispatchEvent(new Event('seeked'))
    })
    timeLog.length = 0
    step()
    // Immediately after the manual seek the engine must not have sought to
    // either selected loop start on its own (it waits for the next loopEnd).
    expect(
      timeLog.some((x) => Math.abs(x - 7.5) < 1e-3 || Math.abs(x - 0) < 1e-3),
    ).toBe(false)
    root.unmount()
    container.remove()
  })

  it('switching multi to single starts a fresh loop on the playhead segment', () => {
    const segments = makeSegments()
    const { videoRef, video, timeLog, root, container } = setup({
      segments,
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'multi',
      loopSegmentIds: [1, 3],
    })
    act(() => {
      video.currentTime = 1
      video.dispatchEvent(new Event('seeked'))
    })
    step()

    // Finish the first selected block so multi-loop moves the playhead to seg3.
    act(() => {
      video.currentTime = 4.51
    })
    timeLog.length = 0
    step()
    expect(video.currentTime).toBeCloseTo(7.5)

    // Switch modes without a seeked event. Single-loop must re-lock to seg3,
    // not retain multi-loop's old seg1 target.
    act(() => {
      video.currentTime = 9
      root.render(
        <Harness
          videoRef={videoRef}
          segments={segments}
          loop={true}
          offset={0}
          beatDuration={0.5}
          loopMode="single"
          loopSegmentIds={[1, 3]}
        />,
      )
    })

    const loopBacks: number[] = []
    drive(video, timeLog, 9, 1000, 0.01, (x) => loopBacks.push(x))
    expect(loopBacks.some((x) => Math.abs(x - 7.5) < 1e-3)).toBe(true)
    expect(loopBacks.some((x) => Math.abs(x) < 1e-3)).toBe(false)

    root.unmount()
    container.remove()
  })

  it('an explicitly inactive engine issues no loop seek', () => {
    // When `active=false` the engine must only keep prevTime fresh — driving the
    // playhead well past seg1's loopEnd must NOT produce any seek.
    const segs = makeSegments()
    const { video, timeLog, root, container } = setup({
      segments: segs,
      loop: true,
      offset: 0,
      beatDuration: 0.5,
      loopMode: 'single',
      loopSegmentIds: [],
      active: false,
    })
    act(() => {
      video.currentTime = 1.0
      video.dispatchEvent(new Event('seeked'))
    })
    step()
    let sought = false
    drive(video, timeLog, 1.0, 2000, 0.01, (x) => {
      if (timeLog.length > 0) sought = true
    })
    expect(sought).toBe(false)
    root.unmount()
    container.remove()
  })
})
