import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WaveformTimeline, {
  clampTimelineTime,
  timeFromClientX,
  timelinePercent,
  waveformPath,
} from '../src/components/WaveformTimeline'
import type { ABLoop, Segment } from '../src/types/api'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const segments: Segment[] = Array.from({ length: 3 }, (_, index) => ({
  index: index + 1,
  startTime: index * 4,
  endTime: index * 4 + 4,
  type: 'dance',
  beats: Array.from({ length: 8 }, (_, beat) => index * 4 + beat * 0.5),
}))

const validAB: ABLoop = {
  enabled: false,
  aTime: 2,
  bTime: 6,
  aBeat: 5,
  bBeat: 13,
}

interface SetupOptions {
  currentTime?: number
  duration?: number
  abLoop?: ABLoop | null
  abActive?: boolean
}

function setup(options: SetupOptions = {}) {
  const props = {
    onSeekTime: vi.fn(),
    onSetA: vi.fn(),
    onSetB: vi.fn(),
    onMoveABPoint: vi.fn(),
    onToggleAB: vi.fn(),
    onClearAB: vi.fn(),
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => {
    root.render(
      <WaveformTimeline
        currentTime={options.currentTime ?? 3}
        duration={options.duration ?? 12}
        peaks={[0.2, 0.8, 0.5, 1]}
        segments={segments}
        abLoop={options.abLoop ?? null}
        abActive={options.abActive ?? false}
        {...props}
      />,
    )
  })
  const timeline = container.querySelector('[role="slider"]') as HTMLDivElement
  Object.defineProperty(timeline, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 100,
      y: 0,
      left: 100,
      right: 500,
      top: 0,
      bottom: 80,
      width: 400,
      height: 80,
      toJSON: () => ({}),
    }),
  })
  return { container, root, timeline, ...props }
}

function pointerEvent(
  type: string,
  clientX: number,
  pointerId = 1,
  pointerType = 'mouse',
  clientY = 0,
) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    isPrimary: { value: true },
  })
  return event
}

function button(container: HTMLElement, text: string) {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === text,
  ) as HTMLButtonElement
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('WaveformTimeline helpers', () => {
  it('maps and clamps pointer positions without producing NaN', () => {
    expect(timeFromClientX(200, 100, 400, 100)).toBe(25)
    expect(timeFromClientX(0, 100, 400, 100)).toBe(0)
    expect(timeFromClientX(900, 100, 400, 100)).toBe(100)
    expect(timeFromClientX(200, 100, 0, 100)).toBe(0)
    expect(clampTimelineTime(Number.NaN, 100)).toBe(0)
    expect(timelinePercent(2, 12)).toBeCloseTo(16.6667, 3)
  })

  it('builds one compact symmetric SVG path instead of one DOM node per peak', () => {
    const path = waveformPath([0, 0.5, 1])
    expect(path.startsWith('M ')).toBe(true)
    expect(path.endsWith(' Z')).toBe(true)
    expect(path).toContain('500.00,28.00')
  })
})

describe('WaveformTimeline interaction', () => {
  it('scrubs continuously with one primary pointer and clamps at both ends', () => {
    const { timeline, onSeekTime } = setup({ duration: 100 })
    act(() => timeline.dispatchEvent(pointerEvent('pointerdown', 200)))
    expect(onSeekTime).toHaveBeenLastCalledWith(25)
    act(() => timeline.dispatchEvent(pointerEvent('pointermove', 700)))
    expect(onSeekTime).toHaveBeenLastCalledWith(100)
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', 50)))
    expect(onSeekTime).toHaveBeenLastCalledWith(0)
    const callsAfterRelease = onSeekTime.mock.calls.length
    act(() => timeline.dispatchEvent(pointerEvent('pointermove', 300)))
    expect(onSeekTime).toHaveBeenCalledTimes(callsAfterRelease)
  })

  it('does not seek when a touch gesture turns into vertical page scrolling', () => {
    const { timeline, onSeekTime } = setup({ duration: 100 })
    act(() => timeline.dispatchEvent(pointerEvent('pointerdown', 200, 1, 'touch', 10)))
    expect(onSeekTime).not.toHaveBeenCalled()
    act(() => timeline.dispatchEvent(pointerEvent('pointermove', 204, 1, 'touch', 40)))
    act(() => timeline.dispatchEvent(pointerEvent('pointercancel', 204, 1, 'touch', 40)))
    expect(onSeekTime).not.toHaveBeenCalled()
  })

  it('seeks on a touch tap and scrubs after a horizontal intent threshold', () => {
    const tapped = setup({ duration: 100 })
    act(() => tapped.timeline.dispatchEvent(pointerEvent('pointerdown', 200, 1, 'touch', 10)))
    act(() => tapped.timeline.dispatchEvent(pointerEvent('pointerup', 200, 1, 'touch', 10)))
    expect(tapped.onSeekTime).toHaveBeenLastCalledWith(25)

    const dragged = setup({ duration: 100 })
    act(() => dragged.timeline.dispatchEvent(pointerEvent('pointerdown', 200, 2, 'touch', 10)))
    act(() => dragged.timeline.dispatchEvent(pointerEvent('pointermove', 250, 2, 'touch', 12)))
    expect(dragged.onSeekTime).toHaveBeenLastCalledWith(37.5)
    act(() => dragged.timeline.dispatchEvent(pointerEvent('pointerup', 300, 2, 'touch', 12)))
    expect(dragged.onSeekTime).toHaveBeenLastCalledWith(50)
  })

  it('keeps slider keyboard access for arrows, Home and End', () => {
    const { timeline, onSeekTime } = setup({ currentTime: 3, duration: 12 })
    act(() => timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(onSeekTime).toHaveBeenLastCalledWith(3.12)
    act(() => timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })))
    expect(onSeekTime).toHaveBeenLastCalledWith(0)
    act(() => timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(onSeekTime).toHaveBeenLastCalledWith(12)
    expect(timeline.getAttribute('aria-valuenow')).toBe('3')
  })

  it('places A/B and the selected range on the shared media timeline', () => {
    const { container } = setup({ abLoop: validAB })
    const selection = container.querySelector('[data-testid="ab-selection"]') as HTMLElement
    const a = container.querySelector('[data-testid="ab-marker-a"]') as HTMLElement
    const b = container.querySelector('[data-testid="ab-marker-b"]') as HTMLElement
    expect(Number(selection.dataset.startPercent)).toBeCloseTo(16.6667, 3)
    expect(Number(selection.dataset.endPercent)).toBe(50)
    expect(Number(a.dataset.timePercent)).toBeCloseTo(16.6667, 3)
    expect(Number(b.dataset.timePercent)).toBe(50)
  })

  it('does not pretend the opposite boundary exists after only one point is set', () => {
    const incomplete = { ...validAB, bTime: validAB.aTime, bBeat: validAB.aBeat }
    const { container } = setup({ abLoop: incomplete })
    expect(container.querySelector('[data-testid="ab-selection"]')).toBeNull()
    expect(container.querySelector('[data-testid="ab-marker-draft"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="ab-marker-a"]')).toBeNull()
    expect(button(container, 'A↔B').disabled).toBe(true)
    expect(container.textContent).toContain('请移动播放头再设置另一端')
  })

  it('keeps marker and AB-button gestures isolated from background seeking', () => {
    const { container, timeline, onSeekTime, onMoveABPoint, onToggleAB, onSetA } = setup({
      abLoop: validAB,
    })
    const marker = container.querySelector('[data-testid="ab-marker-a"]') as HTMLButtonElement
    act(() => marker.dispatchEvent(pointerEvent('pointerdown', 167)))
    act(() => timeline.dispatchEvent(pointerEvent('pointermove', 300)))
    expect(onMoveABPoint).not.toHaveBeenCalled()
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', 300)))
    expect(onMoveABPoint).toHaveBeenLastCalledWith('a', 5.99)
    expect(onSeekTime).not.toHaveBeenCalled()

    act(() => button(container, '设 A').click())
    act(() => button(container, 'A↔B').click())
    expect(onSetA).toHaveBeenCalledTimes(1)
    expect(onToggleAB).toHaveBeenCalledTimes(1)
    expect(onSeekTime).not.toHaveBeenCalled()
  })

  it('does not move an AB boundary when its wide touch target is only tapped', () => {
    const { container, timeline, onMoveABPoint, onSeekTime } = setup({ abLoop: validAB })
    const marker = container.querySelector('[data-testid="ab-marker-a"]') as HTMLButtonElement
    act(() => marker.dispatchEvent(pointerEvent('pointerdown', 180, 7, 'touch', 20)))
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', 180, 7, 'touch', 20)))
    expect(onMoveABPoint).not.toHaveBeenCalled()
    expect(onSeekTime).not.toHaveBeenCalled()
  })

  it.each([
    ['a', 155, 100, 0],
    ['b', 311, 500, 12],
    ['b', 311, 492, 12],
    ['b', 311, 470, 10.77],
  ] as const)('drags %s to the exact media edge even when grabbed off-center', (which, grab, edge, time) => {
    const { container, timeline, onMoveABPoint, onSeekTime, root } = setup({ abLoop: validAB })
    const marker = container.querySelector(`[data-testid="ab-marker-${which}"]`)!
    act(() => marker.dispatchEvent(pointerEvent('pointerdown', grab)))
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', edge)))
    expect(onMoveABPoint.mock.calls).toEqual([[which, time]])
    expect(onSeekTime).not.toHaveBeenCalled()
    act(() => root.unmount())
  })

  it('accepts a short rightward drag into the end zone but not a tap there', () => {
    const { container, timeline, onMoveABPoint, root } = setup({
      abLoop: { ...validAB, bTime: 11.94 },
    })
    const marker = container.querySelector('[data-testid="ab-marker-b"]')!
    act(() => marker.dispatchEvent(pointerEvent('pointerdown', 498)))
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', 498)))
    expect(onMoveABPoint).not.toHaveBeenCalled()
    act(() => marker.dispatchEvent(pointerEvent('pointerdown', 498)))
    act(() => timeline.dispatchEvent(pointerEvent('pointerup', 499)))
    expect(onMoveABPoint.mock.calls).toEqual([['b', 12]])
    act(() => root.unmount())
  })
})
