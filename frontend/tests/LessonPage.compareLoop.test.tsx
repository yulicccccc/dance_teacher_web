import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useLessonStore, type LoopMode } from '../src/store/lessonStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const useBeatSyncSpy = vi.hoisted(() =>
  vi.fn(() => ({ beatIndex: 1, pulse: false, activeSegment: 1, stepBeat: vi.fn() })),
)
const stepBeatSpy = vi.hoisted(() => vi.fn())

vi.mock('../src/hooks/useBeatSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/useBeatSync')>()),
  useBeatSync: useBeatSyncSpy,
}))

const progressMethods = vi.hoisted(() => ({
  getCourse: vi.fn(), saveCourse: vi.fn(async () => {}),
  updateProgress: vi.fn(async () => {}), markLearned: vi.fn(async () => {}),
}))
vi.mock('../src/hooks/useLocalProgress', () => ({
  useLocalProgress: () => ({ ready: true, ...progressMethods }),
}))

vi.mock('../src/hooks/usePlayPauseSync', () => ({ usePlayPauseSync: vi.fn() }))

vi.mock('../src/components/VideoPlayer', async () => {
  const { createElement } = await import('react')
  return {
    default: ({ videoRef }: { videoRef: React.RefObject<HTMLVideoElement> }) =>
      createElement('video', { ref: videoRef, 'data-testid': 'teacher-video' }),
  }
})

vi.mock('../src/components/SegmentList', () => ({ default: () => null }))
vi.mock('../src/components/ProgressHeader', () => ({ default: () => null }))
vi.mock('../src/components/BeatInfoCard', () => ({ default: () => null }))
vi.mock('../src/components/CompareMode', () => ({
  default: () => createElement('div', { 'data-testid': 'compare-mode' }),
}))
vi.mock('../src/components/ControlBar', () => ({
  default: ({ onCompare, onStepBeat }: {
    onCompare: () => void
    onStepBeat: (direction: 1 | -1) => void
  }) => createElement('div', null,
    createElement('button', { 'data-testid': 'open-compare', onClick: onCompare }, '对照练习'),
    createElement('button', { 'data-testid': 'previous-beat', onClick: () => onStepBeat(-1) }, '上一拍'),
    createElement('button', { 'data-testid': 'next-beat', onClick: () => onStepBeat(1) }, '下一拍'),
  ),
}))

import LessonPage from '../src/pages/LessonPage'

async function renderLesson(loopMode: LoopMode) {
  useLessonStore.getState().reset()
  useLessonStore.setState({
    currentSegment: 1,
    loopEnabled: true,
    loopMode,
    loopSegmentIds: loopMode === 'multi' ? [1, 2] : [],
    abLoop:
      loopMode === 'ab'
        ? { enabled: true, aTime: 1, bTime: 3, aBeat: 1, bBeat: 5 }
        : null,
  })
  useBeatSyncSpy.mockClear()

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/lesson/demo'] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/lesson/:taskId', element: createElement(LessonPage) }),
        ),
      ),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  const button = container.querySelector('[data-testid="open-compare"]') as HTMLButtonElement
  expect(button).not.toBeNull()
  act(() => button.click())

  return {
    container,
    latestBeatSyncArgs: useBeatSyncSpy.mock.calls.at(-1)!,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

describe('LessonPage — 对照录制保留循环', () => {
  beforeEach(() => {
    progressMethods.getCourse.mockImplementation(() => ({ progress: useLessonStore.getState() }))
    stepBeatSpy.mockClear()
    useBeatSyncSpy.mockClear()
    useBeatSyncSpy.mockImplementation(() => ({
      beatIndex: 1, pulse: false, activeSegment: 1, stepBeat: stepBeatSpy,
    }))
  })

  it('retains the mounted teacher without display:none and routes beat buttons through preserve', async () => {
    const { container, cleanup } = await renderLesson('single')
    const teacher = container.querySelector('[data-testid="teacher-video"]') as HTMLVideoElement
    const mediaSink = teacher.parentElement!
    expect(mediaSink.getAttribute('aria-hidden')).toBe('true')
    expect(mediaSink.hasAttribute('inert')).toBe(true)
    expect(getComputedStyle(mediaSink).display).not.toBe('none')
    expect(getComputedStyle(mediaSink).width).toBe('1px')
    act(() => (container.querySelector('[data-testid="previous-beat"]') as HTMLButtonElement).click())
    act(() => (container.querySelector('[data-testid="next-beat"]') as HTMLButtonElement).click())
    expect(stepBeatSpy.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])
    expect(useLessonStore.getState().loopEnabled).toBe(true)
    cleanup()
  })

  for (const mode of ['current', 'front', 'back', 'single', 'multi', 'ab'] as const) {
    it(`${mode} 模式进入对照练习后循环引擎仍保持 active`, async () => {
      const { latestBeatSyncArgs, cleanup } = await renderLesson(mode)

      // useBeatSync 第 11 个参数是引擎 active 开关。对照录制复用同一个
      // teacher <video>，因此它必须继续为 true，六档循环模式才能照常回跳。
      expect(latestBeatSyncArgs[10]).toBe(true)
      expect(latestBeatSyncArgs[8]).toBe(mode === 'ab' ? 'single' : mode)

      cleanup()
    })
  }
})
