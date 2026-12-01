import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLessonStore } from '../src/store/lessonStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const progressMethods = vi.hoisted(() => ({
  getCourse: vi.fn(), saveCourse: vi.fn(async () => {}),
  updateProgress: vi.fn(async () => {}), markLearned: vi.fn(async () => {}),
}))
vi.mock('../src/hooks/useLocalProgress', () => ({
  useLocalProgress: () => ({ ready: true, ...progressMethods }),
}))
vi.mock('../src/hooks/usePlayPauseSync', () => ({ usePlayPauseSync: vi.fn() }))
vi.mock('../src/hooks/useBeatSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/useBeatSync')>()),
  useBeatSync: () => ({ beatIndex: 1, pulse: false, activeSegment: 1, stepBeat: vi.fn() }),
}))
vi.mock('../src/stems/useStemMusic', () => ({ useStemMusic: () => ({ job: { enabled: false } }) }))
vi.mock('../src/components/SegmentList', () => ({ default: () => null }))
vi.mock('../src/components/ProgressHeader', () => ({ default: () => null }))
vi.mock('../src/components/BeatInfoCard', () => ({ default: () => null }))
vi.mock('../src/components/ControlBar', () => ({ default: () => null }))
vi.mock('../src/components/CompareMode', () => ({ default: () => null }))
vi.mock('../src/components/MusicSeparation', () => ({ default: () => null }))
vi.mock('../src/components/VideoPlayer', () => ({
  default: ({ videoRef, onJumpToTime, onShowShortcuts, shortcutsEnabled }: {
    videoRef: React.RefObject<HTMLVideoElement>, onJumpToTime: () => void,
    onShowShortcuts: () => void, shortcutsEnabled: boolean
  }) => createElement('div', { 'data-shortcuts-enabled': String(shortcutsEnabled) },
    createElement('video', { ref: videoRef }),
    createElement('button', { onClick: onJumpToTime, 'data-testid': 'jump-time' }, '跳到时间'),
    createElement('button', { onClick: onShowShortcuts, 'data-testid': 'shortcut-help' }, '快捷键')),
}))

import LessonPage from '../src/pages/LessonPage'

let root: Root | undefined
let container: HTMLDivElement | undefined
let fullscreenDescriptor: PropertyDescriptor | undefined
let webkitFullscreenDescriptor: PropertyDescriptor | undefined
beforeEach(() => {
  useLessonStore.getState().reset()
  progressMethods.getCourse.mockImplementation(() => ({ progress: useLessonStore.getState() }))
  fullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
  webkitFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'webkitFullscreenElement')
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  if (fullscreenDescriptor) Object.defineProperty(document, 'fullscreenElement', fullscreenDescriptor)
  else Reflect.deleteProperty(document, 'fullscreenElement')
  if (webkitFullscreenDescriptor) Object.defineProperty(document, 'webkitFullscreenElement', webkitFullscreenDescriptor)
  else Reflect.deleteProperty(document, 'webkitFullscreenElement')
})

async function renderLesson(paused: boolean, fullscreenProperty?: 'fullscreenElement' | 'webkitFullscreenElement', dialog = 'jump-time') {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(MemoryRouter, { initialEntries: ['/lesson/demo'] },
      createElement(Routes, null,
        createElement(Route, { path: '/lesson/:taskId', element: createElement(LessonPage) }))))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const video = container.querySelector('video')!
  Object.defineProperty(video, 'duration', { configurable: true, value: 90 })
  Object.defineProperty(video, 'paused', { configurable: true, value: paused })
  video.play = vi.fn(() => Promise.resolve())
  video.pause = vi.fn()
  video.currentTime = 12.345
  if (fullscreenProperty) {
    Object.defineProperty(document, fullscreenProperty, {
      configurable: true, value: container.querySelector('[data-shortcuts-enabled]'),
    })
  }
  act(() => (container!.querySelector(`[data-testid="${dialog}"]`) as HTMLButtonElement).click())
  return video
}

function enterTime(value: string) {
  const input = document.querySelector('[role="dialog"] input') as HTMLInputElement
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function submit() {
  act(() => document.querySelector('[role="dialog"] form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
}

describe('LessonPage jump to time', () => {
  for (const paused of [true, false]) {
    it(`keeps ${paused ? 'paused' : 'playing'} transport, rate and AB while jumping`, async () => {
      const video = await renderLesson(paused)
      act(() => useLessonStore.setState({ playbackRate: 0.5, loopMode: 'ab', loopEnabled: true,
        abLoop: { enabled: true, aTime: 20, bTime: 25, aBeat: 40, bBeat: 50 } }))
      const before = useLessonStore.getState()
      expect((document.querySelector('[role="dialog"] input') as HTMLInputElement).value).toBe('0:12.345')
      expect(container!.querySelector('[data-shortcuts-enabled]')!.getAttribute('data-shortcuts-enabled')).toBe('false')
      enterTime('01:23.400')
      submit()
      expect(video.currentTime).toBeCloseTo(83.4)
      expect(video.paused).toBe(paused)
      expect(video.play).not.toHaveBeenCalled()
      expect(video.pause).not.toHaveBeenCalled()
      expect(useLessonStore.getState().playbackRate).toBe(0.5)
      expect(useLessonStore.getState().abLoop).toEqual(before.abLoop)
      expect(useLessonStore.getState().loopMode).toBe('ab')
      expect(container!.querySelector('[data-shortcuts-enabled]')!.getAttribute('data-shortcuts-enabled')).toBe('true')
    })
  }

  it('rejects invalid input without seeking and clamps valid input to media duration', async () => {
    const video = await renderLesson(true)
    enterTime('1:75')
    submit()
    expect(video.currentTime).toBe(12.345)
    expect(document.querySelector('[role="dialog"] input')!.getAttribute('aria-invalid')).toBe('true')
    enterTime('999')
    submit()
    expect(video.currentTime).toBe(90)
  })

  it('cancels without seeking or changing playback', async () => {
    const video = await renderLesson(false)
    enterTime('40')
    act(() => [...document.querySelectorAll('[role="dialog"] button')]
      .find(button => button.textContent === '取消')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(video.currentTime).toBe(12.345)
    expect(video.play).not.toHaveBeenCalled()
    expect(video.pause).not.toHaveBeenCalled()
    expect(container!.querySelector('[data-shortcuts-enabled]')!.getAttribute('data-shortcuts-enabled')).toBe('true')
  })

  for (const fullscreenProperty of ['fullscreenElement', 'webkitFullscreenElement'] as const) {
    for (const dialog of ['jump-time', 'shortcut-help']) {
      it(`keeps ${dialog} within ${fullscreenProperty} without toggling teacher playback`, async () => {
        const video = await renderLesson(false, fullscreenProperty, dialog)
        const host = container!.querySelector('[data-shortcuts-enabled]')!
        const panel = document.querySelector('[role="dialog"]')!
        expect(host.contains(panel)).toBe(true)
        const click = new MouseEvent('click', { bubbles: true })
        const doubleClick = new MouseEvent('dblclick', { bubbles: true })
        const stopClick = vi.spyOn(click, 'stopPropagation')
        const stopDoubleClick = vi.spyOn(doubleClick, 'stopPropagation')
        act(() => panel.dispatchEvent(click))
        act(() => panel.dispatchEvent(doubleClick))
        expect(stopClick).toHaveBeenCalled()
        expect(stopDoubleClick).toHaveBeenCalled()
        act(() => [...panel.querySelectorAll('button')]
          .find(button => button.textContent === (dialog === 'jump-time' ? '取消' : '知道了'))!
          .dispatchEvent(new MouseEvent('click', { bubbles: true })))
        expect(video.currentTime).toBe(12.345)
        expect(video.paused).toBe(false)
        expect(video.play).not.toHaveBeenCalled()
        expect(video.pause).not.toHaveBeenCalled()
        expect(document[fullscreenProperty as 'fullscreenElement']).toBe(host)
      })
    }
  }
})
