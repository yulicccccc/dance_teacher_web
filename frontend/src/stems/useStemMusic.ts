import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { getPracticeAudioContext, registerPracticeMusic } from '../audio/countVoiceAudio'
import { createStemAudioLayer, type StemAudioLayer } from '../audio/stemAudioLayer'
import { type StemName, type StemEnabledMap } from '../audio/stemMix'
import { PracticeActivityLease } from './practiceActivity'
import { ensureStems, getStemManifest, getStemStatus, retryStems, stemUrls, type StemManifest, type StemStatus } from './stemApi'
import { allStemsEnabled, readStemPreference, saveStemPreference } from './stemPreferences'

export function useStemMusic(
  taskId: string | undefined,
  ready: boolean,
  videoRef: RefObject<HTMLVideoElement>,
  playing: boolean,
) {
  const [job, setJob] = useState<StemStatus>({ status: 'checking', enabled: false })
  const [manifest, setManifest] = useState<StemManifest | null>(null)
  const [source, setSource] = useState<'original' | 'separated'>('original')
  const [enabled, setEnabled] = useState<StemEnabledMap>(allStemsEnabled)
  const [focused, setFocused] = useState<StemName | null>(null)
  const [melody, setMelody] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [recordingBusy, setRecordingBusyState] = useState(false)
  const [audioError, setAudioError] = useState<string | null>(null)
  const layerRef = useRef<StemAudioLayer | null>(null)
  const layerMelodyRef = useRef<boolean | null>(false)
  const melodyRef = useRef(false)
  const releaseMusicRef = useRef<(() => void) | null>(null)
  const leaseRef = useRef<PracticeActivityLease | null>(null)
  const recordingRef = useRef(false)
  const switchingRef = useRef(false)
  const jobAbortRef = useRef<AbortController | null>(null)
  const switchGeneration = useRef(0)
  const mounted = useRef(true)
  const currentMix = useRef({ enabled, focused })
  const manifestOwner = useRef<string | undefined>()
  currentMix.current = { enabled, focused }

  const original = useCallback(() => {
    switchGeneration.current += 1
    switchingRef.current = false
    layerRef.current?.deactivate()
    releaseMusicRef.current?.()
    releaseMusicRef.current = null
    if (mounted.current) {
      setSource('original')
      setSwitching(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    setJob({ status: ready ? 'checking' : 'unavailable', enabled: false })
    setManifest(null)
    manifestOwner.current = undefined
    setEnabled(allStemsEnabled())
    setFocused(null)
    setMelody(false)
    melodyRef.current = false
    layerMelodyRef.current = false
    setAudioError(null)
    setSource('original')
    setSwitching(false)
    recordingRef.current = false
    setRecordingBusyState(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    let ensured = false
    let gotManifest = false
    let gotMelody = false
    const abort = new AbortController()
    jobAbortRef.current = abort
    const poll = async () => {
      try {
        let next = await getStemStatus(taskId!, abort.signal)
        if (abort.signal.aborted) return
        if (next.enabled && !leaseRef.current) {
          leaseRef.current = new PracticeActivityLease({
            enabled: true,
            storageKey: 'dance-teacher:stem-activity:lesson:v1',
            onRenewalError: () => { /* comparison has its own fail-closed recording protection */ },
          })
        }
        // Core preparation is already complete. This optional job never blocks
        // lesson entry or silently replaces its beat grid.
        if (next.enabled && !ensured && (
          ['not_started', 'unavailable', 'waiting_for_core'].includes(next.status) ||
          (next.status === 'ready' && next.melody?.status === 'not_started')
        )) {
          if (videoRef.current && !videoRef.current.paused) {
            await leaseRef.current?.acquireAndWait(abort.signal)
          }
          next = await ensureStems(taskId!, abort.signal)
          ensured = true
        }
        if (abort.signal.aborted) return
        setJob(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
        if (next.status === 'ready' && (!gotManifest || (next.melody?.status === 'ready' && !gotMelody))) {
          const data = await getStemManifest(taskId!, abort.signal)
          if (abort.signal.aborted) return
          const initialManifest = !gotManifest
          gotManifest = true
          gotMelody = Boolean(data.melody)
          manifestOwner.current = taskId
          setManifest(data)
          if (initialManifest) setEnabled(readStemPreference(`${taskId}:${data.cacheKey}`))
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          setJob(previous => ({ ...previous, status: 'failed', error: error instanceof Error ? error.message : '分轨状态读取失败' }))
        }
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void poll(), 3000)
      }
    }
    if (ready && taskId && taskId !== 'demo') void poll()
    return () => {
      mounted.current = false
      abort.abort()
      clearTimeout(timer)
      original()
      layerRef.current?.dispose()
      layerRef.current = null
      leaseRef.current?.dispose()
      leaseRef.current = null
    }
  }, [taskId, ready, videoRef, original])

  useEffect(() => {
    const lease = leaseRef.current
    if (!job.enabled || !lease) return
    const abort = new AbortController()
    if (playing) void lease.acquireAndWait(abort.signal).catch(() => undefined)
    else void lease.release()
    return () => abort.abort()
  }, [playing, job.enabled])

  const setRecordingBusy = useCallback((busy: boolean) => {
    recordingRef.current = busy
    setRecordingBusyState(busy)
    if (busy && switchingRef.current) original() // cancel any unsettled handoff synchronously
  }, [original])

  const selectSource = useCallback(async (next: 'original' | 'separated', nextMelody = melodyRef.current) => {
    if (recordingRef.current) return
    if (next === 'original') {
      original()
      setAudioError(null)
      return
    }
    if (!manifest || manifestOwner.current !== taskId || !videoRef.current || switchingRef.current ||
        (nextMelody && !manifest.melody)) return
    if (layerRef.current?.active && layerMelodyRef.current === nextMelody) return
    const generation = ++switchGeneration.current
    switchingRef.current = true
    setSwitching(true)
    setAudioError(null)
    try {
      const audioContext = getPracticeAudioContext()
      if (!audioContext || typeof audioContext.createMediaElementSource !== 'function') {
        throw new Error('当前浏览器不支持分轨播放，原曲仍可使用')
      }
      // Resume directly in the click handler, before waiting for media/network.
      const resuming = audioContext.state === 'suspended' ? audioContext.resume() : Promise.resolve()
      // A cancelled file replacement is disposable, not a reusable prepared
      // source whose element may now disagree with its last committed URL.
      if (layerRef.current && layerMelodyRef.current === null) {
        layerRef.current.dispose()
        releaseMusicRef.current?.()
        releaseMusicRef.current = null
        layerRef.current = null
      }
      const musicGain = nextMelody
        ? manifest.melody!.recommendedSharedMusicGain : manifest.recommendedSharedMusicGain
      if (!layerRef.current) {
        layerRef.current = createStemAudioLayer({
          video: videoRef.current,
          urls: stemUrls(manifest, nextMelody),
          audioContext,
          musicGain,
          onError: error => {
            if (!mounted.current) return
            original()
            setAudioError(error instanceof Error ? error.message : '分轨音频播放失败')
          },
        })
        layerMelodyRef.current = nextMelody
      }
      const layer = layerRef.current
      await resuming
      await layer.prepare()
      if (generation !== switchGeneration.current || recordingRef.current || !mounted.current) return
      if (layerMelodyRef.current !== nextMelody) {
        layerMelodyRef.current = null
        await layer.replaceOtherSource(stemUrls(manifest, nextMelody).other, musicGain)
        if (generation !== switchGeneration.current || recordingRef.current || !mounted.current) return
        layerMelodyRef.current = nextMelody
      }
      layer.setMix(currentMix.current.enabled, currentMix.current.focused)
      if (!layer.active) {
        releaseMusicRef.current = registerPracticeMusic(videoRef.current, layer.node, () => layer.active)
        await layer.activate()
      }
      // A cancelled/stale continuation must not undo a newer lesson or switch.
      if (generation !== switchGeneration.current || !mounted.current) return
      if (recordingRef.current) { original(); return }
      switchingRef.current = false
      melodyRef.current = nextMelody
      setMelody(nextMelody)
      setSource('separated')
    } catch (error) {
      if (generation === switchGeneration.current && mounted.current) {
        original()
        layerRef.current?.dispose()
        layerRef.current = null
        setAudioError(error instanceof Error ? error.message : '分轨播放失败，已保留原曲')
      }
    } finally {
      if (generation === switchGeneration.current && mounted.current) {
        switchingRef.current = false
        setSwitching(false)
      }
    }
  }, [manifest, taskId, original, videoRef])

  const selectMelody = useCallback(async (next: boolean) => {
    if (recordingRef.current || switchingRef.current || !manifest || (next && !manifest.melody)) return
    if (source === 'separated') await selectSource('separated', next)
    else {
      melodyRef.current = next
      setMelody(next)
    }
  }, [manifest, source, selectSource])

  const listenOnlyMelody = useCallback(async () => {
    if (recordingRef.current || switchingRef.current || !manifest?.melody) return
    const onlyOther = { vocals: false, drums: false, bass: false, other: true }
    currentMix.current = { enabled: onlyOther, focused: null }
    setEnabled(onlyOther)
    setFocused(null)
    await selectSource('separated', true)
  }, [manifest, selectSource])

  useEffect(() => {
    layerRef.current?.setMix(enabled, focused)
    if (manifest && taskId && manifestOwner.current === taskId) saveStemPreference(`${taskId}:${manifest.cacheKey}`, enabled)
  }, [enabled, focused, manifest, taskId])

  const toggleStem = useCallback((name: StemName) => {
    setFocused(null)
    setEnabled(previous => ({ ...previous, [name]: !previous[name] }))
  }, [])
  const focusStem = useCallback((name: StemName) => setFocused(previous => previous === name ? null : name), [])
  const retry = useCallback(async () => {
    if (!taskId || recordingRef.current) return
    const abort = jobAbortRef.current
    if (!abort || abort.signal.aborted) return
    try {
      const next = await retryStems(taskId, abort.signal)
      if (!abort.signal.aborted) setJob(next)
    } catch (error) {
      if (!abort.signal.aborted) setAudioError(error instanceof Error ? error.message : '分轨重试失败')
    }
  }, [taskId])

  return { job, manifest, source, enabled, focused, melody, switching, recordingBusy, audioError,
    selectSource, selectMelody, listenOnlyMelody, toggleStem, focusStem, retry, setRecordingBusy }
}
