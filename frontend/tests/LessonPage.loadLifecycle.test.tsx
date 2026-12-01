import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalysisResult, Segment } from '../src/types/api'
import type { CourseProgress, LessonProgress } from '../src/hooks/useLocalProgress'
import { useLessonStore } from '../src/store/lessonStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fixtureState = vi.hoisted(() => ({
  ready: true,
  courses: {} as Record<string, CourseProgress>,
  results: {} as Record<string, AnalysisResult>,
  saveGate: null as Promise<void> | null,
  resultGate: null as Promise<AnalysisResult> | null,
  recomputed: null as AnalysisResult | null,
  restored: null as AnalysisResult | null,
  recomputeGate: null as Promise<AnalysisResult> | null,
  writes: [] as Array<{ id: string; patch: Partial<LessonProgress> }>,
  raf: new Map<number, FrameRequestCallback>(),
  nextRaf: 0,
}))
const progressMethods = vi.hoisted(() => ({
  getCourse: vi.fn((id: string) => fixtureState.courses[id]),
  saveCourse: vi.fn(async (id: string, course: CourseProgress) => {
    if (fixtureState.saveGate) await fixtureState.saveGate
    fixtureState.courses[id] = structuredClone(course)
  }),
  updateProgress: vi.fn(async (id: string, patch: Partial<LessonProgress>) => {
    fixtureState.writes.push({ id, patch: structuredClone(patch) })
    const course = fixtureState.courses[id]
    // Match the real hook's synchronous in-memory mutation before persistence.
    if (course) course.progress = { ...course.progress, ...patch }
  }),
  markLearned: vi.fn(async () => {}),
}))
const api = vi.hoisted(() => ({
  getResult: vi.fn((id: string) => fixtureState.resultGate ?? Promise.resolve(fixtureState.results[id])),
  recompute: vi.fn(async () => {
    if (fixtureState.recomputeGate) return fixtureState.recomputeGate
    if (!fixtureState.recomputed) throw new Error('recompute fixture not configured')
    return fixtureState.recomputed
  }),
  undoRecompute: vi.fn(async () => {
    if (!fixtureState.restored) throw new Error('undo fixture not configured')
    return fixtureState.restored
  }),
}))

vi.mock('../src/hooks/useLocalProgress', () => ({
  useLocalProgress: () => ({ ready: fixtureState.ready, ...progressMethods }),
}))
vi.mock('../src/api/client', () => ({
  default: { BASE: '/api/v1', getResult: api.getResult, recompute: api.recompute, undoRecompute: api.undoRecompute,
    getWaveform: vi.fn(() => Promise.reject(new Error('optional waveform absent'))) },
  extractApiError: (error: Error) => ({ message: error.message }),
}))
vi.mock('../src/stems/useStemMusic', () => ({
  useStemMusic: () => ({ job: { enabled: false } }),
}))
vi.mock('../src/components/MusicSeparation', () => ({ default: () => null }))
vi.mock('../src/components/BeatInfoCard', () => ({
  default: ({ onApplyBpm }: { onApplyBpm: (bpm: number) => Promise<void> }) =>
    createElement('button', { 'data-testid': 'apply-bpm', onClick: () => { void onApplyBpm(60) } }, '60 BPM'),
}))
vi.mock('../src/components/ProgressHeader', () => ({
  default: ({ current, total }: { current: number; total: number }) =>
    createElement('output', { 'data-testid': 'lesson-position' }, `${current}/${total}`),
}))
vi.mock('../src/components/SegmentList', () => ({
  default: ({ segments }: { segments: Segment[] }) =>
    createElement('output', { 'data-testid': 'section-grid' }, JSON.stringify(segments)),
}))
vi.mock('../src/components/ControlBar', () => ({
  default: ({ playing, currentTime, duration, currentSegment, onTogglePlay, onUndoRhythm, onConfirmBeatOffset }: {
    playing: boolean; currentTime: number; duration: number; currentSegment: number; onTogglePlay: () => void
    onUndoRhythm?: () => void; onConfirmBeatOffset: (offset: number) => void
  }) => createElement('div', null,
    createElement('output', { 'data-testid': 'transport-state' },
      JSON.stringify({ playing, currentTime, duration, currentSegment })),
    createElement('button', { 'data-testid': 'play-pause', onClick: onTogglePlay }, playing ? '暂停' : '播放'),
    createElement('button', { 'data-testid': 'adjust-offset', onClick: () => onConfirmBeatOffset(2) }, '调拍'),
    onUndoRhythm && createElement('button', { 'data-testid': 'undo-rhythm', onClick: onUndoRhythm }, '撤销上次调拍'),
  ),
}))

// Keep the real VideoPlayer, useVideoControls, useBeatSync and usePlayPauseSync.
// Only browser media I/O and the rendering clock are deterministic fixtures.
import LessonPage from '../src/pages/LessonPage'

function result(id: string): AnalysisResult {
  return {
    taskId: id, videoName: `${id}.mp4`, bpm: 120, confidence: 1,
    duration: 8, createdAt: '2026-11-18T00:00:00Z',
    segments: [0, 1].map((index) => ({
      index: index + 1, startTime: index * 4, endTime: (index + 1) * 4, type: 'dance',
      beats: Array.from({ length: 8 }, (_, beat) => index * 4 + beat * 0.5),
    })),
  }
}

function progress(patch: Partial<LessonProgress> = {}): LessonProgress {
  return {
    currentSegment: 1, playbackRate: 1, mirror: false, beatMirror: false,
    loopEnabled: false, loopMode: 'single', loopSegmentIds: [], loopCount: null,
    practiceSeconds: 0, voiceEnabled: false, voiceVolume: 1,
    metronomeEnabled: false, metronomeSound: 'click', metronomeRate: 'normal',
    metronomeVolume: 0.8, beatOffset: 0, learnedSegments: [], abLoop: null,
    updatedAt: '2026-11-18T00:00:00Z', ...patch,
  }
}

function saved(id: string, patch: Partial<LessonProgress> = {}): CourseProgress {
  return { taskId: id, videoName: `${id}.mp4`, result: fixtureState.results[id], progress: progress(patch) }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

let root: Root | undefined
let container: HTMLDivElement | undefined
let mediaTimes: WeakMap<HTMLMediaElement, number>
let mediaPaused: WeakMap<HTMLMediaElement, boolean>

function RoutePicker() {
  const navigate = useNavigate()
  return createElement('button', { 'data-testid': 'other-lesson', onClick: () => navigate('/lesson/second') }, 'second')
}

function tree() {
  return createElement(MemoryRouter, { initialEntries: ['/lesson/first'] },
    createElement(RoutePicker),
    createElement(Routes, null,
      createElement(Route, { path: '/lesson/:taskId', element: createElement(LessonPage) })))
}

async function render() {
  if (!root) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  await act(async () => {
    root!.render(tree())
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

function teacher() { return container!.querySelector('video') as HTMLVideoElement | null }
function transport() {
  return JSON.parse(container!.querySelector('[data-testid="transport-state"]')!.textContent!) as {
    playing: boolean; currentTime: number; duration: number; currentSegment: number
  }
}
function beat() { return container!.querySelector('.font-bold.select-none')?.textContent }
function frame(time: number) {
  act(() => {
    const video = teacher()!
    video.currentTime = time
    video.dispatchEvent(new Event('timeupdate'))
    const callbacks = [...fixtureState.raf.values()]
    fixtureState.raf.clear()
    for (const callback of callbacks) callback(performance.now())
  })
}

beforeEach(() => {
  useLessonStore.getState().reset()
  fixtureState.ready = true
  fixtureState.courses = {}
  fixtureState.results = { first: result('first'), second: result('second') }
  fixtureState.saveGate = null
  fixtureState.resultGate = null
  fixtureState.recomputed = null
  fixtureState.restored = null
  fixtureState.recomputeGate = null
  fixtureState.writes = []
  fixtureState.raf.clear()
  fixtureState.nextRaf = 0
  mediaTimes = new WeakMap()
  mediaPaused = new WeakMap()
  vi.clearAllMocks()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++fixtureState.nextRaf
    fixtureState.raf.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => fixtureState.raf.delete(id))
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(1)
  vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(8)
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function () {
    return mediaPaused.get(this) ?? true
  })
  vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'get').mockImplementation(function () {
    return mediaTimes.get(this) ?? 0
  })
  vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'set').mockImplementation(function (value: number) {
    mediaTimes.set(this, value)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function () {
    mediaPaused.set(this, false)
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () {
    mediaPaused.set(this, true)
    this.dispatchEvent(new Event('pause'))
  })
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  container?.remove()
  container = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('LessonPage asynchronous load lifecycle with real transport hooks', () => {
  it('binds beats, section tracking, timeline and play/pause after a delayed new-course save', async () => {
    const saving = deferred<void>()
    fixtureState.saveGate = saving.promise
    await render()
    expect(progressMethods.saveCourse).toHaveBeenCalledOnce()
    expect(teacher()).toBeNull()
    const writesBeforeSave = [...fixtureState.writes]

    await act(async () => { saving.resolve(); await saving.promise })
    await flush()
    expect(teacher()).not.toBeNull()
    expect(fixtureState.raf.size).toBeGreaterThan(0)
    frame(1.25)
    expect(beat()).toBe('3')
    expect(transport()).toMatchObject({ currentTime: 1.25, duration: 8, playing: false })
    await act(async () => { await teacher()!.play() })
    expect(transport().playing).toBe(true)
    frame(4.25)
    expect(beat()).toBe('1')
    expect(transport().currentSegment).toBe(2)
    expect(container!.querySelector('[data-testid="lesson-position"]')!.textContent).toBe('2/2')
    act(() => teacher()!.pause())
    expect(transport().playing).toBe(false)
    expect(writesBeforeSave).toEqual([])
  })

  it('waits for stored progress before fetching/publishing a result or persisting defaults', async () => {
    fixtureState.ready = false
    fixtureState.courses.first = saved('first', { beatOffset: 2, currentSegment: 2, playbackRate: 0.5 })
    await render()
    expect(api.getResult).not.toHaveBeenCalled()
    expect(teacher()).toBeNull()
    expect(fixtureState.writes).toEqual([])

    const fetching = deferred<AnalysisResult>()
    fixtureState.resultGate = fetching.promise
    fixtureState.ready = true
    await render()
    expect(api.getResult).toHaveBeenCalledOnce()
    expect(fixtureState.courses.first.progress).toMatchObject({ beatOffset: 2, currentSegment: 2, playbackRate: 0.5 })
    expect(fixtureState.writes).toEqual([])
    await act(async () => { fetching.resolve(fixtureState.results.first); await fetching.promise })
    await flush()

    expect(useLessonStore.getState()).toMatchObject({ beatOffset: 2, draftBeatOffset: 2, currentSegment: 2, playbackRate: 0.5 })
    expect(teacher()!.playbackRate).toBe(0.5)
    expect(teacher()!.currentTime).toBe(1)
    expect(fixtureState.writes.length).toBeGreaterThan(0)
    expect(fixtureState.writes[0].patch).toMatchObject({ beatOffset: 2, currentSegment: 2, playbackRate: 0.5 })
    frame(1.75)
    expect(beat()).toBe('2')
    expect(transport().currentSegment).toBe(2)
  })

  it('applies saved 0.5x to the newly mounted media even when the store already has 0.5x', async () => {
    useLessonStore.setState({ playbackRate: 0.5 })
    fixtureState.courses.first = saved('first', { currentSegment: 2, playbackRate: 0.5 })
    await render()
    expect(teacher()).not.toBeNull()
    expect(teacher()!.playbackRate).toBe(0.5)
    expect(teacher()!.currentTime).toBe(4)
    expect(teacher()!.paused).toBe(true)
    frame(4.25)
    expect(beat()).toBe('1')
    expect(transport().currentTime).toBe(4.25)
  })

  it('does not save the previous lesson state into a pending route and restores the new lesson position', async () => {
    fixtureState.courses.first = saved('first', { currentSegment: 2, playbackRate: 0.5 })
    fixtureState.courses.second = saved('second', { currentSegment: 1, beatOffset: 2, playbackRate: 0.75 })
    await render()
    frame(6.25)
    fixtureState.writes = []
    const fetching = deferred<AnalysisResult>()
    fixtureState.resultGate = fetching.promise
    act(() => (container!.querySelector('[data-testid="other-lesson"]') as HTMLButtonElement).click())
    await flush()
    expect(fixtureState.writes.filter((write) => write.id === 'second')).toEqual([])
    expect(fixtureState.courses.second.progress).toMatchObject({ currentSegment: 1, beatOffset: 2, playbackRate: 0.75 })

    await act(async () => { fetching.resolve(fixtureState.results.second); await fetching.promise })
    await flush()
    expect(teacher()!.getAttribute('src')).toBe('/api/v1/video/second')
    expect(teacher()!.currentTime).toBe(0)
    expect(teacher()!.playbackRate).toBe(0.75)
    expect(useLessonStore.getState()).toMatchObject({ currentSegment: 1, beatOffset: 2, playbackRate: 0.75 })
    expect(fixtureState.writes.filter((write) => write.id === 'second')[0].patch)
      .toMatchObject({ currentSegment: 1, beatOffset: 2, playbackRate: 0.75 })
  })

  it.each(['single', 'ab'] as const)('accepts corrected BPM without moving the teacher, preserving %s loop and physical AB points', async (mode) => {
    const abLoop = { enabled: mode === 'ab', aTime: 4, bTime: 7, aBeat: 9, bBeat: 15 }
    fixtureState.courses.first = saved('first', {
      currentSegment: 2, playbackRate: 0.5, loopEnabled: true, loopMode: mode,
      voiceVolume: 1.2, metronomeSound: 'wood', metronomeRate: 'half', abLoop,
    })
    await render()
    const video = teacher()!
    if (mode === 'single') await act(async () => { await video.play() })
    frame(5.25)
    const pausedBefore = video.paused
    const setter = vi.mocked(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!)
    setter.mockClear()
    vi.mocked(video.play).mockClear()
    vi.mocked(video.pause).mockClear()
    fixtureState.recomputed = {
      ...fixtureState.results.first, bpm: 60,
      segments: [{ index: 1, startTime: 0, endTime: 8, type: 'dance',
        beats: Array.from({ length: 8 }, (_, index) => index) }],
    }

    await act(async () => {
      ;(container!.querySelector('[data-testid="apply-bpm"]') as HTMLButtonElement).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await flush()

    expect(api.recompute).toHaveBeenCalledWith('first', { mode: 'fixedBpm', bpm: 60, rhythm_revision: null })
    expect(teacher()).toBe(video)
    expect(video.currentTime).toBe(5.25)
    expect(video.paused).toBe(pausedBefore)
    expect(video.playbackRate).toBe(0.5)
    expect(setter).not.toHaveBeenCalled()
    expect(video.play).not.toHaveBeenCalled()
    expect(video.pause).not.toHaveBeenCalled()
    const physicalAB = { enabled: mode === 'ab', aTime: 4, bTime: 7 }
    expect(useLessonStore.getState()).toMatchObject({
      currentSegment: 1, playbackRate: 0.5, loopMode: mode, loopEnabled: true, abLoop: physicalAB,
      voiceVolume: 1.2, metronomeSound: 'wood', metronomeRate: 'half',
    })
    expect(fixtureState.courses.first.result).toEqual(fixtureState.recomputed)
    expect(fixtureState.courses.first.progress).toMatchObject({
      currentSegment: 1, loopMode: mode, loopEnabled: true, abLoop: physicalAB, playbackRate: 0.5,
    })
    frame(5.25)
    expect(beat()).toBe('6')
    expect(transport().currentSegment).toBe(1)
  })

  it('keeps the player and previous lesson on a rejected BPM request', async () => {
    fixtureState.courses.first = saved('first', { currentSegment: 2, learnedSegments: [2] })
    await render()
    const video = teacher()
    const previous = structuredClone(fixtureState.courses.first.result)
    act(() => (container!.querySelector('[data-testid="apply-bpm"]') as HTMLButtonElement).click())
    await flush()
    expect(teacher()).toBe(video)
    expect(fixtureState.courses.first.result).toEqual(previous)
    expect(useLessonStore.getState().learnedSegments).toEqual([2])
    expect(document.body.textContent).toContain('原拍点仍可练习')
  })

  it.each(['offset', 'server'] as const)('undoes %s without seeking and restores grid-bound progress', async (kind) => {
    fixtureState.courses.first = saved('first', {
      playbackRate: 0.5, learnedSegments: [2], loopMode: 'multi', loopSegmentIds: [2],
      abLoop: { enabled: false, aTime: 0, bTime: 8, aBeat: 0, bBeat: 0 },
    })
    fixtureState.recomputed = {
      ...fixtureState.results.first, bpm: 60, rhythm_revision: 'edit', can_undo_rhythm: true,
      segments: [{ index: 1, startTime: 0, endTime: 8, type: 'dance',
        beats: Array.from({ length: 8 }, (_, index) => index) }],
    }
    fixtureState.restored = { ...fixtureState.results.first, rhythm_revision: 'undo', can_undo_rhythm: false }
    await render()
    const video = teacher()!
    await act(async () => { await video.play() })
    frame(5.25)
    const click = (name: string) =>
      act(() => (container!.querySelector(`[data-testid="${name}"]`) as HTMLButtonElement).click())
    click(kind === 'offset' ? 'adjust-offset' : 'apply-bpm')
    await flush()
    expect(useLessonStore.getState().learnedSegments).toEqual([])
    expect(fixtureState.courses.first.rhythmUndo?.kind).toBe(kind)
    const setter = vi.mocked(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!)
    setter.mockClear()
    click('undo-rhythm')
    await flush()

    expect(teacher()).toBe(video)
    expect(video.currentTime).toBe(5.25)
    expect(video.paused).toBe(false)
    expect(video.playbackRate).toBe(0.5)
    expect(setter).not.toHaveBeenCalled()
    expect(useLessonStore.getState()).toMatchObject({
      currentSegment: 2, beatOffset: 0, learnedSegments: [2], loopMode: 'multi', loopSegmentIds: [2],
      abLoop: { aTime: 0, bTime: 8, aBeat: 0, bBeat: 0 },
    })
    expect(fixtureState.courses.first.result.bpm).toBe(120)
    expect(fixtureState.courses.first.rhythmUndo?.kind).toBe('consumed')
    expect(container!.querySelector('[data-testid="undo-rhythm"]')).toBeNull()
    if (kind === 'server') expect(api.undoRecompute).toHaveBeenCalledWith('first', 'edit')
    else expect(api.undoRecompute).not.toHaveBeenCalled()
  })

  it('ignores a late BPM result from the previous lesson after routing to another lesson', async () => {
    fixtureState.courses.first = saved('first', { currentSegment: 2, playbackRate: 0.5 })
    fixtureState.courses.second = saved('second', {
      currentSegment: 2, playbackRate: 0.75, learnedSegments: [2],
    })
    await render()
    const recomputing = deferred<AnalysisResult>()
    fixtureState.recomputeGate = recomputing.promise
    act(() => (container!.querySelector('[data-testid="apply-bpm"]') as HTMLButtonElement).click())
    await flush()
    expect(api.recompute).toHaveBeenCalledWith('first', { mode: 'fixedBpm', bpm: 60, rhythm_revision: null })

    act(() => (container!.querySelector('[data-testid="other-lesson"]') as HTMLButtonElement).click())
    await flush()
    frame(5.25)
    const secondVideo = teacher()!
    const secondBefore = structuredClone(fixtureState.courses.second)
    const writesBefore = fixtureState.writes.filter((write) => write.id === 'second').length
    expect(secondVideo.getAttribute('src')).toBe('/api/v1/video/second')
    expect(secondVideo.playbackRate).toBe(0.75)

    const firstRecomputed: AnalysisResult = {
      ...fixtureState.results.first, bpm: 60,
      segments: [{ index: 1, startTime: 0, endTime: 8, type: 'dance',
        beats: Array.from({ length: 8 }, (_, index) => index) }],
    }
    await act(async () => { recomputing.resolve(firstRecomputed); await recomputing.promise })
    await flush()

    expect(teacher()).toBe(secondVideo)
    expect(secondVideo.currentTime).toBe(5.25)
    expect(secondVideo.playbackRate).toBe(0.75)
    expect(secondVideo.paused).toBe(true)
    expect(JSON.parse(container!.querySelector('[data-testid="section-grid"]')!.textContent!))
      .toEqual(fixtureState.results.second.segments)
    expect(fixtureState.courses.second).toEqual(secondBefore)
    expect(fixtureState.writes.filter((write) => write.id === 'second')).toHaveLength(writesBefore)
    expect(useLessonStore.getState()).toMatchObject({
      currentSegment: 2, playbackRate: 0.75, beatOffset: 0, learnedSegments: [2],
    })
    frame(5.25)
    expect(beat()).toBe('3')
  })

  it('maps a delayed BPM result using the latest offset and focused-loop setting', async () => {
    fixtureState.courses.first = saved('first', { currentSegment: 2 })
    await render()
    const video = teacher()!
    await act(async () => { await video.play() })
    frame(5.25)
    const recomputing = deferred<AnalysisResult>()
    fixtureState.recomputeGate = recomputing.promise
    act(() => (container!.querySelector('[data-testid="apply-bpm"]') as HTMLButtonElement).click())
    await flush()

    // Practice controls remain available while the backend recomputes the grid.
    act(() => useLessonStore.setState({
      beatOffset: 2, draftBeatOffset: 2, loopEnabled: true, loopMode: 'single',
    }))
    frame(5.25)
    const setter = vi.mocked(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!)
    setter.mockClear()
    await act(async () => {
      recomputing.resolve({ ...fixtureState.results.first, bpm: 60,
        segments: [{ index: 1, startTime: 0, endTime: 8, type: 'dance',
          beats: Array.from({ length: 8 }, (_, i) => i) }] })
      await recomputing.promise
    })
    await flush()

    expect(useLessonStore.getState()).toMatchObject({
      beatOffset: 2, draftBeatOffset: 2, loopEnabled: true, loopMode: 'single', currentSegment: 2,
    })
    expect(fixtureState.courses.first.progress).toMatchObject({
      beatOffset: 2, loopEnabled: true, loopMode: 'single', currentSegment: 2,
    })
    expect(video.currentTime).toBe(5.25)
    expect(video.paused).toBe(false)
    expect(setter).not.toHaveBeenCalled()
    frame(5.25)
    expect(beat()).toBe('4')
    expect(transport().currentSegment).toBe(2)
  })

  it('does not change another lesson store after an old BPM request resolves following unmount', async () => {
    fixtureState.courses.first = saved('first', { currentSegment: 2 })
    await render()
    const recomputing = deferred<AnalysisResult>()
    fixtureState.recomputeGate = recomputing.promise
    act(() => (container!.querySelector('[data-testid="apply-bpm"]') as HTMLButtonElement).click())
    await flush()
    act(() => root!.unmount())
    root = undefined
    useLessonStore.setState({ currentSegment: 2, playbackRate: 0.75, learnedSegments: [2] })
    const before = useLessonStore.getState()
    const cachedBefore = structuredClone(fixtureState.courses.first)
    await act(async () => {
      recomputing.resolve({ ...fixtureState.results.first, bpm: 60,
        segments: [{ index: 1, startTime: 0, endTime: 8, type: 'dance',
          beats: Array.from({ length: 8 }, (_, i) => i) }] })
      await recomputing.promise
    })
    expect(useLessonStore.getState()).toBe(before)
    expect(fixtureState.courses.first).toEqual(cachedBefore)
  })
})
