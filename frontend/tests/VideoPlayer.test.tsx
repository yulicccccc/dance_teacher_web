import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import VideoPlayer from '../src/components/VideoPlayer'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Make getBoundingClientRect deterministic: a 300x100 box at origin, yielding
// exact left / centre / right thirds at 0..100 / 100..200 / 200..300.
const rectMock = {
  left: 0,
  top: 0,
  width: 300,
  height: 100,
  right: 300,
  bottom: 100,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect

let mountedRoots: Root[] = []

function setup(opts: { mirror: boolean; shortcutsEnabled?: boolean; fullscreenTargetRef?: React.RefObject<HTMLDivElement> }) {
  const videoRef = createRef<HTMLVideoElement>()
  const stepBeat = vi.fn()
  const onTogglePlay = vi.fn()
  const onPrevSegment = vi.fn()
  const onNextSegment = vi.fn()
  const onAdjustPlaybackRate = vi.fn()
  const onResetPlaybackRate = vi.fn()
  const onToggleLoop = vi.fn()
  const onSelectLoopMode = vi.fn()
  const onSetA = vi.fn()
  const onSetB = vi.fn()
  const onClearAB = vi.fn()
  const onToggleMirror = vi.fn()
  const onToggleBeatMirror = vi.fn()
  const onToggleVoice = vi.fn()
  const onToggleMetronome = vi.fn()
  const onToggleLearned = vi.fn()
  const onShowShortcuts = vi.fn()
  const onJumpToTime = vi.fn()
  const onDotClick = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  mountedRoots.push(root)
  act(() => {
    root.render(
      <VideoPlayer
        src="dummy.mp4"
        mirror={opts.mirror}
        beatMirror={opts.mirror}
        videoRef={videoRef}
        beatIndex={1}
        pulse={false}
        onTogglePlay={onTogglePlay}
        stepBeat={stepBeat}
        onPrevSegment={onPrevSegment}
        onNextSegment={onNextSegment}
        onAdjustPlaybackRate={onAdjustPlaybackRate}
        onResetPlaybackRate={onResetPlaybackRate}
        onToggleLoop={onToggleLoop}
        onSelectLoopMode={onSelectLoopMode}
        onSetA={onSetA}
        onSetB={onSetB}
        onClearAB={onClearAB}
        onToggleMirror={onToggleMirror}
        onToggleBeatMirror={onToggleBeatMirror}
        onToggleVoice={onToggleVoice}
        onToggleMetronome={onToggleMetronome}
        onToggleLearned={onToggleLearned}
        onShowShortcuts={onShowShortcuts}
        onJumpToTime={onJumpToTime}
        shortcutsEnabled={opts.shortcutsEnabled}
        fullscreenTargetRef={opts.fullscreenTargetRef}
        total={3}
        onDotClick={onDotClick}
      />,
    )
  })
  const box = container.querySelector('[aria-label^="视频播放区"]') as HTMLDivElement
  const requestFullscreen = vi.fn(() => Promise.resolve())
  Object.defineProperty(box, 'requestFullscreen', {
    configurable: true,
    value: requestFullscreen,
  })
  return {
    container,
    root,
    box,
    videoRef,
    stepBeat,
    onTogglePlay,
    onPrevSegment,
    onNextSegment,
    onAdjustPlaybackRate,
    onResetPlaybackRate,
    onToggleLoop,
    onSelectLoopMode,
    onSetA,
    onSetB,
    onClearAB,
    onToggleMirror,
    onToggleBeatMirror,
    onToggleVoice,
    onToggleMetronome,
    onToggleLearned,
    onShowShortcuts,
    onJumpToTime,
    onDotClick,
    requestFullscreen,
  }
}

function click(el: HTMLElement, clientX = 150) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX,
        detail: 1,
      }),
    )
  })
}

// Reproduce the browser event order, including the two clicks that precede a
// dblclick. This verifies that the delayed single-click action is cancelled.
function dblClick(el: HTMLElement, clientX: number, modifiers: Pick<MouseEventInit, 'shiftKey'> = {}) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX,
        detail: 1,
        ...modifiers,
      }),
    )
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX,
        detail: 2,
        ...modifiers,
      }),
    )
    el.dispatchEvent(
      new MouseEvent('dblclick', {
        bubbles: true,
        cancelable: true,
        clientX,
        detail: 2,
        ...modifiers,
      }),
    )
  })
}

function keyDown(
  el: HTMLElement,
  key: string,
  code = '',
  modifiers: Pick<KeyboardEventInit, 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey' | 'repeat' | 'isComposing'> = {},
) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, key, code, ...modifiers,
  })
  act(() => {
    el.dispatchEvent(event)
  })
  return event
}

describe('VideoPlayer general playback gestures', () => {
  let rectSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(rectMock)
  })

  afterEach(() => {
    act(() => {
      for (const root of mountedRoots) root.unmount()
    })
    mountedRoots = []
    rectSpy.mockRestore()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('single click toggles playback once after the double-click window', () => {
    const { box, onTogglePlay } = setup({ mirror: false })
    click(box)
    expect(onTogglePlay).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(219))
    expect(onTogglePlay).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onTogglePlay).toHaveBeenCalledTimes(1)
  })

  it('left third double-click -> fullscreen without stepping or toggling playback', () => {
    const { box, stepBeat, onTogglePlay, requestFullscreen } = setup({ mirror: false })
    dblClick(box, 50)
    act(() => vi.advanceTimersByTime(300))
    expect(requestFullscreen).toHaveBeenCalledOnce()
    expect(stepBeat).not.toHaveBeenCalled()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('centre third double-click -> fullscreen without stepping or toggling playback', () => {
    const { box, stepBeat, onTogglePlay, requestFullscreen } = setup({ mirror: false })
    dblClick(box, 150)
    act(() => vi.advanceTimersByTime(300))
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    expect(stepBeat).not.toHaveBeenCalled()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('right third double-click -> fullscreen without stepping or toggling playback', () => {
    const { box, stepBeat, onTogglePlay, requestFullscreen } = setup({ mirror: false })
    dblClick(box, 250)
    act(() => vi.advanceTimersByTime(300))
    expect(requestFullscreen).toHaveBeenCalledOnce()
    expect(stepBeat).not.toHaveBeenCalled()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('mirror does not change Shift+double-click physical previous/next mapping', () => {
    const { box, stepBeat, requestFullscreen } = setup({ mirror: true })
    dblClick(box, 50, { shiftKey: true })
    dblClick(box, 150)
    dblClick(box, 250, { shiftKey: true })
    expect(stepBeat.mock.calls).toEqual([[-1], [1]])
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
  })

  it('fullscreen button and beat dots do not bubble into playback gestures', () => {
    const {
      container,
      stepBeat,
      onTogglePlay,
      onDotClick,
      requestFullscreen,
    } = setup({ mirror: false })
    const fullscreenButton = container.querySelector('[aria-label="全屏"]') as HTMLElement
    const dot = container.querySelector('.rounded-full') as HTMLElement
    click(fullscreenButton)
    dblClick(dot, 50)
    act(() => vi.advanceTimersByTime(300))
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    expect(onDotClick).toHaveBeenCalledTimes(2)
    expect(stepBeat).not.toHaveBeenCalled()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('supports Space/K, arrows and F while the player itself is focused', () => {
    const { box, stepBeat, onTogglePlay, requestFullscreen } = setup({ mirror: false })
    keyDown(box, ' ')
    keyDown(box, 'k')
    keyDown(box, 'ArrowLeft')
    keyDown(box, 'ArrowRight')
    keyDown(box, 'f')
    expect(onTogglePlay).toHaveBeenCalledTimes(2)
    expect(stepBeat.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
  })

  it('supports Movist-style comma/period for previous/next beat across input methods', () => {
    const { box, stepBeat } = setup({ mirror: false })
    keyDown(box, ',', 'Comma')
    // A Chinese input method may report a full-width punctuation key value;
    // the physical code must keep the shortcut stable.
    keyDown(box, '。', 'Period')
    expect(stepBeat.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])

    const input = document.createElement('input')
    box.appendChild(input)
    keyDown(input, ',', 'Comma')
    expect(stepBeat).toHaveBeenCalledTimes(2)
  })

  it('handles beat shortcuts globally without clicking the video to focus it', () => {
    const { container, stepBeat } = setup({ mirror: false })
    const playButton = document.createElement('button')
    playButton.textContent = '播放'
    container.appendChild(playButton)
    keyDown(playButton, ',', 'Comma')
    keyDown(playButton, 'ArrowRight', 'ArrowRight')
    expect(stepBeat.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])
  })

  it('cancels a pending focus click before a beat shortcut can surprise-pause', () => {
    const { box, stepBeat, onTogglePlay } = setup({ mirror: false })
    click(box)
    keyDown(box, ',', 'Comma')
    act(() => vi.advanceTimersByTime(300))
    expect(stepBeat).toHaveBeenCalledOnce()
    expect(stepBeat).toHaveBeenCalledWith(-1, 'preserve')
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('leaves editable fields alone while comma/period still work from a focused slider', () => {
    const { container, stepBeat } = setup({ mirror: false })
    const input = document.createElement('input')
    const slider = document.createElement('div')
    slider.setAttribute('role', 'slider')
    container.append(input, slider)
    keyDown(input, ',', 'Comma')
    keyDown(slider, 'ArrowRight', 'ArrowRight')
    keyDown(slider, ',', 'Comma')
    keyDown(slider, '.', 'Period')
    expect(stepBeat.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])
  })

  it('keeps playing after a keyboard beat step when playback was already running', () => {
    const { box, videoRef, stepBeat } = setup({ mirror: false })
    const video = videoRef.current!
    let paused = false
    Object.defineProperty(video, 'paused', {
      configurable: true,
      get: () => paused,
    })
    const play = vi.fn(() => {
      paused = false
      return Promise.resolve()
    })
    video.play = play as unknown as HTMLMediaElement['play']
    keyDown(box, ',', 'Comma')

    expect(stepBeat).toHaveBeenCalledWith(-1, 'preserve')
    expect(play).not.toHaveBeenCalled()
    expect(video.paused).toBe(false)
  })

  it('stays paused after a keyboard beat step when playback was paused', () => {
    const { box, videoRef, stepBeat } = setup({ mirror: false })
    const video = videoRef.current!
    let paused = true
    Object.defineProperty(video, 'paused', {
      configurable: true,
      get: () => paused,
    })
    const play = vi.fn(() => {
      paused = false
      return Promise.resolve()
    })
    video.play = play as unknown as HTMLMediaElement['play']
    keyDown(box, '.', 'Period')

    expect(stepBeat).toHaveBeenCalledWith(1, 'preserve')
    expect(play).not.toHaveBeenCalled()
    expect(video.paused).toBe(true)
  })

  it('retains jump-one-beat-and-freeze with Shift+double-click', () => {
    const { box, videoRef, stepBeat } = setup({ mirror: false })
    const video = videoRef.current!
    let paused = false
    Object.defineProperty(video, 'paused', {
      configurable: true,
      get: () => paused,
    })
    const play = vi.fn(() => {
      paused = false
      return Promise.resolve()
    })
    video.play = play as unknown as HTMLMediaElement['play']
    stepBeat.mockImplementation(() => {
      paused = true
    })

    dblClick(box, 50, { shiftKey: true })

    expect(stepBeat).toHaveBeenCalledWith(-1)
    expect(play).not.toHaveBeenCalled()
    expect(video.paused).toBe(true)
  })

  it('supports section navigation and precise playback-rate shortcuts', () => {
    const {
      box,
      stepBeat,
      onPrevSegment,
      onNextSegment,
      onAdjustPlaybackRate,
      onResetPlaybackRate,
    } = setup({ mirror: false })

    keyDown(box, 'ArrowLeft', 'ArrowLeft', { shiftKey: true })
    keyDown(box, 'ArrowRight', 'ArrowRight', { shiftKey: true })
    keyDown(box, '[', 'BracketLeft')
    keyDown(box, ']', 'BracketRight')
    keyDown(box, '<', 'Comma', { shiftKey: true })
    keyDown(box, '>', 'Period', { shiftKey: true })
    keyDown(box, '-', 'Minus')
    keyDown(box, '+', 'Equal', { shiftKey: true })
    keyDown(box, '0', 'Digit0')

    expect(onPrevSegment).toHaveBeenCalledTimes(2)
    expect(onNextSegment).toHaveBeenCalledTimes(2)
    expect(onAdjustPlaybackRate.mock.calls).toEqual([[-1], [1], [-1], [1]])
    expect(onResetPlaybackRate).toHaveBeenCalledTimes(1)
    expect(stepBeat).not.toHaveBeenCalled()
  })

  it('supports loop, AB, mirror, voice, learned and shortcut-help commands', () => {
    const {
      box,
      onToggleLoop,
      onSelectLoopMode,
      onSetA,
      onSetB,
      onClearAB,
      onToggleMirror,
      onToggleBeatMirror,
      onToggleVoice,
      onToggleMetronome,
      onToggleLearned,
      onShowShortcuts,
    } = setup({ mirror: false })

    keyDown(box, 'r', 'KeyR')
    keyDown(box, 'm', 'KeyM')
    keyDown(box, 'M', 'KeyM', { shiftKey: true })
    keyDown(box, 'c', 'KeyC')
    keyDown(box, 'C', 'KeyC', { shiftKey: true })
    keyDown(box, 'd', 'KeyD')
    ;['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6'].forEach((code, i) =>
      keyDown(box, String(i + 1), code),
    )
    keyDown(box, 'a', 'KeyA')
    keyDown(box, 'b', 'KeyB')
    keyDown(box, 'x', 'KeyX')
    keyDown(box, '?', 'Slash', { shiftKey: true })

    expect(onToggleLoop).toHaveBeenCalledTimes(1)
    expect(onToggleMirror).toHaveBeenCalledTimes(1)
    expect(onToggleBeatMirror).toHaveBeenCalledTimes(1)
    expect(onToggleVoice).toHaveBeenCalledTimes(1)
    expect(onToggleMetronome).toHaveBeenCalledTimes(1)
    expect(onToggleLearned).toHaveBeenCalledTimes(1)
    expect(onSelectLoopMode.mock.calls).toEqual([
      ['current'],
      ['front'],
      ['back'],
      ['single'],
      ['multi'],
      ['ab'],
    ])
    expect(onSetA).toHaveBeenCalledTimes(1)
    expect(onSetB).toHaveBeenCalledTimes(1)
    expect(onClearAB).toHaveBeenCalledTimes(1)
    expect(onShowShortcuts).toHaveBeenCalledTimes(1)
  })

  it('does not steal browser shortcuts or repeat toggle commands', () => {
    const { box, onToggleLoop, onToggleMirror } = setup({ mirror: false })
    keyDown(box, 'r', 'KeyR', { metaKey: true })
    keyDown(box, 'r', 'KeyR', { ctrlKey: true })
    keyDown(box, 'm', 'KeyM', { repeat: true })
    expect(onToggleLoop).not.toHaveBeenCalled()
    expect(onToggleMirror).not.toHaveBeenCalled()
  })

  it('uses all existing practice commands from the page, not only the exact player wrapper', () => {
    const controls = setup({ mirror: false })
    keyDown(document.body, 'k')
    keyDown(document.body, 'r')
    keyDown(document.body, '-', 'Minus')
    keyDown(document.body, 'a')
    keyDown(document.body, 'c')
    keyDown(document.body, 'f')
    keyDown(document.body, '.', 'Period')
    expect(controls.onTogglePlay).toHaveBeenCalledOnce()
    expect(controls.onToggleLoop).toHaveBeenCalledOnce()
    expect(controls.onAdjustPlaybackRate).toHaveBeenCalledWith(-1)
    expect(controls.onSetA).toHaveBeenCalledOnce()
    expect(controls.onToggleVoice).toHaveBeenCalledOnce()
    expect(controls.requestFullscreen).toHaveBeenCalledOnce()
    expect(controls.stepBeat).toHaveBeenCalledWith(1, 'preserve')
  })

  it('adds explicit Mac fullscreen and time-jump aliases without stealing Find/Reload/Downloads', () => {
    const { requestFullscreen, onTogglePlay, onJumpToTime } = setup({ mirror: false })
    keyDown(document.body, 'Enter', 'Enter', { metaKey: true })
    keyDown(document.body, 'f', 'KeyF', { metaKey: true, ctrlKey: true })
    keyDown(document.body, 'j', 'KeyJ', { metaKey: true })
    expect(requestFullscreen).toHaveBeenCalledTimes(2)
    expect(onJumpToTime).toHaveBeenCalledOnce()
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(keyDown(document.body, 'f', 'KeyF', { metaKey: true }).defaultPrevented).toBe(false)
    expect(keyDown(document.body, 'r', 'KeyR', { metaKey: true }).defaultPrevented).toBe(false)
    expect(keyDown(document.body, 'j', 'KeyJ', { ctrlKey: true }).defaultPrevented).toBe(false)
  })

  it('cancels the delayed click for every handled shortcut and the fullscreen button', () => {
    const { container, box, onTogglePlay, onToggleLoop, requestFullscreen } = setup({ mirror: false })
    click(box)
    keyDown(document.body, 'r')
    act(() => vi.advanceTimersByTime(300))
    expect(onToggleLoop).toHaveBeenCalledOnce()
    expect(onTogglePlay).not.toHaveBeenCalled()
    click(box)
    click(container.querySelector('[aria-label="全屏"]') as HTMLElement)
    act(() => vi.advanceTimersByTime(300))
    expect(requestFullscreen).toHaveBeenCalledOnce()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('does not re-enter fullscreen when native Escape exits before the key callback', () => {
    const { box, requestFullscreen } = setup({ mirror: false })
    const original = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
    const exitFullscreen = vi.fn(() => Promise.resolve())
    const originalExit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen')
    try {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: box })
      Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen })
      act(() => document.dispatchEvent(new Event('fullscreenchange')))
      // The browser has exited but React has not received fullscreenchange yet.
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
      keyDown(document.body, 'Escape')
      expect(requestFullscreen).not.toHaveBeenCalled()
      expect(exitFullscreen).not.toHaveBeenCalled()
    } finally {
      if (original) Object.defineProperty(document, 'fullscreenElement', original)
      else delete (document as Partial<Document>).fullscreenElement
      if (originalExit) Object.defineProperty(document, 'exitFullscreen', originalExit)
      else delete (document as Partial<Document>).exitFullscreen
    }
  })

  it('leaves button Space/Enter activation and slider navigation to their controls', () => {
    const { box, onTogglePlay, stepBeat } = setup({ mirror: false })
    const button = document.createElement('button')
    const slider = document.createElement('div')
    slider.setAttribute('role', 'slider')
    box.append(button, slider)
    expect(keyDown(button, ' ').defaultPrevented).toBe(false)
    expect(keyDown(button, 'Enter').defaultPrevented).toBe(false)
    expect(keyDown(slider, 'ArrowRight').defaultPrevented).toBe(false)
    expect(onTogglePlay).not.toHaveBeenCalled()
    keyDown(button, 'k')
    keyDown(slider, ',', 'Comma')
    expect(onTogglePlay).toHaveBeenCalledOnce()
    expect(stepBeat).toHaveBeenCalledWith(-1, 'preserve')
  })

  it('does not act while composing, typing, or when explicitly disabled', () => {
    const { box, onTogglePlay, stepBeat } = setup({ mirror: false, shortcutsEnabled: false })
    keyDown(document.body, 'k')
    keyDown(box, ',', 'Comma')
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(stepBeat).not.toHaveBeenCalled()
  })

  it('ignores IME composition and all editable field types', () => {
    const { box, onTogglePlay, stepBeat, onToggleMirror } = setup({ mirror: false })
    keyDown(document.body, 'k', 'KeyK', { isComposing: true })
    keyDown(document.body, ',', 'Comma', { isComposing: true })
    for (const tag of ['input', 'textarea', 'select']) {
      const element = document.createElement(tag)
      box.appendChild(element)
      keyDown(element, 'm')
      keyDown(element, '.', 'Period')
    }
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    box.appendChild(editable)
    keyDown(editable, 'k')
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(stepBeat).not.toHaveBeenCalled()
    expect(onToggleMirror).not.toHaveBeenCalled()
  })

  it.each(['dialog', 'menu', 'listbox'])('does not operate behind an open %s', (role) => {
    const { onTogglePlay, stepBeat, requestFullscreen } = setup({ mirror: false })
    const surface = document.createElement('div')
    surface.setAttribute('role', role)
    document.body.appendChild(surface)
    keyDown(document.body, 'k')
    keyDown(document.body, ',', 'Comma')
    keyDown(document.body, 'f')
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(stepBeat).not.toHaveBeenCalled()
    expect(requestFullscreen).not.toHaveBeenCalled()
    surface.remove()
    keyDown(document.body, 'k')
    expect(onTogglePlay).toHaveBeenCalledOnce()
  })

  it('lets native recording review own commands instead of controlling the hidden teacher', () => {
    const { onTogglePlay, stepBeat } = setup({ mirror: false })
    const review = document.createElement('video')
    review.controls = true
    review.setAttribute('data-player-shortcuts', 'native')
    document.body.appendChild(review)
    keyDown(document.body, 'k')
    keyDown(document.body, '.', 'Period')
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(stepBeat).not.toHaveBeenCalled()
  })

  it('fullscreens the external comparison display from keyboard without mounting another teacher', () => {
    const display = document.createElement('div')
    const request = vi.fn(() => Promise.resolve())
    display.requestFullscreen = request
    const { container, requestFullscreen } = setup({ mirror: false, fullscreenTargetRef: { current: display } })
    keyDown(document.body, 'f')
    expect(request).toHaveBeenCalledOnce()
    expect(requestFullscreen).not.toHaveBeenCalled()
    expect(container.querySelectorAll('video')).toHaveLength(1)
  })
})
