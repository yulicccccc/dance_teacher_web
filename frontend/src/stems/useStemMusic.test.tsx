import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: vi.fn(), ensure: vi.fn(), manifest: vi.fn(), retry: vi.fn(),
  urls: vi.fn((_manifest: unknown, melody = false) => ({ vocals: '/v', drums: '/d', bass: '/b', other: melody ? '/c' : '/o' })),
  context: { state: 'running', createMediaElementSource: vi.fn(), resume: vi.fn() },
  register: vi.fn(), create: vi.fn(), lease: vi.fn(), release: vi.fn(), dispose: vi.fn(),
}))
vi.mock('./stemApi', () => ({ getStemStatus: mocks.status, ensureStems: mocks.ensure,
  getStemManifest: mocks.manifest, retryStems: mocks.retry, stemUrls: mocks.urls }))
vi.mock('../audio/countVoiceAudio', () => ({
  getPracticeAudioContext: () => mocks.context, registerPracticeMusic: mocks.register,
}))
vi.mock('../audio/stemAudioLayer', () => ({ createStemAudioLayer: mocks.create }))
vi.mock('./practiceActivity', () => ({ PracticeActivityLease: class {
  acquireAndWait = mocks.lease
  release = mocks.release
  dispose = mocks.dispose
} }))

import { useStemMusic } from './useStemMusic'
import { allStemsEnabled, saveStemPreference, readStemPreference } from './stemPreferences'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cacheKey = 'a'.repeat(64)
const readyManifest = { cacheKey, schemaVersion: 1,
  timeline: { duration: 10, sampleRate: 44100, channels: 2, frameCount: 441000 },
  recommendedSharedMusicGain: 0.8, urls: {} }
const melodyManifest = { ...readyManifest, melody: {
  cacheKey: 'b'.repeat(64), url: '/c', recommendedSharedMusicGain: 0.6,
} }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('Stem music layer — practice state and cancellation', () => {
  let root: Root
  let host: HTMLDivElement
  let latest: ReturnType<typeof useStemMusic>
  let layer: { active: boolean; node: AudioNode; prepare: ReturnType<typeof vi.fn>;
    activate: ReturnType<typeof vi.fn>; deactivate: ReturnType<typeof vi.fn>;
    setMix: ReturnType<typeof vi.fn>; replaceOtherSource: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
  let unregister: ReturnType<typeof vi.fn>
  let video: HTMLVideoElement
  let videoRef: { current: HTMLVideoElement }
  function Harness({ id = 'lesson-a', ready = true, playing = false }) {
    latest = useStemMusic(id, ready, videoRef, playing)
    return null
  }
  async function render(id = 'lesson-a', ready = true, playing = false) {
    await act(async () => {
      root.render(createElement(Harness, { id, ready, playing }))
      for (let i = 0; i < 12; i++) await Promise.resolve()
    })
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    localStorage.clear()
    video = document.createElement('video')
    video.currentTime = 23.4
    video.playbackRate = 0.5
    videoRef = { current: video }
    layer = { active: false, node: {} as AudioNode, prepare: vi.fn().mockResolvedValue(undefined),
      activate: vi.fn().mockImplementation(async () => { layer.active = true }),
      deactivate: vi.fn().mockImplementation(() => { layer.active = false }),
      setMix: vi.fn(), replaceOtherSource: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }
    unregister = vi.fn()
    mocks.create.mockReturnValue(layer)
    mocks.register.mockReturnValue(unregister)
    mocks.status.mockResolvedValue({ status: 'ready', enabled: true })
    mocks.manifest.mockResolvedValue(readyManifest)
    mocks.ensure.mockResolvedValue({ status: 'queued', enabled: true })
    mocks.retry.mockResolvedValue({ status: 'queued', enabled: true })
    mocks.lease.mockResolvedValue(undefined)
    mocks.release.mockResolvedValue(undefined)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })
  it('defaults to Original without creating audio sources or changing the teacher transport', async () => {
    await render()
    expect(latest.manifest).toEqual(readyManifest)
    expect(latest.source).toBe('original')
    expect(mocks.create).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(23.4)
    expect(video.playbackRate).toBe(0.5)
    expect(video.paused).toBe(true)
  })
  it('switches only music, retains mute selection through Focus, and disconnects Original handoff', async () => {
    await render()
    await act(async () => latest.selectSource('separated'))
    expect(latest.source).toBe('separated')
    act(() => latest.toggleStem('bass'))
    const selected = { ...latest.enabled }
    act(() => latest.focusStem('bass'))
    expect(latest.focused).toBe('bass')
    expect(latest.enabled).toEqual(selected)
    act(() => latest.focusStem('bass'))
    expect(latest.enabled).toEqual(selected)
    expect(latest.focused).toBeNull()
    await act(async () => latest.selectSource('original'))
    expect(unregister).toHaveBeenCalledOnce()
    expect(video.currentTime).toBe(23.4)
    expect(video.playbackRate).toBe(0.5)
  })
  it('locks source changes while recording but permits independent mute and Focus', async () => {
    await render()
    await act(async () => latest.selectSource('separated'))
    act(() => latest.setRecordingBusy(true))
    await act(async () => latest.selectSource('original'))
    expect(latest.source).toBe('separated')
    act(() => latest.toggleStem('vocals'))
    act(() => latest.focusStem('drums'))
    expect(latest.enabled.vocals).toBe(false)
    expect(layer.setMix).toHaveBeenLastCalledWith(latest.enabled, 'drums')
    expect(unregister).not.toHaveBeenCalled()
  })
  it('cancels an unsettled activate even after active=true when recording begins', async () => {
    await render()
    const waiting = deferred<void>()
    layer.activate.mockImplementation(() => { layer.active = true; return waiting.promise })
    let switchPromise!: Promise<void>
    await act(async () => {
      switchPromise = latest.selectSource('separated')
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
    expect(layer.active).toBe(true)
    expect(latest.switching).toBe(true)
    act(() => latest.setRecordingBusy(true))
    expect(layer.active).toBe(false)
    expect(latest.source).toBe('original')
    await act(async () => { waiting.resolve(); await switchPromise })
    expect(latest.source).toBe('original')
    expect(latest.recordingBusy).toBe(true)
    expect(unregister).toHaveBeenCalledOnce()
  })
  it('ignores late activation completion instead of undoing a newer successful switch', async () => {
    await render()
    const old = deferred<void>()
    layer.activate.mockImplementationOnce(() => { layer.active = true; return old.promise })
    let first!: Promise<void>
    await act(async () => { first = latest.selectSource('separated'); await Promise.resolve(); await Promise.resolve() })
    await act(async () => latest.selectSource('original'))
    await act(async () => latest.selectSource('separated'))
    expect(latest.source).toBe('separated')
    await act(async () => { old.resolve(); await first })
    expect(latest.source).toBe('separated')
    expect(layer.active).toBe(true)
    expect(unregister).toHaveBeenCalledOnce()
  })
  it('resets only its own music state on lesson change without overwriting another preference', async () => {
    const preferred = { ...allStemsEnabled(), vocals: false, bass: false }
    saveStemPreference(`lesson-b:${cacheKey}`, preferred)
    await render()
    await act(async () => latest.selectSource('separated'))
    act(() => latest.setRecordingBusy(true))
    await render('lesson-b')
    expect(latest.source).toBe('original')
    expect(latest.switching).toBe(false)
    expect(latest.recordingBusy).toBe(false)
    expect(latest.enabled).toEqual(preferred)
    expect(readStemPreference(`lesson-b:${cacheKey}`)).toEqual(preferred)
    expect(layer.dispose).toHaveBeenCalledOnce()
  })
  it('retries transient automatic ensure failure but never re-separates every successful poll', async () => {
    mocks.status.mockResolvedValue({ status: 'waiting_for_core', enabled: true })
    mocks.ensure.mockRejectedValueOnce(new Error('transient')).mockResolvedValue({ status: 'queued', enabled: true })
    await render()
    expect(latest.job.status).toBe('failed')
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(mocks.ensure).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(6000))
    expect(mocks.ensure).toHaveBeenCalledTimes(2)
  })
  it('discards a cancelled retry response from a previous lesson', async () => {
    await render()
    const waiting = deferred<{ status: string; enabled: boolean }>()
    mocks.retry.mockReturnValue(waiting.promise)
    let request!: Promise<void>
    act(() => { request = latest.retry() })
    const signal = mocks.retry.mock.calls[0][1] as AbortSignal
    await render('lesson-b')
    expect(signal.aborted).toBe(true)
    await act(async () => { waiting.resolve({ status: 'failed', enabled: true }); await request })
    expect(latest.job.status).toBe('ready')
  })
  it('fails back to Original and exposes the music error without touching lesson transport', async () => {
    await render()
    layer.prepare.mockRejectedValue(new Error('decode unavailable'))
    await act(async () => latest.selectSource('separated'))
    expect(latest.source).toBe('original')
    expect(latest.audioError).toBe('decode unavailable')
    expect(latest.switching).toBe(false)
    expect(layer.dispose).toHaveBeenCalledOnce()
    expect(video.currentTime).toBe(23.4)
  })
  it('does no stem networking for demo or an unready lesson', async () => {
    await render('demo')
    await render('lesson-a', false)
    expect(mocks.status).not.toHaveBeenCalled()
    expect(mocks.ensure).not.toHaveBeenCalled()
  })

  it('ensures a missing C derivative once and refreshes ready metadata without resetting user selection', async () => {
    mocks.status.mockResolvedValue({ status: 'ready', enabled: true, melody: { status: 'not_started' } })
    mocks.ensure.mockResolvedValue({ status: 'ready', enabled: true, melody: { status: 'queued' } })
    await render()
    expect(mocks.ensure).toHaveBeenCalledOnce()
    act(() => latest.toggleStem('bass'))
    act(() => latest.focusStem('drums'))
    const chosen = { ...latest.enabled }
    mocks.status.mockResolvedValue({ status: 'ready', enabled: true, melody: { status: 'ready' } })
    mocks.manifest.mockResolvedValue(melodyManifest)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(latest.manifest).toEqual(melodyManifest)
    expect(latest.enabled).toEqual(chosen)
    expect(latest.focused).toBe('drums')
    expect(latest.source).toBe('original')
    expect(latest.audioError).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(6000))
    expect(mocks.ensure).toHaveBeenCalledOnce()
    expect(mocks.manifest).toHaveBeenCalledTimes(2)
  })

  it('selecting C in Original changes no transport; first Stem playback uses C URLs and safe common gain', async () => {
    mocks.manifest.mockResolvedValue(melodyManifest)
    await render()
    await act(async () => latest.selectMelody(true))
    expect(latest.melody).toBe(true)
    expect(latest.source).toBe('original')
    expect(mocks.create).not.toHaveBeenCalled()
    await act(async () => latest.selectSource('separated'))
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      urls: { vocals: '/v', drums: '/d', bass: '/b', other: '/c' }, musicGain: 0.6,
    }))
    expect(latest.source).toBe('separated')
    expect(video.currentTime).toBe(23.4)
    expect(video.playbackRate).toBe(0.5)
    expect(video.paused).toBe(true)
  })

  it('swapping C inside the active graph keeps all four selection states and Focus', async () => {
    mocks.manifest.mockResolvedValue(melodyManifest)
    await render()
    await act(async () => latest.selectSource('separated'))
    act(() => latest.toggleStem('vocals'))
    act(() => latest.focusStem('bass'))
    const chosen = { ...latest.enabled }
    await act(async () => latest.selectMelody(true))
    expect(layer.replaceOtherSource).toHaveBeenLastCalledWith('/c', 0.6)
    expect(latest.melody).toBe(true)
    expect(latest.enabled).toEqual(chosen)
    expect(latest.focused).toBe('bass')
    expect(mocks.register).toHaveBeenCalledOnce()
    expect(mocks.create).toHaveBeenCalledOnce()
    await act(async () => latest.selectMelody(false))
    expect(layer.replaceOtherSource).toHaveBeenLastCalledWith('/o', 0.8)
    expect(latest.enabled).toEqual(chosen)
  })

  it('only-melody is an explicit Other-only preset while C can still mix with the other stems', async () => {
    mocks.manifest.mockResolvedValue(melodyManifest)
    await render()
    act(() => latest.focusStem('drums'))
    await act(async () => latest.listenOnlyMelody())
    expect(latest.source).toBe('separated')
    expect(latest.melody).toBe(true)
    expect(latest.focused).toBeNull()
    expect(latest.enabled).toEqual({ vocals: false, drums: false, bass: false, other: true })
    act(() => latest.toggleStem('drums'))
    expect(latest.enabled.drums).toBe(true)
    expect(latest.melody).toBe(true)
    expect(layer.setMix).toHaveBeenLastCalledWith(latest.enabled, null)
  })

  it('recording locks the C file selector and preset, but not stem mute and Focus', async () => {
    mocks.manifest.mockResolvedValue(melodyManifest)
    await render()
    await act(async () => latest.selectSource('separated'))
    act(() => latest.setRecordingBusy(true))
    await act(async () => latest.selectMelody(true))
    await act(async () => latest.listenOnlyMelody())
    expect(latest.melody).toBe(false)
    expect(latest.enabled).toEqual(allStemsEnabled())
    expect(layer.replaceOtherSource).not.toHaveBeenCalled()
    act(() => latest.toggleStem('vocals'))
    act(() => latest.focusStem('other'))
    expect(latest.enabled.vocals).toBe(false)
    expect(latest.focused).toBe('other')
  })

  it.each(['original', 'recording'] as const)('late C source handoff cannot revive audio after %s cancellation', async (cancel) => {
    mocks.manifest.mockResolvedValue(melodyManifest)
    await render()
    await act(async () => latest.selectSource('separated'))
    const waiting = deferred<void>()
    layer.replaceOtherSource.mockReturnValue(waiting.promise)
    let switching!: Promise<void>
    await act(async () => {
      switching = latest.selectMelody(true)
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    expect(latest.switching).toBe(true)
    if (cancel === 'recording') act(() => latest.setRecordingBusy(true))
    else await act(async () => latest.selectSource('original'))
    await act(async () => { waiting.resolve(); await switching })
    expect(latest.source).toBe('original')
    expect(latest.melody).toBe(false)
    expect(layer.active).toBe(false)
    expect(video.currentTime).toBe(23.4)
    if (cancel === 'recording') act(() => latest.setRecordingBusy(false))
    await act(async () => latest.selectSource('separated'))
    expect(layer.dispose).toHaveBeenCalledOnce()
    expect(mocks.create).toHaveBeenCalledTimes(2)
    expect(latest.melody).toBe(false)
  })

  it('derivative generation failure keeps four-track playback and uses explicit retry', async () => {
    mocks.status.mockResolvedValue({ status: 'ready', enabled: true, melody: { status: 'failed', error: 'temporary' } })
    await render()
    expect(mocks.ensure).not.toHaveBeenCalled()
    await act(async () => latest.selectSource('separated'))
    expect(latest.source).toBe('separated')
    expect(latest.audioError).toBeNull()
    mocks.retry.mockResolvedValue({ status: 'ready', enabled: true, melody: { status: 'queued' } })
    await act(async () => latest.retry())
    expect(mocks.retry).toHaveBeenCalledOnce()
    expect(latest.job.melody?.status).toBe('queued')
  })
})
