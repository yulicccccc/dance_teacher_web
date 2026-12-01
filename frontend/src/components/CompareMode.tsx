import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  Box,
  Button,
  IconButton,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import VideocamIcon from '@mui/icons-material/Videocam'
import StopIcon from '@mui/icons-material/Stop'
import FiberManualRecordIcon from '@mui/icons-material/FiberManualRecord'
import DownloadIcon from '@mui/icons-material/Download'
import ReplayIcon from '@mui/icons-material/Replay'
import CloseIcon from '@mui/icons-material/Close'
import FlipIcon from '@mui/icons-material/Flip'
import type { Segment } from '../types/api'
import { useLessonStore } from '../store/lessonStore'
import { compareFileName, createComparisonRecorder } from '../utils/compare'
import { togglePlayerFullscreen } from '../utils/fullscreen'
import {
  playCountVoice,
  prepareComparisonAudio,
  type ComparisonAudioMix,
} from '../audio/countVoiceAudio'
import { stage0aDiagnostics } from '../perf/performanceDiagnostics'
import {
  BoundedTeacherFrameHistory,
  MAX_RECORDING_DELAY_MS,
  normalizeRecordingDelayMs,
  readRecordingDelay,
  writeRecordingDelay,
} from '../utils/recordingSync'
import { PracticeActivityLease } from '../stems/practiceActivity'

type Phase = 'loading' | 'denied' | 'ready' | 'recording' | 'review' | 'unsupported'
type RecordingStage = 'idle' | 'preparing' | 'active' | 'finishing'

interface RecordingSync {
  canvas: HTMLCanvasElement
  history: BoundedTeacherFrameHistory
  armed: boolean
  onReady: (() => void) | null
  cancelWait: (() => void) | null
}

const CANVAS_W = 1280
const CANVAS_H = 720
const HALF_W = CANVAS_W / 2
const COMPOSITE_FPS = 30
const COMPOSITE_FRAME_MS = 1000 / COMPOSITE_FPS
// rAF timestamps can land just before a 30 FPS deadline (including floating-
// point rounding). This is paint scheduling tolerance, not a media-time offset.
const COMPOSITE_DEADLINE_TOLERANCE_MS = 0.5
export const CAMERA_STORAGE_KEY = 'dance-teacher:camera-device:v1'
export const CAMERA_MIRROR_STORAGE_KEY = 'dance-teacher:camera-mirror:v1'
const requestedCameraFormats = new WeakMap<MediaStream, MediaTrackConstraints>()

interface CameraChoice {
  deviceId: string
  label: string
}

function readPreferredCamera(): string {
  try {
    return window.localStorage.getItem(CAMERA_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

function readCameraMirror(initialMirror: boolean): boolean {
  try {
    const stored = window.localStorage.getItem(CAMERA_MIRROR_STORAGE_KEY)
    return stored === null ? initialMirror : stored === 'true'
  } catch {
    return initialMirror
  }
}

function cameraConstraints(deviceId: string): MediaTrackConstraints {
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' }),
    // Each camera occupies only half of a 1280×720 canvas (normally 640×360
    // for a 16:9 source). Asking Continuity Camera for 1080p/60 wastes Wi-Fi,
    // decode and scaling work without adding visible detail to the result.
    width: { ideal: 960 },
    height: { ideal: 540 },
    frameRate: { ideal: COMPOSITE_FPS },
  }
}

function cameraError(err: unknown): { name?: string; message: string } {
  return {
    name: (err as { name?: string })?.name,
    message: (err as { message?: string })?.message ?? String(err),
  }
}

function mayFallBackToDefault(name?: string): boolean {
  return name === 'NotFoundError' || name === 'OverconstrainedError'
}

async function requestCameraStream(deviceId: string): Promise<MediaStream> {
  const requested = cameraConstraints(deviceId)
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: requested,
      audio: false,
    })
    requestedCameraFormats.set(stream, requested)
    return stream
  } catch (err) {
    const { name } = cameraError(err)
    if (name !== 'OverconstrainedError' && name !== 'NotReadableError') throw err
    // Some external cameras cannot satisfy the preferred capture format.
    // Retry that SAME camera with its native format, keeping exact deviceId.
    const nativeFormat = deviceId ? { deviceId: { exact: deviceId } } : true
    const stream = await navigator.mediaDevices.getUserMedia({
      video: nativeFormat,
      audio: false,
    })
    // `video: true` means no track constraints in the diagnostic schema.
    requestedCameraFormats.set(stream, nativeFormat === true ? {} : nativeFormat)
    return stream
  }
}

function activeCameraId(stream: MediaStream, requestedId: string): string {
  return stream.getVideoTracks?.()[0]?.getSettings?.().deviceId ?? requestedId
}

interface Props {
  /** Whether the split-screen comparison is active (drives the camera lifecycle). */
  open: boolean
  onClose: () => void
  /**
   * The PAGE-LEVEL teacher `<video>` ref — the very same element that
   * `VideoPlayer` renders and that the bottom `ControlBar` drives.
   *
   * Reusing it (instead of mounting a private teacher video, as the old modal
   * did) is what keeps play/pause, prev/next, speed, mirror, loop and A→B fully
   * live while the comparison is on: there is simply nothing to synchronise,
   * because both sides act on one element. The panel only *reads* it — it draws
   * it into the left half of the canvas and pauses/seeks it around a recording.
   */
  teacherVideoRef: RefObject<HTMLVideoElement>
  /** Visible comparison display shared with the page's fullscreen shortcut. */
  displayRef?: RefObject<HTMLDivElement>
  /** Teacher video source URL (same-origin preferred so the canvas isn't tainted). */
  src: string
  /** The segment to record (one 8-beat phrase). */
  segment: Segment | null
  segmentIndex: number
  /** Announce recording navigation before seeking so decoded-frame rounding cannot move the loop target. */
  onBeforeTeacherSeek?: (segment: Segment) => void
  /** Teacher mirror, shared with the normal video player. Camera mirror is independent. */
  mirror: boolean
  /** Live beat state from the shared teacher timeline. */
  beatIndex?: number
  pulse?: boolean
  /** Mirror the count overlay independently from the two video halves. */
  beatMirror?: boolean
  /** Whether the shared count-command audio is currently enabled. */
  voiceEnabled?: boolean
  /** Shared count-command volume (0–2) used by practice and recording. */
  voiceVolume?: number
  /** Gate backend work protection only when the Stem worker is enabled. */
  protectStemJobs?: boolean
  /** Includes preparation, so music-source switching cannot race recorder setup. */
  onRecordingStateChange?: (busy: boolean) => void
  /** A failed active practice mix must not silently record different music. */
  practiceAudioError?: string | null
  videoName: string
}

/** Draw one video source into the left or right half, object-fit contain, optional mirror. */
function drawHalf(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  mirror: boolean,
) {
  const vw = video.videoWidth
  const vh = video.videoHeight
  if (!vw || !vh) return
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, 0, HALF_W, CANVAS_H)
  ctx.clip()
  ctx.translate(x + HALF_W / 2, 0)
  if (mirror) ctx.scale(-1, 1)
  const scale = Math.min(HALF_W / vw, CANVAS_H / vh)
  const dw = vw * scale
  const dh = vh * scale
  ctx.drawImage(video, -dw / 2, (CANVAS_H - dh) / 2, dw, dh)
  ctx.restore()
}

/** Draw the same 1–8 count and dot row into the recorded canvas. */
function drawBeatOverlay(
  ctx: CanvasRenderingContext2D,
  beatIndex: number,
  pulse: boolean,
  mirror: boolean,
) {
  if (beatIndex < 1 || beatIndex > 8) return
  const overlayWidth = 230
  ctx.save()
  if (mirror) {
    ctx.translate(overlayWidth, 0)
    ctx.scale(-1, 1)
  }
  ctx.fillStyle = 'rgba(255,255,255,0.96)'
  ctx.font = `bold ${pulse ? 84 : 76}px sans-serif`
  ctx.fillText(String(beatIndex), 24, 120)
  for (let index = 0; index < 8; index += 1) {
    const active = index + 1 === beatIndex
    const size = active && pulse ? 15 : 11
    ctx.fillStyle = active ? '#22d3ee' : 'rgba(255,255,255,0.36)'
    ctx.fillRect(24 + index * 22, 142 - (size - 11) / 2, size, size)
  }
  ctx.restore()
}

/**
 * In-place side-by-side comparison panel (teacher left / learner right).
 *
 * Rendered INLINE in the lesson layout — it replaces the visible player area
 * only, so the segment list on the left and the control bar underneath stay
 * mounted and usable. Recording composites both halves into one canvas stream,
 * so the produced webm is already side-by-side.
 */
export default function CompareMode({
  open,
  onClose,
  teacherVideoRef,
  displayRef,
  src,
  segment,
  segmentIndex,
  onBeforeTeacherSeek,
  mirror,
  beatIndex = 0,
  pulse = false,
  beatMirror = false,
  voiceEnabled = false,
  voiceVolume = 1,
  protectStemJobs = false,
  onRecordingStateChange,
  practiceAudioError = null,
  videoName,
}: Props) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [elapsed, setElapsed] = useState(0)
  const [errorMsg, setErrorMsg] = useState('')
  const [reviewMirrored, setReviewMirrored] = useState(false)
  const [recordedMirror, setRecordedMirror] = useState(mirror)
  const [cameraMirror, setCameraMirror] = useState(() => readCameraMirror(mirror))
  const [recordedCameraMirror, setRecordedCameraMirror] = useState(cameraMirror)
  const [cameraDevices, setCameraDevices] = useState<CameraChoice[]>([])
  const [selectedCameraId, setSelectedCameraId] = useState(readPreferredCamera)
  const [cameraBusy, setCameraBusy] = useState(false)
  const [cameraNotice, setCameraNotice] = useState('')
  const [cameraListNotice, setCameraListNotice] = useState('')
  const [practiceNotice, setPracticeNotice] = useState('')
  const [cameraRetryToken, setCameraRetryToken] = useState(0)
  const [recordingDelayMs, setRecordingDelayMs] = useState(() =>
    readRecordingDelay(readPreferredCamera()),
  )
  const [recordedDelayMs, setRecordedDelayMs] = useState(0)
  const [recordedMimeType, setRecordedMimeType] = useState('video/webm')
  const [recordingStage, setRecordingStage] = useState<RecordingStage>('idle')

  // Playback speed is owned by the control bar (store) — the comparison simply
  // records at whatever speed the learner picked on the slider.
  const playbackRate = useLessonStore((s) => s.playbackRate)
  const setMirror = useLessonStore((s) => s.setMirror)

  const cameraRef = useRef<HTMLVideoElement | null>(null)
  const localDisplayRef = useRef<HTMLDivElement | null>(null)
  const comparisonDisplayRef = displayRef ?? localDisplayRef
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const rafRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const nextPaintTsRef = useRef<number | null>(null)
  const previousDrawCallbackTsRef = useRef<number | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const urlRef = useRef<string | null>(null)
  const startTsRef = useRef<number>(0)
  const audioMixCleanupRef = useRef<(() => void) | null>(null)
  const isRecordingRef = useRef(false)
  const recordingMirrorRef = useRef(mirror)
  const recordingCameraMirrorRef = useRef(cameraMirror)
  const recordingGenerationRef = useRef(0)
  const startingRecordingRef = useRef(false)
  const recordingSyncRef = useRef<RecordingSync | null>(null)
  const recordingStopTimerRef = useRef<number | null>(null)
  const recordingStageRef = useRef<RecordingStage>('idle')
  const diagnosticRecordingIdRef = useRef<number | null>(null)
  const cameraRequestRef = useRef(0)
  const cameraListRequestRef = useRef(0)
  const cameraBusyRef = useRef(false)
  const selectedCameraIdRef = useRef(selectedCameraId)
  const preferredCameraIdRef = useRef(selectedCameraId)
  const phaseRef = useRef(phase)
  const stemLeaseRef = useRef<PracticeActivityLease | null>(null)
  const activityAbortRef = useRef<AbortController | null>(null)
  const recordingStateCallbackRef = useRef(onRecordingStateChange)
  const recordingProtectedRef = useRef(false)
  const stopRecordingCallbackRef = useRef<(() => void) | null>(null)
  const practiceAudioErrorRef = useRef(practiceAudioError)
  const pageHiddenRef = useRef(false)
  recordingStateCallbackRef.current = onRecordingStateChange
  practiceAudioErrorRef.current = practiceAudioError
  phaseRef.current = phase
  recordingStageRef.current = recordingStage

  const endRecordingProtection = useCallback(() => {
    activityAbortRef.current?.abort()
    activityAbortRef.current = null
    if (pageHiddenRef.current) void stemLeaseRef.current?.release()
    else void stemLeaseRef.current?.endRecording()
    if (recordingProtectedRef.current) {
      recordingProtectedRef.current = false
      recordingStateCallbackRef.current?.(false)
    }
  }, [])

  useEffect(() => {
    // Use the camera actually opened, not an unavailable preferred iPhone.
    setRecordingDelayMs(readRecordingDelay(selectedCameraId))
  }, [selectedCameraId])

  // Refs mirroring mutable values so stable callbacks read fresh data.
  const segRef = useRef<Segment | null>(segment)
  segRef.current = segment
  const beforeTeacherSeekRef = useRef(onBeforeTeacherSeek)
  beforeTeacherSeekRef.current = onBeforeTeacherSeek
  // The mirror toggle now lives on the ALWAYS-VISIBLE control bar, so it can
  // flip while the rAF draw loop is already running. Reading it through a ref
  // (instead of closing over the prop) keeps the loop honest without having to
  // tear it down and restart it on every toggle.
  const mirrorRef = useRef(mirror)
  mirrorRef.current = mirror
  const cameraMirrorRef = useRef(cameraMirror)
  cameraMirrorRef.current = cameraMirror
  const beatRef = useRef({ beatIndex, pulse, beatMirror })
  beatRef.current = { beatIndex, pulse, beatMirror }

  const diagnosticReferenceSnapshot = useCallback(
    () => ({
      rafActive: rafRef.current !== null,
      timerActive: timerRef.current !== null,
      recorderRefAttached: recorderRef.current !== null,
      audioMixCleanupRefAttached: audioMixCleanupRef.current !== null,
      objectUrlActive: urlRef.current !== null,
      componentRecordingFlag: isRecordingRef.current,
    }),
    [],
  )

  const rememberCamera = useCallback((deviceId: string, preferredId = deviceId) => {
    selectedCameraIdRef.current = deviceId
    preferredCameraIdRef.current = preferredId
    setSelectedCameraId(deviceId)
    try {
      if (preferredId) window.localStorage.setItem(CAMERA_STORAGE_KEY, preferredId)
      else window.localStorage.removeItem(CAMERA_STORAGE_KEY)
    } catch {
      // Private browsing can disable storage; camera switching still works.
    }
  }, [])

  const refreshCameraDevices = useCallback(async (): Promise<CameraChoice[] | null> => {
    // Startup, devicechange and manual refresh may overlap. Only the newest
    // request can update the list or provide evidence of a disconnection.
    const requestId = ++cameraListRequestRef.current
    const enumerate = navigator.mediaDevices?.enumerateDevices
    if (typeof enumerate !== 'function') {
      setCameraListNotice('浏览器无法读取摄像头列表，已保留上次成功读取的列表。请检查浏览器摄像头权限后重试。')
      return null
    }
    try {
      const devices = await enumerate.call(navigator.mediaDevices)
      if (requestId !== cameraListRequestRef.current) return null
      const choices = devices
        .filter((device) => device.kind === 'videoinput')
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `摄像头 ${index + 1}`,
        }))
      setCameraDevices(choices)
      setCameraListNotice('')
      return choices
    } catch (err) {
      if (requestId !== cameraListRequestRef.current) return null
      const { name, message } = cameraError(err)
      setCameraListNotice(
        `摄像头列表刷新失败：${name ? `${name}：` : ''}${message}。已保留上次成功读取的列表，不代表设备仍在线；请检查浏览器摄像头权限后刷新或重试。`,
      )
      return null
    }
  }, [])

  const replaceCameraStream = useCallback((stream: MediaStream): boolean => {
    const cam = cameraRef.current
    if (!cam) {
      stream.getTracks().forEach((track) => track.stop())
      return false
    }
    const previous = streamRef.current
    streamRef.current = stream
    cam.srcObject = stream
    void cam.play().catch(() => undefined)
    if (previous && previous !== stream) {
      previous.getTracks().forEach((track) => track.stop())
    }
    return true
  }, [])

  const reportCamera = useCallback(
    (stream: MediaStream, deviceId: string, choices: CameraChoice[]) => {
      if (!stage0aDiagnostics.enabled) return
      const track = stream.getVideoTracks?.()[0]
      const requested = requestedCameraFormats.get(stream) ?? cameraConstraints(deviceId)
      stage0aDiagnostics.updateContext({
        camera: {
          selectedDeviceId: requested.deviceId ? 'explicit' : 'default',
          selectedLabel:
            choices.find((choice) => choice.deviceId === deviceId)?.label ??
            track?.label ??
            (deviceId ? '外接摄像头' : '系统默认摄像头'),
          requested,
          actual: track?.getSettings?.() ?? null,
        },
      })
    },
    [],
  )

  const stopCameraStream = useCallback(() => {
    const active = streamRef.current
    streamRef.current = null
    active?.getTracks().forEach((track) => track.stop())
    const cam = cameraRef.current
    if (cam) cam.srcObject = null
  }, [])

  const switchCamera = useCallback(
    async (deviceId: string, keepPreference = false) => {
      if (cameraBusyRef.current || startingRecordingRef.current || isRecordingRef.current) return
      const requestId = ++cameraRequestRef.current
      const previousId = streamRef.current
        ? activeCameraId(streamRef.current, selectedCameraIdRef.current)
        : selectedCameraIdRef.current
      const previousPreference = preferredCameraIdRef.current
      cameraBusyRef.current = true
      setCameraBusy(true)
      setCameraNotice('')
      // Release the current capture before opening the next device. In
      // particular, macOS Continuity Camera can reject a second active capture.
      stopCameraStream()
      try {
        const stream = await requestCameraStream(deviceId)
        if (requestId !== cameraRequestRef.current) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        if (!replaceCameraStream(stream)) return
        const resolvedId = activeCameraId(stream, deviceId)
        rememberCamera(resolvedId, keepPreference ? previousPreference : deviceId)
        const choices = await refreshCameraDevices()
        if (
          requestId !== cameraRequestRef.current ||
          streamRef.current !== stream
        ) {
          return
        }
        reportCamera(stream, resolvedId, choices ?? [])
      } catch (err) {
        if (requestId !== cameraRequestRef.current) return
        const { message } = cameraError(err)
        try {
          const restored = await requestCameraStream(previousId)
          if (requestId !== cameraRequestRef.current) {
            restored.getTracks().forEach((track) => track.stop())
            return
          }
          if (!replaceCameraStream(restored)) return
          const restoredId = activeCameraId(restored, previousId)
          rememberCamera(restoredId, previousPreference)
          const choices = await refreshCameraDevices()
          if (requestId !== cameraRequestRef.current || streamRef.current !== restored) return
          reportCamera(restored, restoredId, choices ?? [])
          setCameraNotice(`无法打开所选摄像头，已恢复原摄像头：${message}`)
        } catch (restoreError) {
          if (requestId !== cameraRequestRef.current) return
          await refreshCameraDevices()
          if (requestId !== cameraRequestRef.current) return
          setErrorMsg(`无法打开所选摄像头：${message}；恢复原摄像头也失败：${cameraError(restoreError).message}。请选择摄像头后重试`)
          setPhase('denied')
        }
      } finally {
        if (requestId === cameraRequestRef.current) {
          cameraBusyRef.current = false
          setCameraBusy(false)
        }
      }
    },
    [refreshCameraDevices, rememberCamera, replaceCameraStream, reportCamera, stopCameraStream],
  )

  // ---- stop helpers --------------------------------------------------------
  const stopRecorder = useCallback(() => {
    const rec = recorderRef.current
    if (rec && rec.state !== 'inactive') {
      if (diagnosticRecordingIdRef.current !== null) {
        stage0aDiagnostics.markRecordingStopRequested(
          diagnosticRecordingIdRef.current,
        )
      }
      try {
        rec.stop()
      } catch {
        /* already stopped */
      }
    }
  }, [])

  const stopLive = useCallback((pauseTeacher = true) => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    nextPaintTsRef.current = null
    previousDrawCallbackTsRef.current = null
    if (timerRef.current != null) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    const tv = teacherVideoRef.current
    if (tv && pauseTeacher) tv.pause()
  }, [teacherVideoRef])

  const stopEverything = useCallback(() => {
    const shouldPauseTeacher = isRecordingRef.current || startingRecordingRef.current
    cameraRequestRef.current += 1
    cameraListRequestRef.current += 1
    cameraBusyRef.current = false
    // Invalidate both an active recorder and a start that may still be waiting
    // for Web Audio. A late promise/onstop callback can release its own tracks,
    // but must not create a Blob or update React state after this panel exits.
    recordingGenerationRef.current += 1
    endRecordingProtection()
    startingRecordingRef.current = false
    recordingStageRef.current = 'idle'
    if (recordingStopTimerRef.current !== null) {
      clearTimeout(recordingStopTimerRef.current)
      recordingStopTimerRef.current = null
    }
    stopLive(shouldPauseTeacher)
    stopRecorder()
    recorderRef.current = null
    stopCameraStream()
    audioMixCleanupRef.current?.()
    audioMixCleanupRef.current = null
    isRecordingRef.current = false
    // NOTE: the teacher <video> belongs to the PAGE (it is the main player), so
    // we only pause it above. Clearing its `src`/calling load() here — as the
    // old modal-owned teacher video did — would tear down the main player.
  }, [endRecordingProtection, stopCameraStream, stopLive, stopRecorder])

  // Continuous side-by-side preview (runs while the panel is open).
  //
  // NOTE: recording is NOT bounded by the segment any more — the learner drills
  // a phrase over and over and stops when THEY are done, so this loop only
  // paints. (The old per-frame `maybeStop()` auto-stop check, and its
  // `timeupdate` twin in start/stopRecording, were removed together.)
  const draw = useCallback((frameTime: number) => {
    const previousCallback = previousDrawCallbackTsRef.current
    // Update even on a skipped paint, so ordinary high-refresh callbacks do
    // not look like a stall merely because the previous paint was 33 ms ago.
    previousDrawCallbackTsRef.current = frameTime
    const callbackStalled = previousCallback !== null &&
      frameTime - previousCallback >=
        COMPOSITE_FRAME_MS - COMPOSITE_DEADLINE_TOLERANCE_MS
    const nextPaint = nextPaintTsRef.current
    if (
      nextPaint !== null &&
      frameTime + COMPOSITE_DEADLINE_TOLERANCE_MS < nextPaint
    ) {
      rafRef.current = requestAnimationFrame(draw)
      return
    }
    // Carry fractional time forward instead of starting the 33.333 ms wait
    // anew on every paint, which aliases a 60 Hz display down to ~20 FPS.
    // After callback delivery stalls, drop backlog instead of painting again
    // immediately to meet an old deadline. Paint at most once per callback.
    nextPaintTsRef.current = nextPaint === null || callbackStalled
      ? frameTime + COMPOSITE_FRAME_MS
      : nextPaint + COMPOSITE_FRAME_MS
    const canvas = canvasRef.current
    const tv = teacherVideoRef.current
    const cam = cameraRef.current
    const ctx = canvas?.getContext('2d', {
      alpha: false,
      desynchronized: true,
    })
    if (ctx && tv && cam) {
      const collectDiagnostics = stage0aDiagnostics.enabled
      const drawStartedAt = collectDiagnostics ? performance.now() : 0
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
      const frameMirror = isRecordingRef.current
        ? recordingMirrorRef.current
        : mirrorRef.current
      const frameCameraMirror = isRecordingRef.current
        ? recordingCameraMirrorRef.current
        : cameraMirrorRef.current
      drawHalf(ctx, tv, 0, frameMirror)
      drawHalf(ctx, cam, HALF_W, frameCameraMirror)
      ctx.fillStyle = 'rgba(255,255,255,0.9)'
      ctx.font = 'bold 30px sans-serif'
      ctx.fillText('老师', 24, 44)
      ctx.fillText('我', HALF_W + 24, 44)
      drawBeatOverlay(
        ctx,
        beatRef.current.beatIndex,
        beatRef.current.pulse,
        beatRef.current.beatMirror,
      )
      const sync = recordingSyncRef.current
      if (sync?.armed) {
        // Preview stays live: delaying the projected preview would re-enter
        // the camera and preserve the very discrepancy we are compensating.
        // Only the encoder's separate canvas uses wall-clock teacher history.
        const delayedTeacher = sync.history.captureScheduledFrame(canvas!, performance.now())
        const recordingCtx = sync.canvas.getContext('2d', { alpha: false })
        if (delayedTeacher && recordingCtx) {
          recordingCtx.drawImage(delayedTeacher, 0, 0)
          recordingCtx.drawImage(canvas!, HALF_W, 0, HALF_W, CANVAS_H,
            HALF_W, 0, HALF_W, CANVAS_H)
          sync.onReady?.()
        }
      }
      if (collectDiagnostics) {
        const paintedAt = performance.now()
        stage0aDiagnostics.markCanvasPaint(
          paintedAt,
          paintedAt - drawStartedAt,
          tv.currentTime,
          Number.isFinite(cam.currentTime) ? cam.currentTime : null,
          phaseRef.current,
        )
      }
    }
    rafRef.current = requestAnimationFrame(draw)
  }, [teacherVideoRef])

  // ---- start / stop recording ---------------------------------------------
  const startRecording = useCallback(async () => {
    if (
      startingRecordingRef.current ||
      cameraBusyRef.current ||
      recorderRef.current ||
      phaseRef.current !== 'ready' ||
      practiceAudioErrorRef.current
    ) {
      return
    }
    const tv = teacherVideoRef.current
    const canvas = canvasRef.current
    if (!tv || !canvas || !segRef.current) return

    const diagnosticRecordingId = stage0aDiagnostics.beginRecordingAttempt(
      playbackRate,
      tv.currentTime,
    )
    diagnosticRecordingIdRef.current = diagnosticRecordingId
    if (stage0aDiagnostics.enabled) {
      stage0aDiagnostics.markRecordingResourcesBefore(
        diagnosticRecordingId,
        recorderRef.current,
        null,
        streamRef.current,
        diagnosticReferenceSnapshot(),
      )
    }

    const operationId = ++recordingGenerationRef.current
    startingRecordingRef.current = true
    setPracticeNotice('')
    recordingProtectedRef.current = true
    recordingStateCallbackRef.current?.(true)
    try {
    if (protectStemJobs) {
      const abort = new AbortController()
      activityAbortRef.current = abort
      recordingStageRef.current = 'preparing'
      setRecordingStage('preparing')
      try {
        const lease = stemLeaseRef.current
        if (!lease) throw new Error('后台分轨保护尚未就绪，请重试。')
        await lease.acquireAndWait(abort.signal, true)
      } catch (error) {
        if (operationId === recordingGenerationRef.current) {
          const message = (error as Error).message ?? String(error)
          setPracticeNotice(`本次未开始录制：${message}`)
          stage0aDiagnostics.markRecordingError(diagnosticRecordingId, error)
          diagnosticRecordingIdRef.current = null
        }
        return
      }
      if (operationId !== recordingGenerationRef.current || abort.signal.aborted) return
      activityAbortRef.current = null
    }
    const delayMs = normalizeRecordingDelayMs(recordingDelayMs)
    let sync: RecordingSync | null = null
    if (delayMs > 0) {
      const recordingCanvas = document.createElement('canvas')
      recordingCanvas.width = CANVAS_W
      recordingCanvas.height = CANVAS_H
      try {
        if (!recordingCanvas.getContext('2d', { alpha: false })) {
          throw new Error('Recording sync canvas unavailable')
        }
        sync = {
          canvas: recordingCanvas,
          history: new BoundedTeacherFrameHistory(delayMs, HALF_W, CANVAS_H),
          armed: false,
          onReady: null,
          cancelWait: null,
        }
        recordingSyncRef.current = sync
      } catch {
        recordingCanvas.width = 0
        recordingCanvas.height = 0
        startingRecordingRef.current = false
        stage0aDiagnostics.markRecordingError(diagnosticRecordingId,
          new Error('Recording sync canvas unavailable'))
        diagnosticRecordingIdRef.current = null
        setCameraNotice('当前浏览器无法准备同步画面。可将录制同步延迟设为 0 后重试。')
        return
      }
    }
    const releaseSync = () => {
      if (!sync) return
      sync.cancelWait?.()
      sync.onReady = null
      sync.history.dispose()
      sync.canvas.width = 0
      sync.canvas.height = 0
      if (recordingSyncRef.current === sync) recordingSyncRef.current = null
    }

    let canvasStream: MediaStream
    try {
      canvasStream = ((sync?.canvas ?? canvas) as HTMLCanvasElement & {
        captureStream: (fps?: number) => MediaStream
      }).captureStream(30)
    } catch {
      releaseSync()
      stage0aDiagnostics.markRecordingError(
        diagnosticRecordingId,
        new Error('canvas.captureStream unavailable'),
      )
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      if (operationId === recordingGenerationRef.current) {
        setErrorMsg('当前浏览器不支持 canvas 录制（captureStream 不可用）')
        setPhase('unsupported')
        startingRecordingRef.current = false
      }
      return
    }

    let audioCleanup: (() => void) | null = null
    let audioMix: ComparisonAudioMix | null = null
    let captureCleaned = false
    const cleanupCapture = () => {
      if (captureCleaned) return
      captureCleaned = true
      canvasStream.getVideoTracks?.().forEach((track) => track.stop())
      audioCleanup?.()
      audioCleanup = null
      releaseSync()
      if (audioMixCleanupRef.current === cleanupCapture) {
        audioMixCleanupRef.current = null
      }
    }

    // One Web Audio destination mixes the teacher track with the exact same
    // 1–8 samples heard during practice, so the downloaded file keeps both.
    audioMixCleanupRef.current?.()
    audioMixCleanupRef.current = cleanupCapture
    try {
      audioMix = delayMs > 0
        ? await prepareComparisonAudio(tv, delayMs)
        : await prepareComparisonAudio(tv)
      if (operationId !== recordingGenerationRef.current) {
        // `cleanupCapture` may already have run while the promise was pending,
        // so release this newly-arrived audio graph explicitly as well.
        audioMix?.cleanup()
        cleanupCapture()
        stage0aDiagnostics.markRecordingError(
          diagnosticRecordingId,
          new Error('Recording cancelled during audio setup'),
        )
        stage0aDiagnostics.markRecordingCleanup(
          diagnosticRecordingId,
          null,
          canvasStream,
          streamRef.current,
        )
        if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
          diagnosticRecordingIdRef.current = null
        }
        return
      }
      if (!audioMix || audioMix.track.readyState === 'ended') {
        audioMix?.cleanup()
        throw new Error('Recording audio track unavailable')
      }
      audioCleanup = audioMix.cleanup
      canvasStream.addTrack(audioMix.track)
    } catch (error) {
      cleanupCapture()
      stage0aDiagnostics.markRecordingError(diagnosticRecordingId, error)
      stage0aDiagnostics.markRecordingCleanup(diagnosticRecordingId, null,
        canvasStream, streamRef.current)
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      if (operationId === recordingGenerationRef.current) {
        startingRecordingRef.current = false
        const reason = (error as Error).message ?? String(error)
        setCameraNotice(delayMs > 0
          ? `当前浏览器无法同步延迟录音。本次未开始录制：${reason}`
          : `原曲／音乐录音未就绪，本次未开始录制：${reason}`)
      }
      return
    }
    if (operationId !== recordingGenerationRef.current) {
      cleanupCapture()
      stage0aDiagnostics.markRecordingError(
        diagnosticRecordingId,
        new Error('Recording cancelled before MediaRecorder creation'),
      )
      stage0aDiagnostics.markRecordingCleanup(
        diagnosticRecordingId,
        null,
        canvasStream,
        streamRef.current,
      )
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      return
    }

    let rec: MediaRecorder
    try {
      rec = createComparisonRecorder(canvasStream)
    } catch {
      cleanupCapture()
      stage0aDiagnostics.markRecordingError(
        diagnosticRecordingId,
        new Error('MediaRecorder construction failed'),
      )
      stage0aDiagnostics.markRecordingCleanup(
        diagnosticRecordingId,
        null,
        canvasStream,
        streamRef.current,
      )
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      if (operationId === recordingGenerationRef.current) {
        setErrorMsg('当前浏览器不支持 MediaRecorder')
        setPhase('unsupported')
        startingRecordingRef.current = false
      }
      return
    }

    let audioReady = !audioMix?.waitForAudio
    const recordingChunks: Blob[] = []
    chunksRef.current = recordingChunks
    rec.ondataavailable = (e) => {
      stage0aDiagnostics.markRecordingChunk(diagnosticRecordingId, e.data?.size ?? 0)
      if (e.data && e.data.size > 0) recordingChunks.push(e.data)
    }
    rec.onstart = () => {
      stage0aDiagnostics.markRecordingStarted(diagnosticRecordingId)
    }
    rec.onerror = (event) => {
      const error = (event as Event & { error?: DOMException }).error ??
        new Error('MediaRecorder error')
      stage0aDiagnostics.markRecordingError(diagnosticRecordingId, error)
    }
    rec.onstop = () => {
      cleanupCapture()
      if (recorderRef.current === rec) recorderRef.current = null
      if (operationId !== recordingGenerationRef.current) {
        stage0aDiagnostics.markRecordingError(
          diagnosticRecordingId,
          new Error('Recording aborted during comparison cleanup'),
        )
        stage0aDiagnostics.markRecordingCleanup(
          diagnosticRecordingId,
          rec,
          canvasStream,
          streamRef.current,
        )
        if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
          diagnosticRecordingIdRef.current = null
        }
        return
      }

      isRecordingRef.current = false
      endRecordingProtection()
      recordingStageRef.current = 'idle'
      setRecordingStage('idle')
      if (!audioReady) {
        // Manual stop may arrive while the first audio track is still pending.
        // Cancel the waiter before it can turn this provisional take into a file.
        recordingGenerationRef.current += 1
        startingRecordingRef.current = false
        tv.pause()
        setCameraNotice('录音未就绪，本次录像未保存，请等待原曲加载后重试。')
        stage0aDiagnostics.markRecordingError(diagnosticRecordingId,
          new Error('Recording stopped before audio was ready'))
        stage0aDiagnostics.markRecordingCleanup(diagnosticRecordingId, rec,
          canvasStream, streamRef.current)
        if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
          diagnosticRecordingIdRef.current = null
        }
        setPhase('ready')
        return
      }
      const blob = new Blob(recordingChunks, {
        type: rec.mimeType || 'video/webm',
      })
      setRecordedMimeType(blob.type)
      stage0aDiagnostics.markRecordingStopped(diagnosticRecordingId, blob)
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
      urlRef.current = URL.createObjectURL(blob)
      stopLive()
      stage0aDiagnostics.markRecordingCleanup(
        diagnosticRecordingId,
        rec,
        canvasStream,
        streamRef.current,
        diagnosticReferenceSnapshot(),
      )
      setPhase('review')
    }
    recorderRef.current = rec
    stage0aDiagnostics.markRecordingCreated(diagnosticRecordingId, rec.mimeType)

    recordingMirrorRef.current = mirrorRef.current
    recordingCameraMirrorRef.current = cameraMirrorRef.current
    isRecordingRef.current = true
    setRecordedMirror(recordingMirrorRef.current)
    setRecordedCameraMirror(recordingCameraMirrorRef.current)
    setRecordedDelayMs(delayMs)
    setReviewMirrored(false)
    beforeTeacherSeekRef.current?.(segRef.current)
    tv.currentTime = segRef.current.startTime
    // Record at the speed selected on the control-bar slider (shared store).
    tv.playbackRate = playbackRate
    if (sync) {
      // Start the practice once, and let the recording-only history/audio warm
      // up before starting the encoder. Never offset the shared media seek.
      const prepared = new Promise<boolean>((resolve) => {
        const finish = (ready: boolean) => {
          clearTimeout(timeout)
          sync!.onReady = null
          sync!.cancelWait = null
          resolve(ready)
        }
        const timeout = window.setTimeout(() => finish(false), 5000)
        sync!.onReady = () => finish(true)
        sync!.cancelWait = () => finish(false)
      })
      sync.history.clear()
      sync.armed = true
      recordingStageRef.current = 'preparing'
      setRecordingStage('preparing')
      setPhase('recording')
      if (voiceEnabled) void playCountVoice(segRef.current.startBeat ?? 1, voiceVolume)
      void tv.play().catch(() => undefined)
      if (!(await prepared) || operationId !== recordingGenerationRef.current) {
        if (recorderRef.current === rec) recorderRef.current = null
        cleanupCapture()
        stage0aDiagnostics.markRecordingError(diagnosticRecordingId,
          new Error('Recording sync preparation cancelled or timed out'))
        stage0aDiagnostics.markRecordingCleanup(diagnosticRecordingId, rec,
          canvasStream, streamRef.current)
        if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
          diagnosticRecordingIdRef.current = null
        }
        if (operationId === recordingGenerationRef.current) {
          tv.pause()
          isRecordingRef.current = false
          startingRecordingRef.current = false
          recordingStageRef.current = 'idle'
          setRecordingStage('idle')
          setCameraNotice('同步录制未准备完成，请保持网页在前台重试，或将延迟设为 0。')
          setPhase('ready')
        }
        return
      }
    }
    // Start MediaRecorder before playback so the first count after the seek is
    // present in the file instead of escaping during play() startup.
    try {
      rec.start()
    } catch {
      if (recorderRef.current === rec) recorderRef.current = null
      isRecordingRef.current = false
      cleanupCapture()
      stage0aDiagnostics.markRecordingError(
        diagnosticRecordingId,
        new Error('MediaRecorder.start failed'),
      )
      stage0aDiagnostics.markRecordingCleanup(
        diagnosticRecordingId,
        rec,
        canvasStream,
        streamRef.current,
      )
      if (diagnosticRecordingIdRef.current === diagnosticRecordingId) {
        diagnosticRecordingIdRef.current = null
      }
      if (operationId === recordingGenerationRef.current) {
        if (sync) {
          // Positive delay already started practice for history warmup. A
          // failed encoder must not leave that provisional playback running.
          tv.pause()
          recordingStageRef.current = 'idle'
          setRecordingStage('idle')
        }
        setErrorMsg('无法开始录制，请关闭其他占用摄像头的应用后重试')
        setPhase('unsupported')
        startingRecordingRef.current = false
      }
      return
    }
    startingRecordingRef.current = false
    recordingStageRef.current = 'active'
    setRecordingStage('active')
    if (voiceEnabled && !sync) {
      // Seeking to a bar that is already displaying its first beat does not
      // change LessonPage's beatIndex, so its normal effect would not replay
      // that first count. Trigger it explicitly after MediaRecorder starts.
      void playCountVoice(segRef.current.startBeat ?? 1, voiceVolume)
    }
    startTsRef.current = Date.now()
    setElapsed(0)
    setPhase('recording')
    try {
      if (!sync) await tv.play()
    } catch {
      /* autoplay hiccup — ignore */
    }
    try {
      // A capture stream may add its first audio track only after metadata or
      // play. Wait here, NOT before play, so paused startup cannot deadlock.
      await audioMix?.waitForAudio?.()
      audioReady = true
    } catch (error) {
      if (operationId !== recordingGenerationRef.current) return
      // Invalidate before stop(): a late onstop must not offer a silent file.
      recordingGenerationRef.current += 1
      stage0aDiagnostics.markRecordingError(diagnosticRecordingId, error)
      isRecordingRef.current = false
      startingRecordingRef.current = false
      recorderRef.current = null
      if (rec.state !== 'inactive') {
        try { rec.stop() } catch { /* capture cleanup also ends its tracks */ }
      }
      cleanupCapture()
      endRecordingProtection()
      tv.pause()
      recordingStageRef.current = 'idle'
      setRecordingStage('idle')
      setCameraNotice(`录音未就绪，本次录像未保存：${(error as Error).message ?? String(error)}`)
      setPhase('ready')
      return
    }
    if (
      operationId !== recordingGenerationRef.current ||
      rec.state === 'inactive'
    ) {
      return
    }
    // Tick the on-canvas "录制中 · x.xs" badge. Wall-clock elapsed (not the
    // teacher's `currentTime`) is what the learner cares about, and it stays
    // honest at any playbackRate. `stopLive` clears this interval on every exit
    // path (manual stop, panel close, unmount).
    timerRef.current = window.setInterval(
      () => setElapsed((Date.now() - startTsRef.current) / 1000),
      200,
    )
    } finally {
      if (operationId === recordingGenerationRef.current && !isRecordingRef.current) {
        startingRecordingRef.current = false
        recordingStageRef.current = 'idle'
        setRecordingStage('idle')
        endRecordingProtection()
      }
    }
  }, [
    diagnosticReferenceSnapshot,
    endRecordingProtection,
    playbackRate,
    protectStemJobs,
    recordingDelayMs,
    stopLive,
    teacherVideoRef,
    voiceEnabled,
    voiceVolume,
  ])

  /**
   * Stop the recording. This is the ONLY way a recording ends: it runs for as
   * long as the learner keeps drilling (across segment boundaries, loops and
   * however many repetitions they want) until they press 「停止录制」.
   */
  const stopRecording = useCallback(() => {
    if (startingRecordingRef.current || recordingStageRef.current === 'preparing') {
      // No file exists yet. Invalidate the pending start and release its
      // history/audio rather than letting it start later after cancellation.
      recordingGenerationRef.current += 1
      endRecordingProtection()
      startingRecordingRef.current = false
      recorderRef.current = null
      audioMixCleanupRef.current?.()
      audioMixCleanupRef.current = null
      isRecordingRef.current = false
      teacherVideoRef.current?.pause()
      recordingStageRef.current = 'idle'
      setRecordingStage('idle')
      setPhase('ready')
      return
    }
    if (recordingStageRef.current === 'finishing') return
    const sync = recordingSyncRef.current
    if (!sync) {
      stopRecorder()
      return
    }
    // Pause the source, then drain the same bounded delay in pictures/audio.
    // This retains the last teacher/count/music moment in the downloaded take.
    teacherVideoRef.current?.pause()
    recordingStageRef.current = 'finishing'
    setRecordingStage('finishing')
    recordingStopTimerRef.current = window.setTimeout(() => {
      recordingStopTimerRef.current = null
      stopRecorder()
    }, sync.history.delayMs)
  }, [endRecordingProtection, stopRecorder, teacherVideoRef])
  stopRecordingCallbackRef.current = stopRecording

  useEffect(() => {
    if (!practiceAudioError) {
      setPracticeNotice('')
      return
    }
    setPracticeNotice(`音乐播放失败：${practiceAudioError}。请切回原曲后再录制。`)
    if (startingRecordingRef.current || isRecordingRef.current) stopRecordingCallbackRef.current?.()
  }, [practiceAudioError])

  const needsStemProtection = open && phase !== 'review' && phase !== 'unsupported'
  useEffect(() => {
    if (!protectStemJobs || !needsStemProtection) return
    const lease = new PracticeActivityLease({
      enabled: true,
      onRenewalError: (error) => {
        const wasRecording = startingRecordingRef.current || isRecordingRef.current
        setPracticeNotice(`后台分轨保护连接中断：${error.message}。${wasRecording ? '录制已停止，' : ''}请检查本地服务后重试。`)
        if (wasRecording) stopRecordingCallbackRef.current?.()
      },
    })
    stemLeaseRef.current = lease
    // Acquire only this instance's preview lease. Never auto-clear another
    // instance/document's sticky protection, including after a reload.
    const start = async () => {
      await lease.acquireAndWait().catch((error: Error) => {
        if (stemLeaseRef.current === lease) setPracticeNotice(`后台分轨保护未就绪：${error.message}`)
      })
    }
    void start()
    const pageHide = () => {
      pageHiddenRef.current = true
      if (startingRecordingRef.current || isRecordingRef.current) {
        // Keep sticky protection until the existing stop/drain path completes.
        // Do not change camera lifecycle or recording-delay behavior for hiding.
        stopRecordingCallbackRef.current?.()
      } else void lease.release()
    }
    const pageShow = () => {
      pageHiddenRef.current = false
      if (!startingRecordingRef.current && !isRecordingRef.current) void start()
    }
    window.addEventListener('pagehide', pageHide)
    window.addEventListener('pageshow', pageShow)
    return () => {
      window.removeEventListener('pagehide', pageHide)
      window.removeEventListener('pageshow', pageShow)
      if (stemLeaseRef.current === lease) stemLeaseRef.current = null
      activityAbortRef.current?.abort()
      lease.dispose()
    }
  }, [needsStemProtection, protectStemJobs, stopEverything])

  const reRecord = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    chunksRef.current = []
    setReviewMirrored(false)
    const tv = teacherVideoRef.current
    if (tv) {
      if (segRef.current) beforeTeacherSeekRef.current?.(segRef.current)
      tv.currentTime = segRef.current?.startTime ?? 0
      tv.pause()
    }
    setElapsed(0)
    setPhase('ready')
    rafRef.current = requestAnimationFrame(draw)
  }, [draw, teacherVideoRef])

  // ---- camera acquisition (while the panel is open) ------------------------
  useEffect(() => {
    if (!open) return
    setPhase('loading')
    setErrorMsg('')
    setCameraNotice('')
    cameraBusyRef.current = true
    setCameraBusy(true)
    setElapsed(0)

    const supported =
      !!navigator.mediaDevices?.getUserMedia &&
      typeof MediaRecorder !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function'
    if (!supported) {
      cameraBusyRef.current = false
      setCameraBusy(false)
      setPhase('unsupported')
      return
    }

    let cancelled = false
    const requestId = ++cameraRequestRef.current
    const startCamera = async () => {
      const preferredId = preferredCameraIdRef.current
      let resolvedId = preferredId
      let stream: MediaStream
      try {
        try {
          stream = await requestCameraStream(preferredId)
        } catch (err) {
          const { name } = cameraError(err)
          if (!preferredId || !mayFallBackToDefault(name)) throw err
          resolvedId = ''
          stream = await requestCameraStream('')
        }
        if (cancelled || requestId !== cameraRequestRef.current) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        if (!replaceCameraStream(stream)) return
        if (preferredId && !resolvedId) {
          setCameraNotice('上次使用的摄像头当前不可用，已改用系统默认摄像头')
        }
        resolvedId = activeCameraId(stream, resolvedId)
        rememberCamera(resolvedId, preferredId)
        const choices = await refreshCameraDevices()
        if (cancelled || requestId !== cameraRequestRef.current) return
        if (streamRef.current !== stream) return
        reportCamera(stream, resolvedId, choices ?? [])

        // Camera setup must not seek the shared teacher player: the learner may
        // already have used the beat controls while camera permission was pending.
        setPhase('ready')
        cameraBusyRef.current = false
        setCameraBusy(false)
        rafRef.current = requestAnimationFrame(draw)
      } catch (err) {
        if (cancelled || requestId !== cameraRequestRef.current) return
        const { name, message } = cameraError(err)
        // A busy built-in camera (NotReadableError) should not trap the user
        // on a dead-end error screen. Device labels are available once the
        // browser has camera permission, so expose the list and let them retry
        // directly with an iPhone or external camera.
        await refreshCameraDevices()
        if (cancelled || requestId !== cameraRequestRef.current) return
        setErrorMsg(
          name === 'NotAllowedError'
            ? '摄像头权限被拒绝，请在浏览器地址栏允许摄像头后重试'
            : `无法访问摄像头：${message}`,
        )
        cameraBusyRef.current = false
        setCameraBusy(false)
        setPhase('denied')
      }
    }
    void startCamera()

    return () => {
      cancelled = true
      stopEverything()
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current)
        urlRef.current = null
      }
    }
  }, [
    draw,
    cameraRetryToken,
    open,
    refreshCameraDevices,
    rememberCamera,
    reportCamera,
    replaceCameraStream,
    src,
    stopEverything,
    teacherVideoRef,
  ])

  useEffect(() => {
    stage0aDiagnostics.setComparisonPhase(phase)
  }, [phase])

  useEffect(() => {
    const detach = stage0aDiagnostics.attachCameraVideo(cameraRef.current)
    return () => {
      detach()
      stage0aDiagnostics.setComparisonPhase('closed')
    }
  }, [])

  // Continuity Camera can appear after the panel is already open. Refresh the
  // choices automatically, and fall back cleanly if the selected iPhone leaves.
  useEffect(() => {
    if (!open) return
    const mediaDevices = navigator.mediaDevices
    if (typeof mediaDevices?.addEventListener !== 'function') return
    const onDeviceChange = () => {
      const cameraRequestId = cameraRequestRef.current
      const pendingRefresh = refreshCameraDevices()
      const listRequestId = cameraListRequestRef.current
      void pendingRefresh.then((choices) => {
        if (
          choices === null ||
          listRequestId !== cameraListRequestRef.current ||
          cameraRequestId !== cameraRequestRef.current ||
          cameraBusyRef.current
        ) return
        const selectedId = selectedCameraIdRef.current
        if (
          phaseRef.current === 'ready' &&
          selectedId &&
          choices.length > 0 &&
          !choices.some((choice) => choice.deviceId === selectedId)
        ) {
          void switchCamera('', true)
        }
      })
    }
    mediaDevices.addEventListener('devicechange', onDeviceChange)
    return () => mediaDevices.removeEventListener('devicechange', onDeviceChange)
  }, [open, refreshCameraDevices, switchCamera])

  const handleClose = useCallback(() => {
    stopEverything()
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    onClose()
  }, [onClose, stopEverything])

  const statusText =
    phase === 'loading'
      ? '正在打开摄像头…'
      : phase === 'denied'
        ? errorMsg
        : '当前浏览器不支持摄像头录制（需要 getUserMedia + MediaRecorder + canvas.captureStream）。请用最新版 Chrome/Edge 打开本页。'
  const statusColor =
    phase === 'denied' ? 'error.main' : phase === 'unsupported' ? 'warning.main' : 'common.white'
  const shownTeacherMirror = phase === 'recording' ? recordedMirror : mirror
  const shownCameraMirror = phase === 'recording' ? recordedCameraMirror : cameraMirror

  return (
    <Box
      data-testid="compare-panel"
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: 3,
        p: { xs: 1.5, md: 2 },
        bgcolor: 'background.paper',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
        <VideocamIcon color="secondary" />
        <Typography variant="subtitle1" sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
          对照练习 · 小节 {segmentIndex}
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ display: { xs: 'none', md: 'block' } }}
        >
          左：老师 / 右：我 —— 下方控制条照常驱动老师视频
        </Typography>
        <IconButton
          onClick={handleClose}
          sx={{ ml: 'auto' }}
          aria-label="退出对照"
          size="small"
        >
          <CloseIcon />
        </IconButton>
      </Box>

      {(phase === 'ready' || phase === 'recording') && (
        <Stack
          data-testid="compare-mirror-controls"
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mb: 1 }}
        >
          <Typography variant="caption" color="text.secondary">
            画面方向
          </Typography>
          <Button
            size="small"
            variant={shownTeacherMirror ? 'contained' : 'outlined'}
            startIcon={<FlipIcon />}
            onClick={() => setMirror(!mirror)}
            aria-pressed={shownTeacherMirror}
            disabled={phase === 'recording'}
          >
            老师镜像
          </Button>
          <Button
            size="small"
            variant={shownCameraMirror ? 'contained' : 'outlined'}
            startIcon={<FlipIcon />}
            aria-pressed={shownCameraMirror}
            disabled={phase === 'recording'}
            onClick={() => {
              const next = !cameraMirror
              setCameraMirror(next)
              try {
                window.localStorage.setItem(CAMERA_MIRROR_STORAGE_KEY, String(next))
              } catch {
                // The live toggle does not require persistent storage.
              }
            }}
          >
            摄像头镜像
          </Button>
          {phase === 'recording' && (
            <Typography
              data-testid="recording-mirror-status"
              variant="caption"
              color="text.secondary"
            >
              本次录制：老师镜像 {recordedMirror ? '开' : '关'} · 摄像头镜像 {recordedCameraMirror ? '开' : '关'}（已锁定）
            </Typography>
          )}
          <TextField
            type="number"
            size="small"
            label="录制同步延迟（毫秒）"
            value={phase === 'recording' ? recordedDelayMs : recordingDelayMs}
            disabled={phase === 'recording' || cameraBusy}
            inputProps={{
              min: 0, max: MAX_RECORDING_DELAY_MS, step: 33,
              'aria-label': '录制同步延迟（毫秒）',
            }}
            onChange={(event) => {
              const next = normalizeRecordingDelayMs(Number(event.target.value))
              setRecordingDelayMs(next)
              writeRecordingDelay(selectedCameraId, next)
            }}
            sx={{ width: 230 }}
          />
          <Typography variant="caption" color="text.secondary">
            仅下载录像：左侧老师领先就增加延迟，落后就减小；实时跟练不变。换投影设备后需重新校准。
          </Typography>
        </Stack>
      )}

      <Box
        ref={comparisonDisplayRef}
        data-testid="compare-display"
        onDoubleClick={(event) => {
          if (phase !== 'ready' && phase !== 'recording') return
          event.preventDefault()
          event.stopPropagation()
          togglePlayerFullscreen(comparisonDisplayRef.current)
        }}
        sx={{
          position: 'relative',
          width: '100%',
          aspectRatio: '16 / 9',
          bgcolor: '#000',
          borderRadius: 2,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {(phase === 'ready' || phase === 'recording') && (
          <>
            <canvas
              ref={canvasRef}
              width={CANVAS_W}
              height={CANVAS_H}
              data-testid="compare-canvas"
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
            {phase === 'recording' && (
              <Box
                sx={{
                  position: 'absolute',
                  top: 12,
                  left: 12,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  color: 'common.white',
                  bgcolor: 'rgba(0,0,0,0.45)',
                  px: 1.5,
                  py: 0.5,
                  borderRadius: 1,
                }}
              >
                <FiberManualRecordIcon sx={{ color: 'red', fontSize: 16 }} />
                <Typography variant="body2">
                  {recordingStage === 'preparing'
                    ? '正在准备同步录制…'
                    : recordingStage === 'finishing'
                      ? '正在完成同步…'
                      : `录制中 · ${elapsed.toFixed(1)}s`}
                </Typography>
              </Box>
            )}
          </>
        )}

        {phase === 'review' && urlRef.current && (
          <video
            src={urlRef.current}
            controls
            data-player-shortcuts="native"
            data-testid="review-video"
            className={reviewMirrored ? 'review-video--mirrored' : undefined}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              transform: reviewMirrored ? 'scaleX(-1)' : 'none',
            }}
          />
        )}

        {(phase === 'loading' || phase === 'denied' || phase === 'unsupported') && (
          <Typography sx={{ px: 3, textAlign: 'center', color: statusColor }}>
            {statusText}
          </Typography>
        )}
      </Box>

      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        flexWrap="wrap"
        useFlexGap
        sx={{ mt: 1.5 }}
      >
        {(phase === 'ready' || phase === 'recording' || phase === 'denied') && (
          <>
            <TextField
              select
              size="small"
              label="摄像头"
              value={selectedCameraId}
              disabled={phase === 'recording' || cameraBusy}
              onChange={(event) => {
                const deviceId = event.target.value
                if (phase === 'denied') {
                  selectedCameraIdRef.current = deviceId
                  preferredCameraIdRef.current = deviceId
                  setSelectedCameraId(deviceId)
                } else {
                  void switchCamera(deviceId)
                }
              }}
              SelectProps={{ native: true }}
              inputProps={{ 'aria-label': '选择摄像头' }}
              sx={{ minWidth: { xs: '100%', sm: 240 } }}
            >
              <option value="">系统默认摄像头</option>
              {cameraDevices.map((device) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.label}
                </option>
              ))}
            </TextField>
            <Button
              variant="outlined"
              disabled={phase === 'recording' || cameraBusy}
              onClick={() => {
                if (phase === 'denied') setCameraRetryToken((value) => value + 1)
                else void refreshCameraDevices()
              }}
            >
              {cameraBusy
                ? '正在切换…'
                : phase === 'denied'
                  ? '重试此摄像头'
                  : '刷新摄像头'}
            </Button>
          </>
        )}
        {phase === 'ready' && (
          <Button
            variant="contained"
            startIcon={<FiberManualRecordIcon />}
            onClick={() => void startRecording()}
            disabled={cameraBusy || recordingStage === 'preparing' || !!practiceAudioError}
          >
            {recordingStage === 'preparing' ? '正在保护录制…' : '开始录制'}
          </Button>
        )}
        {phase === 'ready' && recordingStage === 'preparing' && (
          <Button onClick={stopRecording}>取消录制</Button>
        )}
        {phase === 'recording' && (
          <Button
            variant="contained"
            color="error"
            startIcon={<StopIcon />}
            onClick={stopRecording}
            disabled={recordingStage === 'finishing'}
          >
            {recordingStage === 'preparing' ? '取消录制' : '停止录制'}
          </Button>
        )}
        {phase === 'review' && (
          <>
            <Button
              component="a"
              href={urlRef.current ?? undefined}
              download={compareFileName(videoName, segmentIndex, recordedMimeType)}
              startIcon={<DownloadIcon />}
              variant="contained"
            >
              下载对比视频
            </Button>
            <Button startIcon={<ReplayIcon />} variant="outlined" onClick={reRecord}>
              重新录制
            </Button>
            <Button
              startIcon={<FlipIcon />}
              variant={reviewMirrored ? 'contained' : 'outlined'}
              onClick={() => setReviewMirrored((value) => !value)}
            >
              回看镜像
            </Button>
            <Typography variant="caption" color="text.secondary">
              下载文件：老师镜像{recordedMirror ? '已开启' : '未开启'} · 摄像头镜像{recordedCameraMirror ? '已开启' : '未开启'}
              {recordedDelayMs > 0 ? ` · 老师画面与录音同步延迟 ${recordedDelayMs} 毫秒` : ' · 无同步补偿'}
            </Typography>
          </>
        )}
        {phase === 'ready' && (
          <Tooltip title="从本小节开头播放，之后不会自动停止：可以反复练很多遍、跨小节循环，直到你点「停止录制」为止；速度用下方控制条的滑条调整">
            <Typography variant="caption" color="text.secondary">
              持续录制 · 当前 {playbackRate.toFixed(2)}x 倍速 · 手动停止
            </Typography>
          </Tooltip>
        )}
        <Button onClick={handleClose} color="inherit" sx={{ ml: 'auto' }}>
          退出对照
        </Button>
      </Stack>

      {cameraNotice && phase === 'ready' && (
        <Typography variant="caption" color="warning.main" sx={{ display: 'block', mt: 1 }}>
          {cameraNotice}
        </Typography>
      )}
      {cameraListNotice && (phase === 'ready' || phase === 'denied') && (
        <Typography variant="caption" color="warning.main" role="status" sx={{ display: 'block', mt: 1 }}>
          {cameraListNotice}
        </Typography>
      )}
      {practiceNotice && (
        <Typography variant="caption" color="warning.main" role="status" sx={{ display: 'block', mt: 1 }}>
          {practiceNotice}
        </Typography>
      )}

      {/*
        Keep a tiny rendered sink instead of display:none. Some browsers
        aggressively throttle decoding of display:none media, which makes a
        canvas-fed Continuity Camera preview appear choppy.
      */}
      <video
        ref={cameraRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          width: 1,
          height: 1,
          left: 0,
          top: 0,
          opacity: 0.001,
          pointerEvents: 'none',
        }}
        playsInline
        muted
      />
    </Box>
  )
}
