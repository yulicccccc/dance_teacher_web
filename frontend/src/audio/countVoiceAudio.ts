import { stage0aDiagnostics } from '../perf/performanceDiagnostics'

const COUNT_CLIP_ROOT = '/voice-counts'
export const MAX_COMPARISON_AUDIO_DELAY_MS = 500

type AudioContextConstructor = new () => AudioContext
type CapturableVideo = HTMLVideoElement & {
  captureStream?: () => MediaStream
  mozCaptureStream?: () => MediaStream
}

export interface ComparisonAudioMix {
  track: MediaStreamTrack
  cleanup: () => void
  /** Call after teacher playback starts: capture tracks can arrive on play. */
  waitForAudio?: () => Promise<void>
}

export type MetronomeSound = 'click' | 'wood' | 'beep'

let context: AudioContext | null = null
let mixDestination: MediaStreamAudioDestinationNode | null = null
let activeSource: AudioBufferSourceNode | null = null
let activeMetronome: OscillatorNode | null = null
let playGeneration = 0
const buffers = new Map<number, Promise<AudioBuffer>>()
const practiceMusic = new WeakMap<HTMLVideoElement, {
  node: AudioNode
  isActive: () => boolean
}>()

function getAudioContext(): AudioContext | null {
  if (context) return context
  const webkit = window as unknown as { webkitAudioContext?: AudioContextConstructor }
  const Constructor = window.AudioContext ?? webkit.webkitAudioContext
  if (!Constructor) return null
  context = new Constructor()
  stage0aDiagnostics.attachAudioContext(context)
  return context
}

async function resume(contextToResume: AudioContext): Promise<void> {
  if (contextToResume.state === 'suspended') {
    await contextToResume.resume()
  }
}

function getMixDestination(
  contextForDestination: AudioContext,
): MediaStreamAudioDestinationNode {
  if (!mixDestination) {
    mixDestination = contextForDestination.createMediaStreamDestination()
  }
  return mixDestination
}

/** Reuse the same context as voice/metronome; never create a second audio clock. */
export function getPracticeAudioContext(): AudioContext | null {
  return getAudioContext()
}

/** The active music layer feeds both speakers and the existing record-only bus. */
export function registerPracticeMusic(
  video: HTMLVideoElement,
  node: AudioNode,
  isActive: () => boolean,
): () => void {
  const audioContext = getAudioContext()
  if (!audioContext || node.context !== audioContext) {
    throw new Error('Practice music must use the shared audio context')
  }
  if (practiceMusic.has(video)) throw new Error('Practice music is already registered')
  const destination = getMixDestination(audioContext)
  node.connect(audioContext.destination)
  try {
    node.connect(destination)
  } catch (error) {
    node.disconnect(audioContext.destination)
    throw error
  }
  const entry = { node, isActive }
  practiceMusic.set(video, entry)
  let released = false
  return () => {
    if (released) return
    released = true
    if (practiceMusic.get(video) === entry) practiceMusic.delete(video)
    for (const target of [audioContext.destination, destination]) {
      try { node.disconnect(target) } catch { /* already disconnected by disposal */ }
    }
  }
}

function loadCountBuffer(beat: number): Promise<AudioBuffer> {
  const cached = buffers.get(beat)
  if (cached) return cached
  const audioContext = getAudioContext()
  if (!audioContext) return Promise.reject(new Error('Web Audio unavailable'))
  const loading = fetch(`${COUNT_CLIP_ROOT}/${beat}.wav`)
    .then((response) => {
      if (!response.ok) throw new Error(`Count voice ${beat} is unavailable`)
      return response.arrayBuffer()
    })
    .then((data) => audioContext.decodeAudioData(data))
  buffers.set(beat, loading)
  return loading
}

/** Call directly from the 口令 button click so browser autoplay is unlocked. */
export async function unlockCountVoiceAudio(): Promise<void> {
  const audioContext = getAudioContext()
  if (!audioContext) return
  await resume(audioContext)
  void Promise.allSettled(
    Array.from({ length: 8 }, (_, index) => loadCountBuffer(index + 1)),
  )
}

/** Play one short count at the same volume in speakers and the recording mix. */
export async function playCountVoice(beat: number, volume = 1): Promise<void> {
  if (beat < 1 || beat > 8) return
  const generation = ++playGeneration
  const audioContext = getAudioContext()
  if (!audioContext) return
  try {
    await resume(audioContext)
    const buffer = await loadCountBuffer(beat)
    if (generation !== playGeneration) return
    try {
      activeSource?.stop()
    } catch {
      /* the previous short clip already ended */
    }
    const source = audioContext.createBufferSource()
    const gain = audioContext.createGain()
    gain.gain.value = Math.max(0, Math.min(2, volume))
    source.buffer = buffer
    source.connect(gain)
    gain.connect(audioContext.destination)
    gain.connect(getMixDestination(audioContext))
    activeSource = source
    source.start()
    stage0aDiagnostics.markAudioCue('count-voice', beat, audioContext)
  } catch {
    // A missing optional sample must not interrupt playback or looping.
  }
}

export function stopCountVoice(): void {
  playGeneration += 1
  try {
    activeSource?.stop()
  } catch {
    /* already ended */
  }
  activeSource = null
}

const METRONOME_SOUNDS: Record<
  MetronomeSound,
  {
    type: OscillatorType
    regularFrequency: number
    accentFrequency: number
    duration: number
  }
> = {
  click: {
    type: 'square',
    regularFrequency: 1200,
    accentFrequency: 1800,
    duration: 0.035,
  },
  wood: {
    type: 'triangle',
    regularFrequency: 650,
    accentFrequency: 900,
    duration: 0.08,
  },
  beep: {
    type: 'sine',
    regularFrequency: 700,
    accentFrequency: 1050,
    duration: 0.12,
  },
}

/** Unlock Web Audio from a direct user gesture before the first metronome beat. */
export async function unlockMetronomeAudio(): Promise<void> {
  const audioContext = getAudioContext()
  if (!audioContext) return
  await resume(audioContext)
}

/**
 * Synthesize one short beat from the shared clock. Beat 1 is deliberately
 * higher and louder so phrase alignment is audible without looking at the UI.
 * The same gain feeds speakers and the comparison-recording mix.
 */
export async function playMetronomeBeat(
  beat: number,
  sound: MetronomeSound = 'click',
  volume = 0.8,
  accentOverride?: boolean,
  diagnosticTargetTeacherTimeSeconds?: number,
): Promise<void> {
  if (beat < 1 || beat > 8) return
  const audioContext = getAudioContext()
  if (!audioContext) return
  await resume(audioContext)
  try {
    activeMetronome?.stop()
  } catch {
    /* the previous click already ended */
  }

  const spec = METRONOME_SOUNDS[sound]
  const accented = accentOverride ?? (beat === 1)
  const now = audioContext.currentTime
  const oscillator = audioContext.createOscillator()
  const gain = audioContext.createGain()
  const safeVolume = Math.max(0, Math.min(2, volume))
  const peak = Math.max(0.0001, safeVolume * (accented ? 0.9 : 0.55))
  const frequency = accented ? spec.accentFrequency : spec.regularFrequency

  oscillator.type = spec.type
  oscillator.frequency.setValueAtTime(frequency, now)
  if (sound === 'wood') {
    oscillator.frequency.exponentialRampToValueAtTime(
      frequency * 0.65,
      now + spec.duration,
    )
  }
  gain.gain.setValueAtTime(peak, now)
  gain.gain.exponentialRampToValueAtTime(0.0001, now + spec.duration)
  oscillator.connect(gain)
  gain.connect(audioContext.destination)
  gain.connect(getMixDestination(audioContext))
  activeMetronome = oscillator
  oscillator.start(now)
  oscillator.stop(now + spec.duration)
  stage0aDiagnostics.markAudioCue(
    'metronome',
    beat,
    audioContext,
    diagnosticTargetTeacherTimeSeconds,
  )
}

export function stopMetronome(): void {
  try {
    activeMetronome?.stop()
  } catch {
    /* already ended */
  }
  activeMetronome = null
}

/**
 * Build one recording audio track. Teacher audio feeds the same destination as
 * count samples, avoiding multi-track WebM files that some browsers only play
 * partially. When Web Audio is unavailable, retain the former teacher-only
 * capture as a graceful fallback when no recording delay is requested.
 */
export async function prepareComparisonAudio(
  teacherVideo: HTMLVideoElement,
  recordingDelayMs = 0,
): Promise<ComparisonAudioMix | null> {
  if (
    !Number.isFinite(recordingDelayMs) ||
    recordingDelayMs < 0 ||
    recordingDelayMs > MAX_COMPARISON_AUDIO_DELAY_MS
  ) {
    throw new RangeError(
      `Recording audio delay must be between 0 and ${MAX_COMPARISON_AUDIO_DELAY_MS} ms`,
    )
  }

  const shouldDelayRecording = recordingDelayMs > 0
  // When separated music is active, its node already feeds the common bus.
  // Do not capture the muted teacher underneath it (or fall back to Original
  // when all four stems are disabled). Original keeps its former code path.
  const hasPracticeMusic = practiceMusic.get(teacherVideo)?.isActive() === true
  const capturable = teacherVideo as CapturableVideo
  let teacherStream: MediaStream | undefined
  if (!hasPracticeMusic) {
    teacherStream = capturable.captureStream?.() ?? capturable.mozCaptureStream?.()
  }
  if (!teacherStream && !hasPracticeMusic) {
    throw new Error('浏览器无法捕获原曲声音，请用 Chrome／Edge 重新打开课程后录制。')
  }

  const stoppedTeacherTracks = new Set<MediaStreamTrack>()
  const stopTeacherTracks = (tracks: MediaStreamTrack[]) => {
    for (const mediaTrack of tracks) {
      if (stoppedTeacherTracks.has(mediaTrack)) continue
      stoppedTeacherTracks.add(mediaTrack)
      try {
        mediaTrack.stop()
      } catch {
        /* already stopped */
      }
    }
  }
  const releaseTeacherStream = () => {
    const allTracks = teacherStream?.getTracks?.()
    stopTeacherTracks(allTracks ?? teacherStream?.getAudioTracks?.() ?? [])
  }
  // The Web Audio source only needs audio. Leaving captureStream's duplicate
  // video track alive adds a second teacher-video pipeline during recording.
  stopTeacherTracks(teacherStream?.getVideoTracks?.() ?? [])

  let teacherSource: MediaStreamAudioSourceNode | null = null
  let recordingSource: MediaStreamAudioSourceNode | null = null
  let recordingDelay: DelayNode | null = null
  let recordingTrack: MediaStreamTrack | null = null
  let recordingOutputTracks: MediaStreamTrack[] = []
  let cleaned = false
  let sourceError: unknown = null
  let detachCaptureListeners = () => {}
  const waiting = new Set<{ resolve: () => void; reject: (error: unknown) => void }>()
  const notifyReady = () => {
    for (const waiter of waiting) {
      if (sourceError) waiter.reject(sourceError)
      else if (hasPracticeMusic || teacherSource) waiter.resolve()
    }
  }
  const waitForAudio = () => {
    if (cleaned) return Promise.reject(new Error('Recording audio setup was cancelled'))
    if (sourceError) return Promise.reject(sourceError)
    if (hasPracticeMusic || teacherSource) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer)
        waiting.delete(waiter)
        if (error) reject(error)
        else resolve()
      }
      const waiter = { resolve: () => finish(), reject: (error: unknown) => finish(error) }
      const timer = window.setTimeout(() => finish(new Error('原曲录音音轨未就绪，请先播放老师视频再重试。')), 3000)
      waiting.add(waiter)
      notifyReady()
    })
  }
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    detachCaptureListeners()
    for (const waiter of waiting) waiter.reject(new Error('Recording audio setup was cancelled'))
    try {
      recordingSource?.disconnect()
    } catch {
      /* already disconnected */
    }
    try {
      recordingDelay?.disconnect()
    } catch {
      /* already disconnected */
    }
    try {
      teacherSource?.disconnect()
    } catch {
      /* already disconnected */
    }
    for (const outputTrack of recordingOutputTracks) {
      try {
        outputTrack.stop()
      } catch {
        /* already stopped */
      }
    }
    releaseTeacherStream()
  }

  let audioContext: AudioContext | null
  try {
    audioContext = getAudioContext()
  } catch (error) {
    cleanup()
    throw error
  }
  if (!audioContext) {
    if (shouldDelayRecording) {
      cleanup()
      throw new Error('Recording audio delay requires Web Audio')
    }
    const directTrack = teacherStream?.getAudioTracks?.()[0]
    if (!directTrack) {
      cleanup()
      return null
    }
    return { track: directTrack, cleanup }
  }

  try {
    let resumeTimeout: number | undefined
    try {
      await Promise.race([
        resume(audioContext),
        new Promise<never>((_, reject) => {
          resumeTimeout = window.setTimeout(() => reject(new Error('录音音频启动超时，请点击播放后重试。')), 3000)
        }),
      ])
    } finally {
      clearTimeout(resumeTimeout)
    }
    if (audioContext.state !== 'running') {
      throw new Error('录音音频未启动，请点击播放后重新录制。')
    }
    const destination = getMixDestination(audioContext)
    const connectTeacher = () => {
      if (cleaned || !teacherStream) return
      // captureStream can initially be empty, then add tracks after metadata or
      // play. Only the recording branch is attached; speakers stay untouched.
      stopTeacherTracks(teacherStream.getVideoTracks?.() ?? [])
      if (teacherSource || sourceError) return
      if (!teacherStream.getAudioTracks().some((track) => track.readyState !== 'ended')) return
      try {
        teacherSource = audioContext.createMediaStreamSource(teacherStream)
        teacherSource.connect(destination)
      } catch (error) {
        try {
          teacherSource?.disconnect()
        } catch {
          /* failed source was already disconnected */
        }
        teacherSource = null
        sourceError = error
      }
      notifyReady()
    }
    if (teacherStream) {
      teacherStream.addEventListener?.('addtrack', connectTeacher)
      detachCaptureListeners = () => teacherStream?.removeEventListener?.('addtrack', connectTeacher)
      connectTeacher()
      if (sourceError) throw sourceError
    }

    if (!shouldDelayRecording) {
      const track = destination.stream.getAudioTracks()[0]
      if (!track) {
        cleanup()
        return null
      }
      return { track, cleanup, waitForAudio }
    }

    recordingSource = audioContext.createMediaStreamSource(destination.stream)
    recordingDelay = audioContext.createDelay(
      MAX_COMPARISON_AUDIO_DELAY_MS / 1000,
    )
    recordingDelay.delayTime.value = recordingDelayMs / 1000
    const recordingDestination = audioContext.createMediaStreamDestination()
    recordingOutputTracks = recordingDestination.stream.getAudioTracks()
    recordingTrack = recordingOutputTracks[0] ?? null
    if (!recordingTrack) {
      throw new Error('Delayed recording audio track is unavailable')
    }
    recordingSource.connect(recordingDelay)
    recordingDelay.connect(recordingDestination)

    return { track: recordingTrack, cleanup, waitForAudio }
  } catch (error) {
    cleanup()
    throw error
  }
}
