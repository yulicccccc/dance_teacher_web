import {
  DEFAULT_STEM_ENABLED,
  getStemGains,
  STEM_NAMES,
  type StemEnabledMap,
  type StemName,
} from './stemMix'

export interface StemAudioLayer {
  readonly node: GainNode
  readonly active: boolean
  prepare: () => Promise<void>
  activate: () => Promise<void>
  deactivate: () => void
  setMix: (enabled: StemEnabledMap, focused: StemName | null) => void
  replaceOtherSource: (url: string, musicGain: number) => Promise<void>
  dispose: () => void
}

interface Options {
  video: HTMLVideoElement
  urls: Record<StemName, string>
  audioContext: AudioContext
  musicGain?: number
  onError?: (error: Error) => void
}

const LOAD_TIMEOUT_MS = 20_000
const SEEK_TIMEOUT_MS = 5_000
const GAIN_RAMP_SECONDS = 0.008

function cancelled(): Error {
  const error = new Error('Stem audio operation was cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * Candidate B: four passive media followers feeding a shared Web Audio bus.
 * Only the teacher owns transport. No timeupdate listener, polling clock,
 * drift-correction timer, full-song decode, or follower-to-teacher writes.
 * Callers register `node` with the practice/recording bus, not a new clock.
 */
export function createStemAudioLayer({
  video,
  urls,
  audioContext,
  musicGain = 1,
  onError,
}: Options): StemAudioLayer {
  if (!Number.isFinite(musicGain) || musicGain <= 0 || musicGain > 1) {
    throw new RangeError('Stem music gain must be greater than 0 and at most 1')
  }
  const bus = audioContext.createGain()
  const trackUrls = { ...urls }
  bus.gain.value = 0
  const stems: Array<{
    name: StemName
    audio: HTMLAudioElement
    source: MediaElementAudioSourceNode
    gain: GainNode
  }> = []
  try {
    for (const name of STEM_NAMES) {
      const audio = document.createElement('audio')
      audio.preload = 'auto'
      audio.crossOrigin = 'anonymous'
      const source = audioContext.createMediaElementSource(audio)
      let gain: GainNode | undefined
      try {
        gain = audioContext.createGain()
        source.connect(gain)
        gain.connect(bus)
      } catch (error) {
        source.disconnect()
        gain?.disconnect()
        throw error
      }
      gain.gain.value = 1
      stems.push({ name, audio, source, gain })
    }
  } catch (error) {
    for (const { audio, source, gain } of stems) {
      audio.pause()
      source.disconnect()
      gain.disconnect()
    }
    bus.disconnect()
    throw error
  }

  let disposed = false
  let active = false
  let activating = false
  let generation = 0
  let originalMuted = false
  let buffered = false
  let running = false
  let preparePromise: Promise<void> | undefined
  let activationPromise: Promise<void> | undefined
  let enabled = { ...DEFAULT_STEM_ENABLED }
  let focused: StemName | null = null
  let anchorController: AbortController | undefined
  let anchoring = false
  let changingSource = false
  let unsettledSource = false
  let sourceController: AbortController | undefined
  const lifetime = new AbortController()
  const listeners: Array<() => void> = []

  function listen(
    target: EventTarget,
    name: string,
    handler: EventListener,
  ): void {
    target.addEventListener(name, handler)
    listeners.push(() => target.removeEventListener(name, handler))
  }

  function waitFor(
    media: HTMLMediaElement,
    event: string,
    ready: () => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || disposed) return Promise.reject(cancelled())
    if (ready()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout)
        media.removeEventListener(event, done)
        media.removeEventListener('error', failed)
        signal.removeEventListener('abort', aborted)
        if (error) reject(error)
        else resolve()
      }
      const done = () => { if (ready()) finish() }
      const failed = () => finish(new Error('A separated music track could not be loaded'))
      const aborted = () => finish(cancelled())
      const timeout = setTimeout(
        () => finish(new Error(`Separated music ${event} timed out`)),
        timeoutMs,
      )
      media.addEventListener(event, done)
      media.addEventListener('error', failed)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }

  function silence(): void {
    bus.gain.cancelScheduledValues(audioContext.currentTime)
    bus.gain.setValueAtTime(0, audioContext.currentTime)
    running = false
    for (const { audio } of stems) audio.pause()
  }

  function updateGains(): void {
    const gains = getStemGains(enabled, focused)
    const now = audioContext.currentTime
    for (const { name, gain } of stems) {
      gain.gain.cancelScheduledValues(now)
      gain.gain.setValueAtTime(gain.gain.value, now)
      gain.gain.linearRampToValueAtTime(gains[name], now + GAIN_RAMP_SECONDS)
    }
  }

  function audible(): void {
    const now = audioContext.currentTime
    bus.gain.cancelScheduledValues(now)
    bus.gain.setValueAtTime(bus.gain.value, now)
    // Apply manifest headroom to the common sum, never normalize each stem
    // independently (which would change the balance/reconstruction).
    bus.gain.linearRampToValueAtTime(video.volume * musicGain, now + GAIN_RAMP_SECONDS)
  }

  function copyRate(): void {
    for (const { audio } of stems) {
      audio.playbackRate = video.playbackRate
      audio.preservesPitch = video.preservesPitch ?? true
    }
  }

  function cancelAnchor(): void {
    generation += 1
    anchorController?.abort()
    anchorController = undefined
    anchoring = false
  }

  function deactivate(): void {
    const restoreOriginal = active || activating
    active = false
    activating = false
    activationPromise = undefined
    sourceController?.abort()
    sourceController = undefined
    changingSource = false
    cancelAnchor()
    silence()
    if (restoreOriginal) video.muted = originalMuted
  }

  function fail(error: unknown, token: number): void {
    if (disposed || token !== generation || (!active && !activating)) return
    deactivate()
    onError?.(error instanceof Error ? error : new Error(String(error)))
  }

  function prepare(): Promise<void> {
    if (disposed) return Promise.reject(cancelled())
    if (!preparePromise) {
      preparePromise = Promise.all(stems.map(({ name, audio }) => {
        const ready = waitFor(
          audio, 'canplay', () => audio.readyState >= 3,
          LOAD_TIMEOUT_MS, lifetime.signal,
        )
        audio.src = trackUrls[name]
        audio.load()
        return ready
      })).then(() => undefined)
    }
    return preparePromise
  }

  async function align(signal: AbortSignal): Promise<void> {
    if (video.seeking) {
      await waitFor(video, 'seeked', () => !video.seeking, SEEK_TIMEOUT_MS, signal)
    }
    if (signal.aborted || disposed) throw cancelled()
    copyRate()
    // Capture once so all four use precisely the same teacher media position.
    const target = video.currentTime
    await Promise.all(stems.map(async ({ audio }) => {
      if (Math.abs(audio.currentTime - target) <= 0.005 && !audio.seeking) return
      audio.currentTime = target
      await waitFor(audio, 'seeked', () => !audio.seeking, SEEK_TIMEOUT_MS, signal)
    }))
  }

  async function playFollowers(signal: AbortSignal): Promise<void> {
    if (audioContext.state === 'suspended') await audioContext.resume()
    if (signal.aborted || disposed) throw cancelled()
    // Paused followers remain positioned, but never start their own transport.
    if (video.paused || video.ended || video.seeking || buffered || changingSource) return
    // Watch each promise independently: one rejection must not let a different
    // late successful play() start a ghost source after Original was restored.
    await Promise.all(stems.map(async ({ audio }) => {
      await audio.play()
      if (disposed || !active || video.paused || video.seeking || buffered || changingSource) audio.pause()
    }))
    if (signal.aborted || disposed || video.paused || video.seeking || buffered || changingSource) {
      if (disposed || !active || video.paused || video.seeking || buffered || changingSource) {
        for (const { audio } of stems) audio.pause()
      }
      if (signal.aborted || disposed) throw cancelled()
      return
    }
    running = true
    audible()
  }

  function anchorFollowers(): Promise<void> {
    if (!active || disposed || changingSource || video.seeking || buffered) return Promise.resolve()
    cancelAnchor()
    silence()
    const token = generation
    const controller = new AbortController()
    anchorController = controller
    anchoring = true
    return align(controller.signal)
      .then(() => playFollowers(controller.signal))
      .catch((error) => { fail(error, token); throw error })
      .finally(() => { if (token === generation) anchoring = false })
  }

  function reanchor(): void {
    void anchorFollowers().catch(() => undefined)
  }

  async function replaceOtherSource(url: string, nextMusicGain: number): Promise<void> {
    if (disposed) throw cancelled()
    if (!url || !Number.isFinite(nextMusicGain) || nextMusicGain <= 0 || nextMusicGain > 1) {
      throw new RangeError('Other source and common music gain must be valid')
    }
    if (changingSource || activating) throw new Error('Another music handoff is already in progress')
    if (!unsettledSource && trackUrls.other === url && musicGain === nextMusicGain) return
    // Reuse the existing Other element. No fifth follower, DSP, or teacher seek.
    // Keep Original muted while an active Stem source prepares its replacement.
    changingSource = true
    cancelAnchor()
    silence()
    const controller = new AbortController()
    sourceController = controller
    try {
      await prepare()
      if (controller.signal.aborted || disposed) throw cancelled()
      const other = stems.find(stem => stem.name === 'other')!.audio
      unsettledSource = true
      other.src = url
      other.load()
      await waitFor(other, 'canplay', () => other.readyState >= 3, LOAD_TIMEOUT_MS, controller.signal)
      if (controller.signal.aborted || disposed) throw cancelled()
      trackUrls.other = url
      musicGain = nextMusicGain
      unsettledSource = false
      changingSource = false
      await anchorFollowers().catch(error => {
        // A new teacher pause/seek can supersede this alignment safely. Its
        // event-driven handoff uses the newly loaded source and common gain.
        if (!(error instanceof Error && error.name === 'AbortError' && active)) throw error
      })
      if (controller.signal.aborted || disposed) throw cancelled()
    } catch (error) {
      if (!controller.signal.aborted && !disposed) deactivate()
      throw error
    } finally {
      if (sourceController === controller) {
        sourceController = undefined
        changingSource = false
      }
    }
  }

  function activate(): Promise<void> {
    if (disposed) return Promise.reject(cancelled())
    if (unsettledSource) return Promise.reject(new Error('A cancelled source replacement must be rebuilt'))
    if (active) return Promise.resolve()
    if (activationPromise) return activationPromise
    originalMuted = video.muted
    buffered = video.readyState < 3 && !video.paused
    activating = true
    const token = ++generation
    const controller = new AbortController()
    anchorController?.abort()
    anchorController = controller
    const promise = (async () => {
      await Promise.race([
        prepare(),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })
        }),
      ])
      if (controller.signal.aborted || disposed) throw cancelled()
      if (audioContext.state === 'suspended') await audioContext.resume()
      await align(controller.signal)
      if (controller.signal.aborted || disposed || token !== generation) throw cancelled()
      updateGains()
      // No Original leak: followers are still silent until this handoff.
      video.muted = true
      active = true
      activating = false
      await playFollowers(controller.signal)
    })().catch((error) => {
      if (token === generation && !disposed) deactivate()
      throw error
    }).finally(() => {
      if (activationPromise === promise) activationPromise = undefined
    })
    activationPromise = promise
    return promise
  }

  listen(video, 'seeking', () => {
    if (!active) return
    cancelAnchor()
    silence()
  })
  listen(video, 'seeked', () => {
    buffered = false
    reanchor()
  })
  listen(video, 'play', () => {
    buffered = false
    if (!running && !anchoring) reanchor()
  })
  listen(video, 'playing', () => {
    buffered = false
    if (!running && !anchoring && !video.seeking) reanchor()
  })
  for (const name of ['pause', 'ended']) {
    listen(video, name, () => {
      if (!active) return
      cancelAnchor()
      silence()
    })
  }
  listen(video, 'waiting', () => {
    if (!active) return
    buffered = true
    cancelAnchor()
    silence()
  })
  listen(video, 'ratechange', () => {
    if (active) reanchor()
    else copyRate()
  })
  listen(video, 'volumechange', () => {
    if (!active) return
    if (!video.muted) video.muted = true
    if (running) audible()
  })
  listen(document, 'visibilitychange', () => {
    if (document.visibilityState === 'visible') reanchor()
  })
  listen(window, 'pageshow', () => reanchor())
  listen(audioContext, 'statechange', () => {
    if (audioContext.state === 'running') {
      if (!anchoring) reanchor()
    }
    else if (active) {
      cancelAnchor()
      silence()
    }
  })
  for (const { audio } of stems) {
    listen(audio, 'error', () => {
      if (active) fail(new Error('A separated music track stopped unexpectedly'), generation)
    })
    // A follower running out of decoded data must not drift silently. Treat it
    // as a failed Stem handoff; Original is retained as the reliable fallback.
    listen(audio, 'waiting', () => {
      if (active && running) fail(new Error('Separated music buffered during playback; returned to Original'), generation)
    })
  }

  return {
    node: bus,
    get active() { return active },
    prepare,
    activate,
    deactivate,
    setMix(nextEnabled, nextFocused) {
      if (disposed) return
      enabled = { ...nextEnabled }
      focused = nextFocused
      updateGains()
    },
    replaceOtherSource,
    dispose() {
      if (disposed) return
      deactivate()
      disposed = true
      lifetime.abort()
      for (const remove of listeners) remove()
      for (const { audio, source, gain } of stems) {
        source.disconnect()
        gain.disconnect()
        audio.removeAttribute('src')
        audio.load()
      }
      bus.disconnect()
    },
  }
}
