import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LessonProgress } from '../src/hooks/useLocalProgress'
import type { AnalysisResult } from '../src/types/api'
import { useLessonStore, type LoopMode } from '../src/store/lessonStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = vi.hoisted(() => ({
  progress: null as LessonProgress | null,
  result: null as AnalysisResult | null,
  video: null as HTMLVideoElement | null,
  time: 0,
  paused: true,
  seeks: [] as number[],
  forcedAtSeek: [] as Array<number | null>,
  seeked: [] as Array<() => void>,
  raf: new Map<number, FrameRequestCallback>(),
  rafId: 0,
}))
const syncCalls = vi.hoisted(() => vi.fn())
const progressMethods = vi.hoisted(() => ({
  getCourse: vi.fn(() => ({ progress: state.progress, result: state.result })),
  saveCourse: vi.fn(() => Promise.resolve()),
  updateProgress: vi.fn(() => Promise.resolve()),
  markLearned: vi.fn(() => Promise.resolve()),
}))

vi.mock('../src/hooks/useLocalProgress', () => ({
  useLocalProgress: () => ({ ready: true, ...progressMethods }),
}))
vi.mock('../src/api/client', () => ({
  default: {
    BASE: '/api/v1',
    getResult: vi.fn(() => Promise.resolve(state.result)),
    getWaveform: vi.fn(() => Promise.reject(new Error('optional waveform absent'))),
  },
  extractApiError: () => ({ message: 'fixture error' }),
}))
vi.mock('../src/hooks/usePlayPauseSync', () => ({ usePlayPauseSync: vi.fn() }))
vi.mock('../src/stems/useStemMusic', () => ({
  useStemMusic: () => ({ job: { enabled: false } }),
}))
vi.mock('../src/components/MusicSeparation', () => ({ default: () => null }))
vi.mock('../src/components/SegmentList', () => ({ default: () => null }))
vi.mock('../src/components/ProgressHeader', () => ({ default: () => null }))
vi.mock('../src/components/BeatInfoCard', () => ({ default: () => null }))
vi.mock('../src/components/ControlBar', () => ({ default: () => null }))
vi.mock('../src/hooks/useBeatSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/useBeatSync')>()
  return {
    ...actual,
    useBeatSync: (...args: Parameters<typeof actual.useBeatSync>) => {
      syncCalls(...args)
      return actual.useBeatSync(...args)
    },
  }
})
vi.mock('../src/components/VideoPlayer', async () => {
  const React = await import('react')
  return {
    default: ({ videoRef }: { videoRef: React.RefObject<HTMLVideoElement> }) => {
      const attach = React.useCallback((video: HTMLVideoElement | null) => {
        videoRef.current = video
        if (!video || video === state.video) return
        state.video = video
        Object.defineProperty(video, 'readyState', { configurable: true, get: () => 1 })
        Object.defineProperty(video, 'paused', { configurable: true, get: () => state.paused })
        Object.defineProperty(video, 'currentTime', {
          configurable: true,
          get: () => state.time,
          set: (requested: number) => {
            state.seeks.push(requested)
            state.forcedAtSeek.push(syncCalls.mock.calls.at(-1)?.[11]?.current ?? null)
            // Compressed media exposes microsecond precision: the restored
            // phrase's exact double timestamp can land just BEFORE its start.
            state.time = Math.floor(requested * 1e6) / 1e6
            state.seeked.push(() => video.dispatchEvent(new Event('seeked')))
          },
        })
        video.play = vi.fn(() => { state.paused = false; return Promise.resolve() })
        video.pause = vi.fn(() => { state.paused = true })
      }, [videoRef])
      return React.createElement('video', { ref: attach })
    },
  }
})

import LessonPage from '../src/pages/LessonPage'

const ninthStart = 33.64632543804909
const beatDuration = 0.508446896930165
const phraseDuration = beatDuration * 8
function fixture(): AnalysisResult {
  return {
    taskId: 'restore-fixture', videoName: 'restore-fixture.mp4', bpm: 60 / beatDuration,
    confidence: 1, duration: 46, createdAt: '2026-10-04T00:00:00Z',
    segments: Array.from({ length: 11 }, (_, index) => {
      const start = ninthStart + (index - 8) * phraseDuration
      return { index: index + 1, startTime: start, endTime: start + phraseDuration,
        type: 'dance', beats: Array.from({ length: 8 }, (_, beat) => start + beat * beatDuration) }
    }),
  }
}

let root: Root | undefined
let container: HTMLDivElement | undefined
beforeEach(() => {
  useLessonStore.getState().reset()
  state.result = fixture()
  state.video = null
  state.time = 0
  state.paused = true
  state.seeks = []
  state.forcedAtSeek = []
  state.seeked = []
  state.raf.clear()
  state.rafId = 0
  syncCalls.mockClear()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++state.rafId
    state.raf.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => state.raf.delete(id))
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.unstubAllGlobals()
})

async function renderSaved(mode: LoopMode, loopEnabled = true) {
  state.progress = {
    currentSegment: 9, playbackRate: 1, mirror: true, beatMirror: true,
    loopEnabled, loopMode: mode, loopSegmentIds: mode === 'multi' ? [9, 10] : [],
    loopCount: null, practiceSeconds: 0, voiceEnabled: false, voiceVolume: 1,
    metronomeEnabled: false, metronomeSound: 'click', metronomeRate: 'normal',
    metronomeVolume: 0.8, beatOffset: 0, learnedSegments: [],
    abLoop: mode === 'ab' ? { enabled: true, aTime: 10, bTime: 40, aBeat: 1, bBeat: 64 } : null,
    updatedAt: '2026-10-04T00:00:00Z',
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(MemoryRouter, { initialEntries: ['/lesson/restore-fixture'] },
      createElement(Routes, null,
        createElement(Route, { path: '/lesson/:taskId', element: createElement(LessonPage) }))))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function frame() {
  act(() => {
    const callbacks = [...state.raf.values()]
    state.raf.clear()
    for (const callback of callbacks) callback(performance.now())
  })
}

describe('LessonPage restored phrase loop authority', () => {
  for (const mode of ['current', 'front', 'back', 'single', 'multi'] as const) {
    it(`${mode} publishes the restored phrase before seeking without autoplay`, async () => {
      await renderSaved(mode)
      expect(state.seeks[0]).toBe(ninthStart)
      expect(state.forcedAtSeek[0]).toBe(9)
      expect(state.time).toBe(33.646325)
      expect(state.video!.play).not.toHaveBeenCalled()
      expect(useLessonStore.getState().loopEnabled).toBe(true)
      expect(useLessonStore.getState().currentSegment).toBe(9)
    })
  }

  it('keeps section 9, not section 8, when rAF sees the early decoded frame before seeked', async () => {
    await renderSaved('single')
    frame() // consume explicit target before the asynchronous seek completes
    act(() => {
      const events = state.seeked.splice(0)
      for (const event of events) event()
    })
    state.paused = false
    state.time = 34.2 // past section 8's padded end, still within section 9
    frame()
    expect(state.seeks).toEqual([ninthStart])
    state.time = 38.3 // past section 9's padded end
    frame()
    expect(state.seeks.at(-1)).toBeCloseTo(ninthStart - beatDuration, 9)
    expect(state.seeks).not.toContainEqual(expect.closeTo(ninthStart - phraseDuration - beatDuration, 5))
  })

  it('does not enable a saved disabled loop or change AB points', async () => {
    await renderSaved('single', false)
    expect(state.forcedAtSeek[0]).toBe(9)
    expect(useLessonStore.getState().loopEnabled).toBe(false)
    expect(state.video!.play).not.toHaveBeenCalled()
    expect(useLessonStore.getState().abLoop).toBeNull()
  })

  it('leaves AB restoration outside the section-target override', async () => {
    await renderSaved('ab')
    expect(state.forcedAtSeek[0]).toBeNull()
    expect(state.video!.play).not.toHaveBeenCalled()
    expect(useLessonStore.getState().abLoop).toEqual(state.progress!.abLoop)
    expect(useLessonStore.getState().loopMode).toBe('ab')
  })
})
