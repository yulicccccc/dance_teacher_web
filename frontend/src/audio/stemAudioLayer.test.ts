import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStemAudioLayer, type StemAudioLayer } from './stemAudioLayer'
import { STEM_NAMES } from './stemMix'

class MediaMock extends EventTarget {
  volume = 0.7
  muted = false
  paused = true
  ended = false
  seeking = false
  readyState = 0
  playbackRate = 1
  preservesPitch = true
  preload = ''
  crossOrigin = ''
  src = ''
  seekWrites: number[] = []
  position = 0
  canLoad = true
  deferredSeek = false
  play = vi.fn(async () => { this.paused = false })
  pause = vi.fn(() => { this.paused = true })
  load = vi.fn(() => {
    if (!this.canLoad || !this.src) return
    this.readyState = 3
    queueMicrotask(() => this.dispatchEvent(new Event('canplay')))
  })
  removeAttribute = vi.fn((name: string) => { if (name === 'src') this.src = '' })
  get currentTime() { return this.position }
  set currentTime(value: number) {
    this.position = value
    this.seekWrites.push(value)
    this.seeking = this.deferredSeek
  }
  emit(name: string) { this.dispatchEvent(new Event(name)) }
}

function param(value: number) {
  const result = {
    value,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn((next: number) => { result.value = next }),
    linearRampToValueAtTime: vi.fn((next: number) => { result.value = next }),
  }
  return result
}

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function settle() {
  for (let i = 0; i < 15; i++) await Promise.resolve()
}

describe('teacher-master event-driven stem audio layer', () => {
  let video: MediaMock
  let audio: MediaMock[]
  let gains: ReturnType<typeof makeGain>[]
  let sources: ReturnType<typeof makeSource>[]
  let context: EventTarget & {
    state: string
    currentTime: number
    resume: ReturnType<typeof vi.fn>
    createGain: ReturnType<typeof vi.fn>
    createMediaElementSource: ReturnType<typeof vi.fn>
  }
  let layers: StemAudioLayer[]
  let onError: ReturnType<typeof vi.fn>

  function makeGain() {
    return { gain: param(1), connect: vi.fn(), disconnect: vi.fn() }
  }
  function makeSource() { return { connect: vi.fn(), disconnect: vi.fn() } }
  function makeLayer(musicGain = 1) {
    const layer = createStemAudioLayer({
      video: video as unknown as HTMLVideoElement,
      urls: Object.fromEntries(STEM_NAMES.map((name) => [name, `/immutable/${name}.wav?v=cachehash`])) as Record<(typeof STEM_NAMES)[number], string>,
      audioContext: context as unknown as AudioContext,
      onError,
      musicGain,
    })
    layers.push(layer)
    return layer
  }

  beforeEach(() => {
    video = new MediaMock()
    video.readyState = 4
    video.position = 83.4
    audio = []
    gains = []
    sources = []
    layers = []
    onError = vi.fn()
    const originalCreate = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tag, options) => {
      if (tag !== 'audio') return originalCreate(tag, options)
      const media = new MediaMock()
      audio.push(media)
      return media as unknown as HTMLAudioElement
    })
    context = Object.assign(new EventTarget(), {
      state: 'running',
      currentTime: 1,
      resume: vi.fn(async () => { context.state = 'running' }),
      createGain: vi.fn(() => { const gain = makeGain(); gains.push(gain); return gain }),
      createMediaElementSource: vi.fn(() => { const source = makeSource(); sources.push(source); return source }),
    })
  })

  afterEach(() => {
    for (const layer of layers) layer.dispose()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('prepares one graph, keeps a paused teacher at its exact position and rate', async () => {
    video.playbackRate = 0.5
    const layer = makeLayer()
    await Promise.all([layer.prepare(), layer.prepare()])
    await layer.activate()
    expect(layer.active).toBe(true)
    expect(video.position).toBe(83.4)
    expect(video.seekWrites).toEqual([])
    expect(video.pause).not.toHaveBeenCalled()
    expect(video.play).not.toHaveBeenCalled()
    expect(video.muted).toBe(true)
    expect(context.createMediaElementSource).toHaveBeenCalledTimes(4)
    for (const media of audio) {
      expect(media.currentTime).toBe(83.4)
      expect(media.playbackRate).toBe(0.5)
      expect(media.play).not.toHaveBeenCalled()
      expect(media.load).toHaveBeenCalledTimes(1)
    }
    sources.forEach((source, i) => expect(source.connect).toHaveBeenCalledWith(gains[i + 1]))
    gains.slice(1).forEach((gain) => expect(gain.connect).toHaveBeenCalledWith(layer.node))
  })

  it('applies conservative shared music headroom without changing individual stem balance', async () => {
    video.paused = false
    const layer = makeLayer(0.6)
    await layer.activate()
    expect(gains[0].gain.value).toBeCloseTo(0.42)
    expect(gains.slice(1).map((gain) => gain.gain.value)).toEqual([1, 1, 1, 1])
    expect(() => makeLayer(0)).toThrow(RangeError)
    expect(() => makeLayer(Number.NaN)).toThrow(RangeError)
    expect(() => makeLayer(1.5)).toThrow(RangeError)
  })

  it('preserves playing state, pitch behavior, volume, and restores only Original mute', async () => {
    video.paused = false
    video.playbackRate = 1.5
    video.preservesPitch = false
    const layer = makeLayer()
    await layer.activate()
    expect(gains[0].gain.value).toBe(0.7)
    for (const media of audio) {
      expect(media.play).toHaveBeenCalledTimes(1)
      expect(media.preservesPitch).toBe(false)
      expect(media.playbackRate).toBe(1.5)
    }
    video.volume = 0.4
    video.emit('volumechange')
    expect(gains[0].gain.value).toBe(0.4)
    layer.deactivate()
    expect(video.muted).toBe(false)
    expect(video.paused).toBe(false)
    expect(video.playbackRate).toBe(1.5)
    expect(video.position).toBe(83.4)
    expect(gains[0].gain.value).toBe(0)
    expect(audio.every((media) => media.paused)).toBe(true)
  })

  it('mix changes and Focus never seek or modify the teacher, including all-muted', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    const writes = audio.map((media) => media.seekWrites.length)
    const selected = { vocals: true, drums: true, bass: false, other: true }
    layer.setMix(selected, 'drums')
    expect(gains.slice(1).map((gain) => gain.gain.value)).toEqual([0.3, 1, 0, 0.3])
    layer.setMix(selected, null)
    expect(gains.slice(1).map((gain) => gain.gain.value)).toEqual([1, 1, 0, 1])
    layer.setMix({ vocals: false, drums: false, bass: false, other: false }, null)
    expect(gains.slice(1).every((gain) => gain.gain.value === 0)).toBe(true)
    expect(audio.map((media) => media.seekWrites.length)).toEqual(writes)
    expect(video.muted).toBe(true)
    expect(layer.active).toBe(true)
    expect(video.seekWrites).toEqual([])
  })

  it('never writes currentTime during uninterrupted playback or timeupdate events', async () => {
    vi.useFakeTimers()
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    const writes = audio.map((media) => media.seekWrites.length)
    for (let i = 0; i < 100; i++) {
      video.position += 0.2
      video.emit('timeupdate')
    }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(audio.map((media) => media.seekWrites.length)).toEqual(writes)
    expect(video.seekWrites).toEqual([])
  })

  it('silences while seeking and resumes only from the seeked master position', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    video.seeking = true
    video.position = 12.34
    video.emit('seeking')
    expect(gains[0].gain.value).toBe(0)
    expect(audio.every((media) => media.paused)).toBe(true)
    video.seeking = false
    video.emit('seeked')
    await settle()
    expect(audio.map((media) => media.currentTime)).toEqual([12.34, 12.34, 12.34, 12.34])
    expect(audio.every((media) => !media.paused)).toBe(true)
    expect(video.paused).toBe(false)
    expect(video.seekWrites).toEqual([])
  })

  it('paused beat navigation remains paused and play/playing do not launch duplicate seeks', async () => {
    const layer = makeLayer()
    await layer.activate()
    video.position = 20
    video.emit('seeked')
    await settle()
    expect(audio.every((media) => media.play.mock.calls.length === 0)).toBe(true)
    video.paused = false
    video.emit('play')
    video.emit('playing')
    await settle()
    expect(audio.map((media) => media.play.mock.calls.length)).toEqual([1, 1, 1, 1])
    video.paused = true
    video.emit('pause')
    expect(audio.every((media) => media.paused)).toBe(true)
  })

  it('waiting and rate changes are event-driven boundaries, not competing clocks', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    video.emit('waiting')
    expect(gains[0].gain.value).toBe(0)
    video.position = 85
    video.emit('playing')
    await settle()
    expect(audio.every((media) => media.currentTime === 85 && !media.paused)).toBe(true)
    video.playbackRate = 0.5
    video.emit('ratechange')
    await settle()
    expect(audio.every((media) => media.playbackRate === 0.5)).toBe(true)
    expect(video.playbackRate).toBe(0.5)
  })

  it('cancelled preparation cannot later mute Original or create a ghost activation', async () => {
    const layer = makeLayer()
    audio.forEach((media) => { media.canLoad = false })
    const activation = layer.activate().catch((error: Error) => error)
    layer.deactivate()
    expect(await activation).toMatchObject({ name: 'AbortError' })
    audio.forEach((media) => { media.readyState = 3; media.emit('canplay') })
    await settle()
    expect(video.muted).toBe(false)
    expect(layer.active).toBe(false)
    expect(audio.every((media) => media.play.mock.calls.length === 0)).toBe(true)
  })

  it('can reactivate after cancellation without a stale handoff cancelling the new one', async () => {
    video.paused = false
    const layer = makeLayer()
    audio.forEach((media) => { media.canLoad = false })
    const first = layer.activate().catch((error: Error) => error)
    layer.deactivate()
    const second = layer.activate()
    audio.forEach((media) => { media.readyState = 3; media.emit('canplay') })
    await second
    expect(await first).toMatchObject({ name: 'AbortError' })
    expect(layer.active).toBe(true)
    expect(video.muted).toBe(true)
    expect(audio.every((media) => !media.paused)).toBe(true)
  })

  it('does not advance followers while the teacher is buffering at activation', async () => {
    video.paused = false
    video.readyState = 2
    const layer = makeLayer()
    await layer.activate()
    expect(audio.every((media) => media.play.mock.calls.length === 0)).toBe(true)
    video.readyState = 4
    video.emit('playing')
    await settle()
    expect(audio.every((media) => !media.paused)).toBe(true)
  })

  it('cancelled pending play promises cannot restart audio after switching Original', async () => {
    video.paused = false
    const layer = makeLayer()
    const plays = audio.map(() => deferred())
    audio.forEach((media, i) => {
      media.play.mockImplementation(async () => { await plays[i].promise; media.paused = false })
    })
    const activation = layer.activate().catch((error: Error) => error)
    await settle()
    layer.deactivate()
    plays.forEach((play) => play.resolve())
    expect(await activation).toMatchObject({ name: 'AbortError' })
    expect(audio.every((media) => media.paused)).toBe(true)
    expect(video.muted).toBe(false)
    expect(gains[0].gain.value).toBe(0)
  })

  it('a rejected play restores Original and late successes are paused', async () => {
    video.paused = false
    const layer = makeLayer()
    const late = deferred()
    audio[0].play.mockRejectedValue(new Error('autoplay denied'))
    audio[1].play.mockImplementation(async () => { await late.promise; audio[1].paused = false })
    await expect(layer.activate()).rejects.toThrow('autoplay denied')
    expect(video.muted).toBe(false)
    late.resolve()
    await settle()
    expect(audio.every((media) => media.paused)).toBe(true)
    expect(gains[0].gain.value).toBe(0)
  })

  it('media errors during Stem playback restore Original and notify the caller', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    audio[2].emit('error')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(video.muted).toBe(false)
    expect(layer.active).toBe(false)
    expect(audio.every((media) => media.paused)).toBe(true)
  })

  it('bounds an unresolved seek and returns to Original with a visible caller error', async () => {
    vi.useFakeTimers()
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    audio[0].deferredSeek = true
    video.position = 32
    video.emit('seeked')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(layer.active).toBe(false)
    expect(video.muted).toBe(false)
    expect(video.paused).toBe(false)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/timed out/) }))
  })

  it('recovers from context resume without an extra statechange cancelling its own play', async () => {
    const layer = makeLayer()
    await layer.activate()
    context.state = 'suspended'
    context.dispatchEvent(new Event('statechange'))
    context.resume.mockImplementation(async () => {
      context.state = 'running'
      context.dispatchEvent(new Event('statechange'))
    })
    video.paused = false
    video.emit('play')
    await settle()
    expect(layer.active).toBe(true)
    expect(audio.every((media) => !media.paused)).toBe(true)
    expect(audio.map((media) => media.play.mock.calls.length)).toEqual([1, 1, 1, 1])
    expect(onError).not.toHaveBeenCalled()
  })

  it('cleans up partially built graphs if media-source support fails', () => {
    context.createMediaElementSource.mockImplementationOnce(() => {
      const source = makeSource()
      sources.push(source)
      return source
    }).mockImplementationOnce(() => { throw new Error('media source unavailable') })
    expect(makeLayer).toThrow('media source unavailable')
    expect(gains[0].disconnect).toHaveBeenCalledTimes(1)
    expect(gains[1].disconnect).toHaveBeenCalledTimes(1)
    expect(sources[0].disconnect).toHaveBeenCalledTimes(1)
    expect(video.muted).toBe(false)
  })

  it('one disposal disconnects owned resources and ignores future transport events', async () => {
    video.muted = true
    const layer = makeLayer()
    await layer.activate()
    layer.dispose()
    layer.dispose()
    expect(video.muted).toBe(true)
    gains.forEach((gain) => expect(gain.disconnect).toHaveBeenCalledTimes(1))
    sources.forEach((source) => expect(source.disconnect).toHaveBeenCalledTimes(1))
    audio.forEach((media) => expect(media.removeAttribute).toHaveBeenCalledTimes(1))
    const writes = audio.map((media) => media.seekWrites.length)
    video.position = 42
    video.emit('seeked')
    window.dispatchEvent(new Event('pageshow'))
    await settle()
    expect(audio.map((media) => media.seekWrites.length)).toEqual(writes)
    await expect(layer.activate()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('times out a never-ready track without muting or interrupting Original', async () => {
    vi.useFakeTimers()
    const layer = makeLayer()
    audio[2].canLoad = false
    const activation = layer.activate().catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await activation).toMatchObject({ message: expect.stringMatching(/timed out/) })
    expect(video.muted).toBe(false)
    expect(video.position).toBe(83.4)
    expect(layer.active).toBe(false)
  })

  it.each([false, true])('replaces only Other with C without a fifth clock; paused=%s', async (paused) => {
    video.paused = paused
    video.playbackRate = 0.5
    const layer = makeLayer(0.8)
    await layer.activate()
    const selected = { vocals: false, drums: true, bass: false, other: true }
    layer.setMix(selected, 'other')
    const oldUrls = audio.map(media => media.src)
    await layer.replaceOtherSource('/immutable/melody.wav?cache=C', 0.6)
    expect(audio).toHaveLength(4)
    expect(context.createMediaElementSource).toHaveBeenCalledTimes(4)
    expect(audio.slice(0, 3).map(media => media.src)).toEqual(oldUrls.slice(0, 3))
    expect(audio[3].src).toBe('/immutable/melody.wav?cache=C')
    expect(audio.map(media => media.load.mock.calls.length)).toEqual([1, 1, 1, 2])
    expect(audio.every(media => media.paused === paused && media.playbackRate === 0.5)).toBe(true)
    expect(gains.slice(1).map(gain => gain.gain.value)).toEqual([0, 0.3, 0, 1])
    expect(gains[0].gain.value).toBeCloseTo(paused ? 0 : 0.42)
    expect(video.muted).toBe(true)
    expect(video.paused).toBe(paused)
    expect(video.seekWrites).toEqual([])
    expect(video.play).not.toHaveBeenCalled()
    expect(video.pause).not.toHaveBeenCalled()
    await layer.replaceOtherSource(oldUrls[3], 0.8)
    expect(audio[3].src).toBe(oldUrls[3])
    expect(gains[0].gain.value).toBeCloseTo(paused ? 0 : 0.56)
  })

  it('keeps Original muted during C loading and aligns to the latest teacher event', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    audio[3].readyState = 0
    audio[3].canLoad = false
    const replacement = layer.replaceOtherSource('/c.wav', 0.7)
    await settle()
    expect(video.muted).toBe(true)
    expect(gains[0].gain.value).toBe(0)
    video.position = 24
    video.seeking = true
    video.emit('seeking')
    video.seeking = false
    video.emit('seeked')
    video.playbackRate = 1.5
    video.emit('ratechange')
    await settle()
    expect(audio.every(media => media.paused)).toBe(true)
    audio[3].readyState = 3
    audio[3].emit('canplay')
    await replacement
    expect(audio.map(media => media.currentTime)).toEqual([24, 24, 24, 24])
    expect(audio.every(media => media.playbackRate === 1.5 && !media.paused)).toBe(true)
    expect(video.seekWrites).toEqual([])
  })

  it('deactivation cancels an Other load and rejects reusing its unsettled source', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    audio[3].readyState = 0
    audio[3].canLoad = false
    const replacement = layer.replaceOtherSource('/c.wav', 0.7).catch(error => error)
    await settle()
    layer.deactivate()
    expect(await replacement).toMatchObject({ name: 'AbortError' })
    audio[3].readyState = 3
    audio[3].emit('canplay')
    await settle()
    expect(video.muted).toBe(false)
    expect(layer.active).toBe(false)
    expect(audio.every(media => media.paused)).toBe(true)
    await expect(layer.activate()).rejects.toThrow(/must be rebuilt/)
  })

  it('late pre-C follower play promises cannot become audible during a pending C load', async () => {
    video.paused = false
    const layer = makeLayer()
    await layer.activate()
    const late = audio.map(() => deferred())
    audio.forEach((media, i) => media.play.mockImplementationOnce(async () => {
      await late[i].promise
      media.paused = false
    }))
    video.position = 18
    video.emit('seeked')
    await settle()
    audio[3].readyState = 0
    audio[3].canLoad = false
    const replacement = layer.replaceOtherSource('/c.wav', 0.6)
    await settle()
    late.forEach(play => play.resolve())
    await settle()
    expect(audio.every(media => media.paused)).toBe(true)
    expect(gains[0].gain.value).toBe(0)
    expect(video.muted).toBe(true)
    video.position = 21
    audio[3].readyState = 3
    audio[3].emit('canplay')
    await replacement
    expect(audio.every(media => media.currentTime === 21 && !media.paused)).toBe(true)
    expect(gains[0].gain.value).toBeCloseTo(0.42)
    expect(audio).toHaveLength(4)
  })

  it('a failed Other replacement retains Original and disposal clears the new asset', async () => {
    const layer = makeLayer()
    await layer.activate()
    audio[3].readyState = 0
    audio[3].canLoad = false
    const replacement = layer.replaceOtherSource('/c.wav', 0.7).catch(error => error)
    await settle()
    audio[3].emit('error')
    expect(await replacement).toBeInstanceOf(Error)
    expect(video.muted).toBe(false)
    expect(layer.active).toBe(false)
    layer.dispose()
    expect(audio.every(media => media.src === '' && media.paused)).toBe(true)
    expect(sources.every(source => source.disconnect.mock.calls.length === 1)).toBe(true)
  })
})
