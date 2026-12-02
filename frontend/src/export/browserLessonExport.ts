import type { LessonExportBeat, LessonExportRequest } from '../api/lessonExport'
import { shouldPlayMetronomeBoundary } from '../audio/metronomeTiming'

const MP4_CODECS = ['avc1.42E01F', 'avc1.42001F', 'avc1.42E01E', 'avc1']
const MAX_EXPORT_SECONDS = 600
const MAX_EXPORT_BYTES = 220 * 1024 * 1024
const CUE_LOOKAHEAD = 0.045
const LOAD_TIMEOUT_MS = 20_000
const PLAY_START_TIMEOUT_MS = 700
const NO_PROGRESS_TIMEOUT_MS = 1000
const METRONOME = {
  click: { wave: 'square', normal: 1200, accent: 1800, length: 0.035 },
  wood: { wave: 'triangle', normal: 650, accent: 900, length: 0.08 },
  beep: { wave: 'sine', normal: 700, accent: 1050, length: 0.12 },
} as const

type ExportOptions = { signal: AbortSignal; onProgress?: (fraction: number) => void }
type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext }

function audioConstructor() {
  return window.AudioContext ?? (window as AudioWindow).webkitAudioContext
}

function mp4Types(withAudio: boolean): string[] {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return []
  return MP4_CODECS
    .map(codec => `video/mp4;codecs=${codec}${withAudio ? ',mp4a.40.2' : ''}`)
    .filter(type => MediaRecorder.isTypeSupported(type))
}

export function canExportLessonInBrowser(): boolean {
  return typeof window !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.captureStream === 'function' &&
    Boolean(audioConstructor()) && mp4Types(true).length > 0
}

export function lessonExportBeats(beats: readonly LessonExportBeat[], end: number): LessonExportBeat[] {
  return beats
    .filter(({ time, count }) => Number.isFinite(time) && time >= 0 && time < end &&
      Number.isInteger(count) && count >= 1 && count <= 8)
    .sort((a, b) => a.time - b.time)
    .filter((beat, i, sorted) => i === sorted.length - 1 || sorted[i + 1].time !== beat.time)
}

export function lessonExportClicks(
  beats: readonly LessonExportBeat[], metronome: LessonExportRequest['metronome'], end: number,
): LessonExportBeat[] {
  if (!metronome?.volume) return []
  const clicks = beats.map(({ time, count }) => ({
    time,
    // Even beats at half rate are silent cutoff markers for the preceding cue.
    count: shouldPlayMetronomeBoundary(count, metronome.rate) ? count : 0,
  }))
  if (metronome.rate !== 'double') return clicks
  const midpoints = metronome.midpoints ??
    beats.slice(1).map((beat, i) => (beat.time + beats[i].time) / 2)
  return clicks.concat(midpoints
    .filter(time => Number.isFinite(time) && time >= 0 && time < end)
    .map(time => ({ time, count: 2 }))).sort((a, b) => a.time - b.time)
}

function drawFrame(
  ctx: CanvasRenderingContext2D, video: HTMLVideoElement,
  request: LessonExportRequest, count: number,
) {
  const { width, height } = ctx.canvas
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight)
  const w = video.videoWidth * scale
  const h = video.videoHeight * scale
  ctx.fillStyle = 'black'
  ctx.fillRect(0, 0, width, height)
  ctx.save()
  ctx.translate(width / 2, 0)
  if (request.mirror) ctx.scale(-1, 1)
  ctx.drawImage(video, -w / 2, (height - h) / 2, w, h)
  ctx.restore()
  if (!request.showCounts) return

  const unit = width / 1280
  const right = width - 56 * unit
  const dotRow = 8 * 14 + 7 * 8
  const top = 16 * unit
  if (count) {
    ctx.save()
    ctx.font = `bold ${96 * unit}px sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.shadowColor = 'rgba(0,0,0,0.6)'
    ctx.shadowBlur = 12 * unit
    ctx.shadowOffsetY = 2 * unit
    ctx.fillStyle = '#fff'
    ctx.translate(right - ctx.measureText(String(count)).width / 2, top)
    if (request.beatMirror) ctx.scale(-1, 1)
    ctx.fillText(String(count), 0, 0)
    ctx.restore()
  }
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = (request.beatMirror ? 8 - i : i + 1) === count ? '#22d3ee' : 'rgba(255,255,255,0.3)'
    ctx.beginPath()
    ctx.arc(right + (7 + i * 22 - dotRow) * unit, top + 111 * unit, 7 * unit, 0, Math.PI * 2)
    ctx.fill()
  }
}

function waitBounded<T>(
  job: Promise<T>, signal: AbortSignal, timeout: number, message: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => fail(signal.reason)
    const timer = window.setTimeout(() => fail(new Error(message)), timeout)
    function dispose() {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    function fail(error: unknown) {
      dispose()
      reject(error)
    }
    job.then(result => { dispose(); resolve(result) }, fail)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

function newRecorder(stream: MediaStream): MediaRecorder {
  const audio = stream.getAudioTracks().length > 0
  for (const mimeType of mp4Types(audio)) {
    try {
      return new MediaRecorder(stream, {
        mimeType, videoBitsPerSecond: 2_500_000, ...(audio ? { audioBitsPerSecond: 128_000 } : {}),
      })
    } catch {
      // The browser may declare codec support while rejecting specific canvas/audio tracks.
    }
  }
  throw new Error('浏览器无法启动 MP4 编码，请用本地 App 导出。')
}

function scheduleFromVideo(
  cues: readonly LessonExportBeat[], ctx: AudioContext, rate: number,
  play: (count: number, when: number, length: number) => void,
) {
  let next = 0
  return (time: number) => {
    const now = ctx.currentTime
    while (next < cues.length && cues[next].time <= time + CUE_LOOKAHEAD * rate) {
      const cue = cues[next++]
      if (cue.count) play(cue.count, now + Math.max(0, (cue.time - time) / rate),
        next < cues.length ? (cues[next].time - cue.time) / rate : Infinity)
    }
  }
}

function releaseWhenEnded(source: AudioScheduledSourceNode, gain: GainNode) {
  source.onended = () => {
    source.disconnect()
    gain.disconnect()
  }
}

function voiceScheduler(
  ctx: AudioContext, bus: AudioNode, beats: readonly LessonExportBeat[],
  samples: Map<number, AudioBuffer>, rate: number, volume: number,
) {
  return scheduleFromVideo(beats, ctx, rate, (count, when, length) => {
    const buffer = samples.get(count)
    if (!buffer || length <= 0) return
    const source = ctx.createBufferSource()
    const gain = ctx.createGain()
    source.buffer = buffer
    gain.gain.value = volume
    source.connect(gain).connect(bus)
    releaseWhenEnded(source, gain)
    source.start(when, 0, Math.min(buffer.duration, length))
  })
}

function clickScheduler(
  ctx: AudioContext, bus: AudioNode, clicks: readonly LessonExportBeat[],
  rate: number, metronome: NonNullable<LessonExportRequest['metronome']>,
) {
  const spec = METRONOME[metronome.sound]
  return scheduleFromVideo(clicks, ctx, rate, (count, when, length) => {
    if (length <= 0) return
    const accented = count === 1
    const tone = ctx.createOscillator()
    const gain = ctx.createGain()
    const frequency = accented ? spec.accent : spec.normal
    tone.type = spec.wave
    tone.frequency.setValueAtTime(frequency, when)
    if (metronome.sound === 'wood') tone.frequency.exponentialRampToValueAtTime(frequency * 0.65, when + spec.length)
    gain.gain.setValueAtTime(Math.max(0.0001, metronome.volume * (accented ? 0.9 : 0.55)), when)
    gain.gain.exponentialRampToValueAtTime(0.0001, when + spec.length)
    tone.connect(gain).connect(bus)
    releaseWhenEnded(tone, gain)
    tone.start(when)
    tone.stop(when + Math.min(length, spec.length))
  })
}

function record(
  recorder: MediaRecorder, video: HTMLVideoElement, signal: AbortSignal,
  draw: (mediaTime: number) => void, cue: (mediaTime: number) => void,
  onProgress?: ExportOptions['onProgress'],
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const chunks: Blob[] = []
    let bytes = 0
    let frame = 0
    let finishTimer = 0
    let cancelled = false
    let finishing = false
    let running = false
    let lastProgress = performance.now()
    const startTime = lastProgress
    let previousTime = 0
    let lastPaint = -Infinity
    let lastProgressReport = -Infinity
    const abort = () => fail(signal.reason)
    const mediaError = () => fail(new Error('课程视频加载中断，请刷新重试或用本地 App 导出。'))
    const ended = () => complete()

    function dispose() {
      cancelAnimationFrame(frame)
      window.clearTimeout(finishTimer)
      signal.removeEventListener('abort', abort)
      video.removeEventListener('error', mediaError)
      video.removeEventListener('ended', ended)
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null
    }

    function fail(error: unknown) {
      if (cancelled) return
      cancelled = true
      dispose()
      if (recorder.state !== 'inactive') {
        try { recorder.stop() } catch { /* already closing */ }
      }
      reject(error)
    }

    function complete() {
      if (cancelled || finishing) return
      if (video.currentTime + 0.15 < video.duration) {
        fail(new Error('课程视频提前结束，没有导出未完成的片段。'))
        return
      }
      finishing = true
      cancelAnimationFrame(frame)
      finishTimer = window.setTimeout(() => fail(new Error('MP4 封装超时，请重试。')), 5000)
      try { recorder.stop() } catch (e) { fail(e) }
    }

    function tick(now: number) {
      if (cancelled || finishing) return
      try {
        const time = video.currentTime
        if (time > previousTime) { previousTime = time; lastProgress = now }
        if (video.ended) { complete(); return }
        if ((!running && now - startTime > PLAY_START_TIMEOUT_MS) ||
          now - lastProgress > NO_PROGRESS_TIMEOUT_MS ||
          (running && now - startTime - time / video.playbackRate * 1000 > 1400)) {
          fail(new Error('网页导出时视频缓冲超时，请重试或用本地 App 导出。'))
          return
        }
        if (running) {
          cue(time)
          if (now - lastPaint >= 1000 / 30 - 0.5) {
            draw(time)
            lastPaint = now
          }
          if (now - lastProgressReport >= 250) {
            onProgress?.(Math.min(0.999, time / video.duration))
            lastProgressReport = now
          }
        }
        frame = requestAnimationFrame(tick)
      } catch (error) { fail(error) }
    }

    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return
      bytes += data.size
      if (bytes > MAX_EXPORT_BYTES) {
        fail(new Error('视频超过网页导出的内存限制，请用本地 App 导出。'))
        return
      }
      chunks.push(data)
    }
    recorder.onstop = () => {
      const type = recorder.mimeType || chunks[0]?.type || ''
      if (!finishing || bytes === 0 || !/^video\/mp4(?:;|$)/i.test(type)) {
        fail(new Error('没有生成完整的 MP4，请重试或用本地 App 导出。'))
        return
      }
      const file = new Blob(chunks, { type: 'video/mp4' })
      // Avoid silently putting a .mp4 name on an encoder's other container.
      void file.slice(4, 8).text().then(signature => {
        if (cancelled) return
        if (signature !== 'ftyp') { fail(new Error('浏览器没有生成有效的 MP4。')); return }
        dispose()
        onProgress?.(1)
        resolve(file)
      }, fail)
    }
    recorder.onerror = () => fail(new Error('浏览器 MP4 编码失败，请重试或用本地 App 导出。'))
    video.addEventListener('error', mediaError)
    video.addEventListener('ended', ended)
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    try {
      recorder.start(1000)
      draw(0)
      frame = requestAnimationFrame(tick)
      void video.play().then(() => {
        if (cancelled) return
        running = true
        cue(video.currentTime)
      }, () => fail(new Error('浏览器没能启动导出用视频，请重试或用本地 App 导出。'))).catch(fail)
    } catch (error) { fail(error) }
  })
}

/** Capture a separate same-origin teacher copy; never connect to practice speakers or camera. */
export async function exportLessonInBrowser(
  videoSrc: string, request: LessonExportRequest, { signal: externalSignal, onProgress }: ExportOptions,
): Promise<Blob> {
  if (externalSignal.aborted) throw externalSignal.reason
  if (!canExportLessonInBrowser()) throw new Error('当前浏览器不支持 MP4 导出，请用本地 App。')
  if (document.hidden) throw new Error('请将课程页面切回前台再导出。')
  if (request.music.source === 'separated') throw new Error('分离音轨需要用本地 App 导出。')
  const media = new URL(videoSrc, window.location.href)
  if (media.origin !== window.location.origin || !/^https?:$/.test(media.protocol)) {
    throw new Error('网页只支持导出本站课程视频。')
  }
  const rate = request.playbackRate
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 1.5) throw new Error('无效的导出倍速。')

  const controller = new AbortController()
  const { signal } = controller
  const externalAbort = () => controller.abort(externalSignal.reason)
  const hide = () => {
    if (document.hidden) controller.abort(new Error('网页切到后台，已停止导出。请保持页面在前台重试。'))
  }
  const pageHide = () => controller.abort(new DOMException('页面已关闭。', 'AbortError'))
  externalSignal.addEventListener('abort', externalAbort, { once: true })
  document.addEventListener('visibilitychange', hide)
  window.addEventListener('pagehide', pageHide)
  const video = document.createElement('video')
  video.preload = 'auto'
  video.playsInline = true
  video.tabIndex = -1
  video.setAttribute('aria-hidden', 'true')
  video.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  const original = request.music.source === 'original'
  video.muted = !original
  video.defaultPlaybackRate = rate
  video.preservesPitch = true
  let ctx: AudioContext | null = null
  let stream: MediaStream | null = null
  let destination: MediaStreamAudioDestinationNode | null = null
  try {
    // Resume inside the user's click, before waiting for video and voice downloads.
    const Audio = audioConstructor()
    const needsAudio = original || Boolean(request.voice?.volume || request.metronome?.volume)
    if (needsAudio) ctx = new Audio()
    const audioReady = ctx?.resume() ?? Promise.resolve()
    const loaded = new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true, signal })
      video.addEventListener('error', () => reject(new Error('无法读取课程视频。')), { once: true, signal })
    })
    document.body.append(video)
    video.src = media.href
    await waitBounded(Promise.all([loaded, audioReady]), signal, LOAD_TIMEOUT_MS, '准备导出视频超时，请重试。')
    video.playbackRate = rate
    if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) {
      throw new Error('课程视频时长或画面不可用。')
    }
    if (video.duration / rate > MAX_EXPORT_SECONDS + 0.05) {
      throw new Error('网页导出成片最长 10 分钟，请调整倍速或用本地 App 导出。')
    }
    const beats = lessonExportBeats(request.beats, video.duration)
    const clicks = lessonExportClicks(beats, request.metronome, video.duration)
    const cueActions: Array<(time: number) => void> = []
    if (ctx) {
      destination = ctx.createMediaStreamDestination()
      const mix = ctx.createDynamicsCompressor()
      mix.threshold.value = -3
      mix.knee.value = 0
      mix.ratio.value = 20
      mix.attack.value = 0.003
      mix.release.value = 0.05
      mix.connect(destination)
      if (original) ctx.createMediaElementSource(video).connect(mix)
      if (request.metronome?.volume) cueActions.push(clickScheduler(ctx, mix, clicks, rate, request.metronome))
      if (request.voice?.volume) {
        const voiceContext = ctx
        const samples = await waitBounded(Promise.all(Array.from(new Set(beats.map(beat => beat.count)), async count => {
          const res = await fetch(`/voice-counts/${count}.wav`, { signal })
          if (!res.ok) throw new Error('口令音频未加载，请重试。')
          const clip = await voiceContext.decodeAudioData(await res.arrayBuffer())
          return [count, clip] as const
        })), signal, LOAD_TIMEOUT_MS, '口令音频加载超时。')
        cueActions.push(voiceScheduler(ctx, mix, beats, new Map(samples), rate, request.voice.volume))
      }
    }
    const canvas = document.createElement('canvas')
    const neededWidth = Math.max(video.videoWidth, video.videoHeight * 16 / 9)
    canvas.width = Math.max(320, Math.min(1280, Math.ceil(neededWidth / 32) * 32))
    canvas.height = canvas.width * 9 / 16
    const painter = canvas.getContext('2d', { alpha: false })
    if (!painter) throw new Error('无法创建导出画面，请用本地 App。')
    let beat = -1
    const draw = (time: number) => {
      while (beat + 1 < beats.length && beats[beat + 1].time <= time) beat++
      drawFrame(painter, video, request, beats[beat]?.count ?? 0)
    }
    draw(0)
    stream = canvas.captureStream(30)
    for (const track of destination?.stream.getAudioTracks() ?? []) stream.addTrack(track)
    const recorder = newRecorder(stream)
    const watchdog = window.setTimeout(() => controller.abort(new Error('网页导出超时，请重试。')),
      video.duration / rate * 1000 + 15_000)
    try {
      return await record(recorder, video, signal, draw, time => cueActions.forEach(action => action(time)), onProgress)
    } finally { window.clearTimeout(watchdog) }
  } finally {
    controller.abort()
    document.removeEventListener('visibilitychange', hide)
    window.removeEventListener('pagehide', pageHide)
    externalSignal.removeEventListener('abort', externalAbort)
    const tracks = new Set([...(stream?.getTracks() ?? []), ...(destination?.stream.getTracks() ?? [])])
    tracks.forEach(track => track.stop())
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    if (ctx) void ctx.close().catch(() => {})
  }
}
