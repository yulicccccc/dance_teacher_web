import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  Box,
  Button,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Snackbar,
  TextField,
  Typography,
} from '@mui/material'
import apiClient, { extractApiError } from '../api/client'
import { useVideoControls } from '../hooks/useVideoControls'
import { locateBeat, useBeatSync, type BeatStepBehavior } from '../hooks/useBeatSync'
import { usePlayPauseSync } from '../hooks/usePlayPauseSync'
import { useLocalProgress, type LessonProgress, type RhythmUndo } from '../hooks/useLocalProgress'
import { isFocusedLoopMode, useLessonStore } from '../store/lessonStore'
import VideoPlayer from '../components/VideoPlayer'
import SegmentList from '../components/SegmentList'
import ControlBar from '../components/ControlBar'
import CompareMode from '../components/CompareMode'
import ProgressHeader from '../components/ProgressHeader'
import BeatInfoCard from '../components/BeatInfoCard'
import { estimateBeatDuration, resegmentSegments, findBeatAt, resolveABPoint } from '../utils/segmentMath'
import { resolveCompareSegment } from '../utils/compare'
import { formatPlayerTime, parsePlayerTime } from '../utils/playerTime'
import {
  playCountVoice,
  playMetronomeBeat,
  stopCountVoice,
  stopMetronome,
  unlockCountVoiceAudio,
  unlockMetronomeAudio,
} from '../audio/countVoiceAudio'
import {
  buildMetronomeMidpoints,
  crossedMetronomeMidpoint,
  shouldPlayMetronomeBoundary,
} from '../audio/metronomeTiming'
import { buildDemoResult, DEMO_VIDEO_URL } from '../demo/sampleLesson'
import PerformanceDiagnosticsPanel from '../perf/PerformanceDiagnosticsPanel'
import MusicSeparation from '../components/MusicSeparation'
import LessonExport from '../components/LessonExport'
import { useStemMusic } from '../stems/useStemMusic'
import { stage0aDiagnostics } from '../perf/performanceDiagnostics'
import type { AnalysisResult, RecomputeMode, Segment } from '../types/api'

// A portal outside the active fullscreen subtree is hidden by the browser.
const playerDialogContainer = () => document.fullscreenElement ??
  (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? document.body
const stopDialogPropagation = (event: { stopPropagation: () => void }) => event.stopPropagation()
const playerDialogPaperProps = {
  onClick: stopDialogPropagation,
  onDoubleClick: stopDialogPropagation,
}

function remapGridIds(previous: Segment[], next: Segment[], ids: number[]) {
  const mapped: number[] = []
  const dropped: number[] = []
  for (const id of ids) {
    const old = previous.find((segment) => segment.index === id)
    const same = old && next.find((segment) =>
      Math.abs(segment.startTime - old.startTime) < 0.001 &&
      Math.abs(segment.endTime - old.endTime) < 0.001)
    if (same) mapped.push(same.index)
    else dropped.push(id)
  }
  return { mapped, dropped }
}

const SHORTCUT_GROUPS = [
  {
    title: '播放与定位',
    rows: [
      ['Space / Enter / K', '播放或暂停'],
      [', / . / ← / →', '前一拍 / 后一拍，保持原播放状态'],
      ['Shift+← / Shift+→', '上一小节 / 下一小节'],
      ['[ / ]', '上一小节 / 下一小节'],
      ['⌘J', '跳到指定时间，保持原播放状态'],
    ],
  },
  {
    title: '速度',
    rows: [
      ['Shift+, / Shift+.', '减速 / 加速 0.05×'],
      ['- / +', '减速 / 加速 0.05×'],
      ['0', '恢复 1×'],
    ],
  },
  {
    title: '循环与 AB',
    rows: [
      ['R', '开启或关闭当前循环'],
      ['1 / 2 / 3 / 4 / 5 / 6', '当前 / 前节 / 后节 / 单节 / 多节 / AB'],
      ['A / B / X', '设置 A / 设置 B / 清除 AB'],
    ],
  },
  {
    title: '画面与学习',
    rows: [
      ['M / Shift+M', '视频镜面 / 拍点镜面'],
      ['C / Shift+C', '开启或关闭口令 / 节拍器'],
      ['D', '标记或取消当前小节“已学会”'],
      ['F / ⌘Enter / Ctrl+⌘F', '进入或退出全屏'],
      ['Esc', '退出全屏，不退出课程'],
      ['双击画面', '进入或退出全屏'],
      ['Shift+双击左侧 / 右侧', '上一拍 / 下一拍并定格'],
      ['?', '打开这张快捷键表'],
    ],
  },
] as const

export default function LessonPage() {
  const { taskId } = useParams<{ taskId: string }>()
  const location = useLocation()
  const navigate = useNavigate()
  const videoId: string =
    (location.state as { videoId?: string } | null)?.videoId ?? taskId ?? ''
  const demoResult = useMemo(
    () =>
      (location.state as { demoResult?: AnalysisResult } | null)?.demoResult ??
      (taskId === 'demo' ? buildDemoResult() : null),
    [location.state, taskId],
  )

  const { videoRef, play, togglePlay, seek, setRate } = useVideoControls()
  const { ready, getCourse, saveCourse, updateProgress, markLearned, saveFailed } = useLocalProgress()

  const [result, setResult] = useState<AnalysisResult | null>(null)
  const lessonKey = JSON.stringify([taskId, videoId])
  const activeLesson = useRef({ key: lessonKey, rhythmBusy: false })
  if (activeLesson.current.key !== lessonKey) activeLesson.current = { key: lessonKey, rhythmBusy: false }
  useEffect(() => () => {
    // An unmounted instance must not publish a late grid into another lesson's store.
    activeLesson.current = { key: activeLesson.current.key, rhythmBusy: false }
  }, [])
  const [loadedLessonKey, setLoadedLessonKey] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [recomputing, setRecomputing] = useState(false)
  const [rhythmUndo, setRhythmUndo] = useState<RhythmUndo>()
  const [lowConfOpen, setLowConfOpen] = useState(false)
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
  const [jumpDialogOpen, setJumpDialogOpen] = useState(false)
  const [jumpTime, setJumpTime] = useState('0:00.000')
  const [jumpTimeError, setJumpTimeError] = useState(false)
  const [firstBeat, setFirstBeat] = useState('0')
  const [snack, setSnack] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const compareDisplayRef = useRef<HTMLDivElement | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [waveformPeaks, setWaveformPeaks] = useState<number[] | null>(null)

  const currentSegment = useLessonStore((s) => s.currentSegment)
  const playbackRate = useLessonStore((s) => s.playbackRate)
  const mirror = useLessonStore((s) => s.mirror)
  const beatMirror = useLessonStore((s) => s.beatMirror)
  const loopEnabled = useLessonStore((s) => s.loopEnabled)
  const voiceEnabled = useLessonStore((s) => s.voiceEnabled)
  const voiceVolume = useLessonStore((s) => s.voiceVolume)
  const metronomeEnabled = useLessonStore((s) => s.metronomeEnabled)
  const metronomeSound = useLessonStore((s) => s.metronomeSound)
  const metronomeRate = useLessonStore((s) => s.metronomeRate)
  const metronomeVolume = useLessonStore((s) => s.metronomeVolume)
  const beatOffset = useLessonStore((s) => s.beatOffset)
  const draftBeatOffset = useLessonStore((s) => s.draftBeatOffset)
  const loopCount = useLessonStore((s) => s.loopCount)
  const practiceSeconds = useLessonStore((s) => s.practiceSeconds)
  const loopMode = useLessonStore((s) => s.loopMode)
  const loopSegmentIds = useLessonStore((s) => s.loopSegmentIds)
  const abLoop = useLessonStore((s) => s.abLoop)
  const setABLoop = useLessonStore((s) => s.setABLoop)
  const setPlaybackRate = useLessonStore((s) => s.setPlaybackRate)
  const setMirror = useLessonStore((s) => s.setMirror)
  const setBeatMirror = useLessonStore((s) => s.setBeatMirror)
  const learnedSegments = useLessonStore((s) => s.learnedSegments)
  const setSegment = useLessonStore((s) => s.setSegment)
  const setLoopEnabled = useLessonStore((s) => s.setLoopEnabled)
  const toggleLoopEnabled = useLessonStore((s) => s.toggleLoopEnabled)
  const setLoopMode = useLessonStore((s) => s.setLoopMode)
  const setVoiceEnabled = useLessonStore((s) => s.setVoiceEnabled)
  const setMetronomeEnabled = useLessonStore((s) => s.setMetronomeEnabled)
  const toggleLoopSegmentId = useLessonStore((s) => s.toggleLoopSegmentId)
  const setLoopSegmentIds = useLessonStore((s) => s.setLoopSegmentIds)
  const addPracticeSeconds = useLessonStore((s) => s.addPracticeSeconds)
  const setLearnedSegments = useLessonStore((s) => s.setLearnedSegments)
  const forceLoopTargetRef = useRef<number | null>(null)
  const wasFocusedLoopActiveRef = useRef(false)
  const didInit = useRef(false)

  const segments = result?.segments ?? []
  const stemMusic = useStemMusic(taskId, Boolean(result) && !demoResult, videoRef, playing)

  // Re-cut the phrase grid so segment boundaries follow the manual beat
  // offset (Bug: "拍点偏移后小节分段不跟随平移"). Every consumer below reads
  // `offsetSegments`, not the raw `segments`, so the list, the active-segment
  // highlight, the loop target, and the seek targets all share the same shifted
  // grid. `beatOffset = 0` then makes the on-screen 1..8 count line up with each
  // phrase — passing the non-zero `beatOffset` here would double-apply the shift
  // (the offset is already baked into `offsetSegments`). `segments` itself is
  // preserved untouched, so resetting the slider to 0 restores the original grid.
  const offsetSegments = useMemo(
    () => resegmentSegments(segments, beatOffset, result?.duration),
    [segments, beatOffset, result?.duration],
  )

  // Pre-roll and tail content belong to the edge phrases but are not extra
  // beats. Derive the beat interval from timestamps, not segment durations, so
  // covering 0..duration cannot distort offset or padding math.
  const beatDuration = useMemo(() => estimateBeatDuration(segments), [segments])
  const metronomeMidpoints = useMemo(
    () => buildMetronomeMidpoints(offsetSegments, beatDuration, result?.duration),
    [offsetSegments, beatDuration, result?.duration],
  )

  // Stage 0A is a read-only observer enabled only by `?perf=1`. Keep its
  // reproducibility snapshot current without feeding any diagnostic state back
  // into the lesson or its transport.
  useEffect(() => {
    if (!stage0aDiagnostics.enabled || !result) return
    stage0aDiagnostics.updateContext({
      testVideo: {
        taskId: taskId ?? '',
        videoIdentity: taskId === 'demo' ? 'demo-fixture' : `task:${taskId ?? ''}`,
        durationSeconds: result.duration,
        sourceUrl: demoResult
          ? DEMO_VIDEO_URL
          : `${apiClient.BASE}/video/${taskId ?? ''}`,
      },
      practice: {
        playbackRate,
        playing,
        comparisonOpen: compareOpen,
        voiceEnabled,
        metronomeEnabled,
        metronomeRate,
        loopEnabled,
        loopMode,
        currentSegment,
      },
      effectiveBeatTimesSeconds: offsetSegments.flatMap((segment) => segment.beats),
    })
    if (!compareOpen) stage0aDiagnostics.setComparisonPhase('closed')
  }, [
    compareOpen,
    currentSegment,
    demoResult,
    loopEnabled,
    loopMode,
    metronomeEnabled,
    metronomeRate,
    offsetSegments,
    playbackRate,
    playing,
    result,
    taskId,
    voiceEnabled,
  ])

  useEffect(() => {
    if (!stage0aDiagnostics.enabled || !result) return
    return stage0aDiagnostics.attachTeacherVideo(videoRef.current)
  }, [result, videoRef])
  const abLoopForEngine =
    loopEnabled && loopMode === 'ab' && abLoop && abLoop.aTime < abLoop.bTime
      ? { ...abLoop, enabled: true }
      : abLoop
        ? { ...abLoop, enabled: false }
        : null
  const { beatIndex, pulse, stepBeat } = useBeatSync(
    videoRef,
    offsetSegments,
    loopEnabled && loopMode !== 'ab',
    draftBeatOffset - beatOffset,
    beatDuration,
    (i) => {
      const state = useLessonStore.getState()
      // The one-beat lead/trail belongs to the selected loop, but it physically
      // sits in the neighbouring segments. Keep the selected target highlighted
      // instead of making the UI bounce 5 -> 4 -> 5 -> 6 on every repetition.
      if (state.loopEnabled && isFocusedLoopMode(state.loopMode)) return
      setSegment(i)
    },
    abLoopForEngine,
    loopCount,
    loopMode === 'ab' ? 'single' : loopMode,
    loopMode === 'multi' ? loopSegmentIds : [],
    // Compare-mode draws this SAME <video> into the recording canvas. Keep the
    // loop engine active so all six loop modes continue while the
    // learner records as many repetitions as they want.
    true,
    forceLoopTargetRef,
  )

  // When a focused loop ends (or the user switches to multi/AB), immediately hand
  // the header/list back to the real playhead segment. This only runs on the
  // transition out of focused looping, so it cannot disturb saved-position resume.
  useEffect(() => {
    const focusedActive = loopEnabled && isFocusedLoopMode(loopMode)
    if (wasFocusedLoopActiveRef.current && !focusedActive) {
      const v = videoRef.current
      if (v) {
        const loc = locateBeat(offsetSegments, v.currentTime, v.currentTime)
        if (loc.activeSegment) setSegment(loc.activeSegment)
      }
    }
    wasFocusedLoopActiveRef.current = focusedActive
  }, [loopEnabled, loopMode, offsetSegments, setSegment, videoRef])

  // Fetch result + hydrate progress from local storage.
  useEffect(() => {
    if (!taskId || !ready) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setRecomputing(false)
    setRhythmUndo(undefined)
    setResult(null)
    setLoadedLessonKey(null)
    didInit.current = false
    forceLoopTargetRef.current = null
    void (async () => {
      try {
        const course = getCourse(videoId)
        const res = demoResult
          ? course?.result?.taskId === demoResult.taskId ? course.result : demoResult
          : await apiClient.getResult(taskId)
        if (cancelled) return
        if (ready) {
          if (course) {
            const p: LessonProgress = course.progress
            useLessonStore.setState({
              currentSegment: p.currentSegment,
              playbackRate: p.playbackRate,
              mirror: p.mirror,
              beatMirror: p.beatMirror,
              loopEnabled: p.loopEnabled,
              loopMode: p.loopMode,
              loopSegmentIds: p.loopSegmentIds,
              loopCount: p.loopCount,
              practiceSeconds: p.practiceSeconds,
              voiceEnabled: p.voiceEnabled,
              voiceVolume: p.voiceVolume ?? 1,
              metronomeEnabled: p.metronomeEnabled ?? false,
              metronomeSound: p.metronomeSound ?? 'click',
              metronomeRate: p.metronomeRate ?? 'normal',
              metronomeVolume: p.metronomeVolume ?? 0.8,
              beatOffset: p.beatOffset ?? 0,
              draftBeatOffset: p.beatOffset ?? 0,
              learnedSegments: p.learnedSegments,
              abLoop: p.abLoop ?? null,
            })
            if (!course.result) await saveCourse(videoId, { ...course, result: res })
          } else {
            // A new course must not inherit the previous course's loop,
            // learned or practice-time state from the global Zustand store.
            await saveCourse(videoId, {
              videoName: res.videoName,
              taskId: res.taskId,
              result: res,
              progress: {
                currentSegment: 1,
                playbackRate: 1,
                mirror: true,
                beatMirror: true,
                loopEnabled: false,
                loopMode: 'single',
                loopSegmentIds: [],
                loopCount: null,
                practiceSeconds: 0,
                voiceEnabled: false,
                voiceVolume: 1,
                metronomeEnabled: false,
                metronomeSound: 'click',
                metronomeRate: 'normal',
                metronomeVolume: 0.8,
                beatOffset: 0,
                learnedSegments: [],
                abLoop: null,
                updatedAt: new Date().toISOString(),
              },
            })
            if (cancelled) return
            useLessonStore.getState().reset()
          }
        }
        if (cancelled) return
        // Publish only after hydration/storage. The result and loading flag
        // must mount the video together so media-dependent effects can attach.
        setResult(res)
        if (course?.rhythmUndo?.revision === (res.rhythm_revision ?? null)) {
          setRhythmUndo(course.rhythmUndo)
        }
        setLoadedLessonKey(lessonKey)
        if (res.beatLowConfidence) setLowConfOpen(true)
      } catch (e) {
        if (!cancelled) setError(extractApiError(e).message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [taskId, videoId, lessonKey, ready, getCourse, saveCourse, demoResult])

  // Track real play/pause state for the control-bar icon. `usePlayPauseSync`
  // re-attaches its `play`/`pause` listeners when `segments` flips from `[]`
  // to the real array — which is the same render that mounts the <video> — so
  // the icon starts tracking the moment the element exists. See the hook for
  // the detailed Bug-C explanation.
  usePlayPauseSync(videoRef, segments, setPlaying)

  // The overview waveform is a small cached peaks file generated from the
  // analysis WAV. Failure is deliberately non-blocking: playback and AB keep
  // working with the neutral placeholder while old/demo lessons remain usable.
  useEffect(() => {
    let cancelled = false
    setWaveformPeaks(null)
    if (!result || !taskId || demoResult) return () => { cancelled = true }
    void apiClient.getWaveform(taskId).then(
      (waveform) => {
        if (!cancelled) setWaveformPeaks(waveform.peaks)
      },
      () => {
        if (!cancelled) setWaveformPeaks(null)
      },
    )
    return () => {
      cancelled = true
    }
  }, [demoResult, result, taskId])

  // Count active lesson time in small durable batches. A short final partial
  // batch may be lost on a hard tab kill, but normal pause/navigation persists.
  useEffect(() => {
    if (!playing) return
    const timer = window.setInterval(() => addPracticeSeconds(5), 5000)
    return () => window.clearInterval(timer)
  }, [playing, addPracticeSeconds])

  // Native media timeline used by the PRD's draggable progress control.
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const syncTime = () => setCurrentTime(video.currentTime)
    const syncDuration = () =>
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
    syncTime()
    syncDuration()
    video.addEventListener('timeupdate', syncTime)
    video.addEventListener('seeked', syncTime)
    video.addEventListener('loadedmetadata', syncDuration)
    video.addEventListener('durationchange', syncDuration)
    return () => {
      video.removeEventListener('timeupdate', syncTime)
      video.removeEventListener('seeked', syncTime)
      video.removeEventListener('loadedmetadata', syncDuration)
      video.removeEventListener('durationchange', syncDuration)
    }
  }, [result, videoRef])

  // Apply playback rate to the element whenever it changes.
  useEffect(() => {
    setRate(playbackRate)
  }, [playbackRate, setRate, result])

  // Resume at the saved segment once on load (waits for metadata to seek).
  useEffect(() => {
    if (!result || !ready || didInit.current) return
    const v = videoRef.current
    if (!v) return
    const seg =
      offsetSegments.find((s) => s.index === currentSegment) ?? offsetSegments[0]
    if (!seg) return
    let cancelled = false
    const doSeek = () => {
      if (cancelled || didInit.current || videoRef.current !== v) return
      // Saved phrase navigation is authoritative just like a list click. A
      // decoded frame may land a microsecond before this exact beat boundary.
      if (isFocusedLoopMode(loopMode) || loopMode === 'multi') {
        forceLoopTargetRef.current = seg.index
      }
      seek(seg.startTime)
      didInit.current = true
    }
    if (v.readyState >= 1) doSeek()
    else v.addEventListener('loadedmetadata', doSeek, { once: true })
    return () => {
      cancelled = true
      v.removeEventListener('loadedmetadata', doSeek)
    }
  }, [result, ready, currentSegment, loopMode, offsetSegments, seek, videoRef])

  // Persist progress on any relevant change (breakpoint resume, P0-9).
  useEffect(() => {
    if (!ready || !videoId || !result || loading || loadedLessonKey !== lessonKey) return
    void updateProgress(videoId, {
      currentSegment,
      playbackRate,
      mirror,
      beatMirror,
      loopEnabled,
      loopMode,
      loopSegmentIds,
      loopCount,
      practiceSeconds,
      voiceEnabled,
      voiceVolume,
      metronomeEnabled,
      metronomeSound,
      metronomeRate,
      metronomeVolume,
      beatOffset,
      learnedSegments,
      abLoop,
    })
  }, [
    ready,
    loading,
    loadedLessonKey,
    lessonKey,
    videoId,
    result,
    currentSegment,
    playbackRate,
    mirror,
    beatMirror,
    loopEnabled,
    loopMode,
    loopSegmentIds,
    loopCount,
    practiceSeconds,
    voiceEnabled,
    voiceVolume,
    metronomeEnabled,
    metronomeSound,
    metronomeRate,
    metronomeVolume,
    beatOffset,
    learnedSegments,
    abLoop,
    updateProgress,
  ])

  // One set of short local 1–8 samples feeds both the learner's speakers and a
  // Web Audio recording bus. That keeps practice, live comparison and the
  // downloaded comparison file on exactly the same count voice.
  useEffect(() => {
    if (voiceEnabled && beatIndex > 0) void playCountVoice(beatIndex, voiceVolume)
    else stopCountVoice()
  }, [beatIndex, voiceEnabled, voiceVolume])

  useEffect(() => {
    if (
      metronomeEnabled &&
      shouldPlayMetronomeBoundary(beatIndex, metronomeRate)
    ) {
      void playMetronomeBeat(beatIndex, metronomeSound, metronomeVolume)
    } else {
      stopMetronome()
    }
  }, [
    beatIndex,
    metronomeEnabled,
    metronomeRate,
    metronomeSound,
    metronomeVolume,
  ])

  // Double-time clicks are fired when the VIDEO crosses a real midpoint, not
  // by a wall-clock timer. This stays aligned through slow motion, pause,
  // seeking and every programmatic loop-back.
  useEffect(() => {
    if (!metronomeEnabled || metronomeRate !== 'double') return
    const video = videoRef.current
    if (!video || metronomeMidpoints.length === 0) return
    let previousTime = video.currentTime
    let frame = 0
    const resetPreviousTime = () => {
      previousTime = video.currentTime
    }
    const tick = () => {
      const nextTime = video.currentTime
      const crossed = crossedMetronomeMidpoint(
        metronomeMidpoints,
        previousTime,
        nextTime,
      )
      if (
        !video.paused &&
        !video.seeking &&
        crossed
      ) {
        // Preserve the pre-diagnostics playback predicate exactly. Resolve the
        // crossed target only for the opt-in Stage 0A timestamp observer.
        const diagnosticTarget = stage0aDiagnostics.enabled
          ? metronomeMidpoints.find(
              (midpoint) => previousTime < midpoint && midpoint <= nextTime,
            )
          : undefined
        void playMetronomeBeat(
          1,
          metronomeSound,
          metronomeVolume,
          false,
          diagnosticTarget,
        )
      }
      previousTime = nextTime
      frame = requestAnimationFrame(tick)
    }
    video.addEventListener('seeked', resetPreviousTime)
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      video.removeEventListener('seeked', resetPreviousTime)
    }
  }, [
    metronomeEnabled,
    metronomeMidpoints,
    metronomeRate,
    metronomeSound,
    metronomeVolume,
    videoRef,
  ])

  useEffect(
    () => () => {
      stopCountVoice()
      stopMetronome()
    },
    [],
  )

  const goToSegment = (index: number) => {
    const seg = offsetSegments.find((s) => s.index === index)
    if (!seg) return
    if (isFocusedLoopMode(loopMode)) {
      // PRD: clicking a segment means "loop this segment" immediately. The
      // imperative target prevents the next animation frame from restoring the
      // previous segment before the media seeked event arrives.
      forceLoopTargetRef.current = index
      setLoopEnabled(true)
    } else if (loopMode === 'multi') {
      // Multi uses the same explicit-navigation channel so a decoded frame a
      // few milliseconds before the bar line cannot anchor the previous block.
      forceLoopTargetRef.current = index
    }
    setSegment(index)
    setRate(playbackRate)
    seek(seg.startTime)
    play()
  }

  const publishRhythmGrid = (
    nextResult: AnalysisResult, nextOffset: number, grid: Segment[],
    nextLearned: number[], nextLoopIds: number[], checkpoint?: RhythmUndo,
  ) => {
    const practice = useLessonStore.getState()
    const time = videoRef.current?.currentTime ?? currentTime
    const currentSegment = locateBeat(grid, time, time).activeSegment || 1
    const ab = practice.abLoop
    // Preserve physical A/B times (including clip edges) and refresh display-only ordinals.
    const abLoop = ab && {
      ...ab,
      aBeat: ab.aBeat === 0 ? 0 : findBeatAt(grid, ab.aTime)?.globalBeat ?? ab.aBeat,
      bBeat: ab.bBeat === 0 ? 0 : findBeatAt(grid, ab.bTime)?.globalBeat ?? ab.bBeat,
    }
    const changes = {
      currentSegment,
      beatOffset: nextOffset,
      learnedSegments: [...new Set(nextLearned)].sort((a, b) => a - b),
      loopSegmentIds: [...new Set(nextLoopIds)].sort((a, b) => a - b),
      loopEnabled: practice.loopEnabled && (practice.loopMode !== 'multi' || nextLoopIds.length > 0),
      abLoop,
    }
    if (practice.loopEnabled && isFocusedLoopMode(practice.loopMode) && practice.loopMode !== 'current') {
      forceLoopTargetRef.current = currentSegment
    }
    useLessonStore.setState({
      ...changes,
      draftBeatOffset: nextOffset === practice.beatOffset ? practice.draftBeatOffset : nextOffset,
    })
    setResult(nextResult)
    setRhythmUndo(checkpoint)
    const course = getCourse(videoId)
    if (course) {
      return saveCourse(videoId, {
        ...course, result: nextResult, rhythmUndo: checkpoint,
        progress: { ...course.progress, ...changes },
      })
    }
  }

  const handleConfirmBeatOffset = (nextOffset: number) => {
    const practice = useLessonStore.getState()
    if (!result || activeLesson.current.rhythmBusy || nextOffset === practice.beatOffset) return
    const grid = resegmentSegments(segments, nextOffset, result.duration)
    if (grid.length === 0) { setSnack('调拍没有生成可练习的小节，已保留原拍点'); return }
    void publishRhythmGrid(result, nextOffset, grid, [], [], {
      kind: 'offset',
      revision: result.rhythm_revision ?? null,
      beatOffset: practice.beatOffset,
      droppedLearned: practice.learnedSegments,
      droppedLoopIds: practice.loopSegmentIds,
    })

    const resetNotes = [
      practice.loopSegmentIds.length ? '多节选择' : '',
      practice.learnedSegments.length ? '旧已学标记' : '',
    ].filter(Boolean)
    setSnack(
      resetNotes.length > 0
        ? `拍子与首尾小节已重算；已清除${resetNotes.join('、')}`
        : '拍子、小节与循环边界已统一重算',
    )
  }

  const lockFocusedLoopToTime = (time: number) => {
    if (!(loopEnabled && isFocusedLoopMode(loopMode))) return
    const loc = locateBeat(offsetSegments, time, time)
    if (!loc.activeSegment) return
    // `current` targets the exact beat under the playhead; its `seeked` event
    // performs that beat-level lock. The section modes use the explicit segment
    // channel so decoded frames just before a boundary cannot select the prior section.
    if (loopMode !== 'current') forceLoopTargetRef.current = loc.activeSegment
    setSegment(loc.activeSegment)
  }

  const handleSeekTime = (time: number) => {
    lockFocusedLoopToTime(time)
    seek(time)
  }

  const handleOpenJumpToTime = () => {
    setJumpTime(formatPlayerTime(videoRef.current?.currentTime ?? currentTime))
    setJumpTimeError(false)
    setJumpDialogOpen(true)
  }

  const handleJumpToTime = () => {
    const time = parsePlayerTime(jumpTime)
    if (time === null) {
      setJumpTimeError(true)
      return
    }
    const mediaDuration = [videoRef.current?.duration, duration, result?.duration]
      .find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
    handleSeekTime(mediaDuration === undefined ? time : Math.min(time, mediaDuration))
    setJumpDialogOpen(false)
  }

  const handleStepBeat = (dir: 1 | -1, behavior?: BeatStepBehavior) => {
    stepBeat(dir, behavior)
    const v = videoRef.current
    if (v) lockFocusedLoopToTime(v.currentTime)
  }

  const handlePrev = () => {
    if (currentSegment > 1) goToSegment(currentSegment - 1)
  }
  const handleNext = () => {
    if (currentSegment < offsetSegments.length) goToSegment(currentSegment + 1)
  }

  const handleAdjustPlaybackRate = (dir: 1 | -1) => {
    const current = useLessonStore.getState().playbackRate
    const next = Math.min(1.5, Math.max(0.25, current + dir * 0.05))
    setPlaybackRate(Math.round(next * 100) / 100)
  }

  const handleToggleVoice = () => {
    const next = !useLessonStore.getState().voiceEnabled
    if (next) void unlockCountVoiceAudio()
    setVoiceEnabled(next)
  }

  const handleToggleMetronome = () => {
    const next = !useLessonStore.getState().metronomeEnabled
    if (next) void unlockMetronomeAudio()
    setMetronomeEnabled(next)
  }

  // ---- Custom A→B loop (beat-anchored) ---------------------------------
  // Keep musical anchors inside the clip, but allow the real media endpoints.
  const handleSetABAt = (which: 'a' | 'b', time: number, moving = false): boolean => {
    const hit = resolveABPoint(offsetSegments, time, duration, which)
    if (!hit) return false
    const prev = useLessonStore.getState().abLoop
    if (moving && (
      !prev || prev.aTime >= prev.bTime ||
      (which === 'a' ? hit.beatTime >= prev.bTime : hit.beatTime <= prev.aTime)
    )) return false
    if (which === 'a') {
      setABLoop({
        enabled: false,
        aTime: hit.beatTime,
        bTime: prev?.bTime ?? hit.beatTime,
        aBeat: hit.globalBeat,
        bBeat: prev?.bBeat ?? hit.globalBeat,
      })
    } else {
      setABLoop({
        enabled: false,
        aTime: prev?.aTime ?? hit.beatTime,
        bTime: hit.beatTime,
        aBeat: prev?.aBeat ?? hit.globalBeat,
        bBeat: hit.globalBeat,
      })
    }
    return true
  }
  const handleSetAB = (which: 'a' | 'b'): boolean => {
    const v = videoRef.current
    return v ? handleSetABAt(which, v.currentTime) : false
  }
  const handleMoveABPoint = (which: 'a' | 'b', time: number) =>
    handleSetABAt(which, time, true)
  const handleClearAB = () => setABLoop(null)

  const handleShortcutSetAB = (which: 'a' | 'b') => {
    if (handleSetAB(which)) setLoopMode('ab')
  }

  const handleMarkLearned = () => {
    const learned = learnedSegments.includes(currentSegment)
    setLearnedSegments(
      learned
        ? learnedSegments.filter((x) => x !== currentSegment)
        : [...learnedSegments, currentSegment].sort((a, b) => a - b),
    )
    void markLearned(videoId, currentSegment, !learned)
  }

  const handleRecompute = async (mode: RecomputeMode, bpm?: number) => {
    const requestedLesson = activeLesson.current
    if (!taskId || !result || requestedLesson.rhythmBusy) return
    const firstBeatTime = mode === 'manual_first_beat' ? Number(firstBeat) : undefined
    if (firstBeatTime !== undefined && (!firstBeat.trim() || !Number.isFinite(firstBeatTime) ||
      firstBeatTime < 0 || firstBeatTime >= (result?.duration ?? 0))) {
      setSnack('第一拍必须在视频开头到结尾之间（不含结尾）')
      return
    }
    requestedLesson.rhythmBusy = true
    setRecomputing(true)
    try {
      const req = { mode, ...(bpm !== undefined ? { bpm } : {}),
        ...(firstBeatTime !== undefined ? { firstBeatTime } : {}),
        rhythm_revision: result.rhythm_revision ?? null }
      const res = demoResult
        ? buildDemoResult(bpm ?? (mode === 'fixed120' ? 120 : result?.bpm ?? 100), firstBeatTime)
        : await apiClient.recompute(taskId, req)
      if (activeLesson.current !== requestedLesson) return
      // Practice controls can change while the backend request is pending.
      const practice = useLessonStore.getState()
      const grid = resegmentSegments(res.segments, practice.beatOffset, res.duration)
      if (grid.length === 0) throw new Error('重算没有生成可练习的小节')
      const oldGrid = resegmentSegments(segments, practice.beatOffset, result.duration)
      const learned = remapGridIds(oldGrid, grid, practice.learnedSegments)
      const selected = remapGridIds(oldGrid, grid, practice.loopSegmentIds)
      setLowConfOpen(false)
      await publishRhythmGrid(res, practice.beatOffset, grid, learned.mapped, selected.mapped, {
        kind: demoResult ? 'demo' : 'server',
        revision: res.rhythm_revision ?? null,
        beatOffset: practice.beatOffset,
        droppedLearned: learned.dropped,
        droppedLoopIds: selected.dropped,
        ...(demoResult ? { previousDemoResult: result } : {}),
      })
      if (activeLesson.current !== requestedLesson) return
      const message = bpm === undefined ? '已重新生成分段' : `已用 BPM ${bpm} 重新生成分段`
      setSnack(learned.dropped.length || selected.dropped.length
        ? `${message}；未沿用边界已变化的已学或多节选择` : message)
    } catch (e) {
      if (activeLesson.current === requestedLesson) {
        setSnack(`重算失败，原拍点仍可练习：${extractApiError(e).message}`)
      }
    } finally {
      requestedLesson.rhythmBusy = false
      if (activeLesson.current === requestedLesson) setRecomputing(false)
    }
  }
  const handleApplyBpm = (bpm: number) => handleRecompute('fixedBpm', bpm)

  const canUndoRhythm = rhythmUndo?.kind !== 'consumed' && Boolean(
    rhythmUndo?.kind === 'offset' || rhythmUndo?.kind === 'demo' ||
    (result?.rhythm_revision && result.can_undo_rhythm),
  )
  const handleUndoRhythm = async () => {
    const requestedLesson = activeLesson.current
    if (!taskId || !result || requestedLesson.rhythmBusy || !canUndoRhythm) return
    requestedLesson.rhythmBusy = true
    setRecomputing(true)
    try {
      const checkpoint = rhythmUndo
      let prior = result
      if (checkpoint?.kind === 'demo') prior = checkpoint.previousDemoResult ?? result
      else if (checkpoint?.kind !== 'offset' && result.rhythm_revision) {
        prior = await apiClient.undoRecompute(taskId, result.rhythm_revision)
      }
      if (activeLesson.current !== requestedLesson) return
      const practice = useLessonStore.getState()
      const nextOffset = checkpoint?.beatOffset ?? practice.beatOffset
      const grid = resegmentSegments(prior.segments, nextOffset, prior.duration)
      if (grid.length === 0) throw new Error('撤销没有恢复可练习的小节')
      const oldGrid = resegmentSegments(segments, practice.beatOffset, result.duration)
      const learned = remapGridIds(oldGrid, grid, practice.learnedSegments).mapped
      const selected = remapGridIds(oldGrid, grid, practice.loopSegmentIds).mapped
      await publishRhythmGrid(prior, nextOffset, grid,
        [...learned, ...(checkpoint?.droppedLearned ?? [])],
        [...selected, ...(checkpoint?.droppedLoopIds ?? [])],
        // Consuming an offset undo must not revive a superseded server undo after reload.
        { kind: 'consumed', revision: prior.rhythm_revision ?? null })
      if (activeLesson.current === requestedLesson) setSnack('已撤销上次调拍')
    } catch (e) {
      if (activeLesson.current === requestedLesson) setSnack(`撤销失败：${extractApiError(e).message}`)
    } finally {
      requestedLesson.rhythmBusy = false
      if (activeLesson.current === requestedLesson) setRecomputing(false)
    }
  }

  if (loading || (!error && loadedLessonKey !== lessonKey)) {
    return (
      <Container sx={{ py: 10, textAlign: 'center' }}>
        <Typography>加载教学中…</Typography>
      </Container>
    )
  }
  if (error) {
    return (
      <Container sx={{ py: 10, textAlign: 'center' }}>
        <Typography color="error">{error}</Typography>
        <Button sx={{ mt: 2 }} onClick={() => navigate('/')}>
          返回上传
        </Button>
      </Container>
    )
  }
  if (!result) return null

  const total = offsetSegments.length
  const videoSrc = demoResult ? DEMO_VIDEO_URL : `${apiClient.BASE}/video/${taskId}`

  return (
    <Box sx={{ minHeight: '100vh', pb: 6 }}>
      <ProgressHeader
        videoName={result.videoName}
        current={currentSegment}
        total={total}
        onBack={() => navigate('/progress')}
      />
      <Container maxWidth="xl">
        {saveFailed && (
          <Typography role="alert" color="error" sx={{ my: 1 }}>
            当前进度未能保存到浏览器；请先不要关闭页面。
          </Typography>
        )}
        {/* Persistent beat-info card: detected BPM + confidence, with a manual
            BPM override that re-derives the 8-beat segments at the typed tempo. */}
        <BeatInfoCard
          bpm={result.bpm}
          confidence={result.confidence}
          loading={recomputing}
          onApplyBpm={handleApplyBpm}
        />
        <Box sx={{ display: 'flex', flexDirection: { xs: 'column', md: 'row' }, gap: 3 }}>
          <Box sx={{ width: { md: 280 }, flexShrink: 0 }}>
            <Typography variant="subtitle2" color="text.secondary" sx={{ mb: 1 }}>
              小节列表（8 拍/节）
            </Typography>
            <SegmentList
              segments={offsetSegments}
              currentSegment={currentSegment}
              learnedSegments={learnedSegments}
              onSelect={goToSegment}
              multiSelect={loopMode === 'multi'}
              selectedLoopIds={loopSegmentIds}
              onToggleLoopId={toggleLoopSegmentId}
              onSelectAll={() =>
                setLoopSegmentIds(offsetSegments.map((segment) => segment.index))
              }
              onClearSelection={() => setLoopSegmentIds([])}
              loopBoundsMode={
                loopMode === 'front' || loopMode === 'back' || loopMode === 'single'
                  ? loopMode
                  : undefined
              }
              beatDuration={beatDuration}
            />
          </Box>
          <Box sx={{ flexGrow: 1 }}>
            {/*
              对照练习 = 原地左右分屏，不再弹窗。
              `VideoPlayer` 始终保持挂载（对照时仅视觉隐藏），这样 `videoRef`
              指向的 <video> 元素在开/关对照时都不会被卸载重建：播放进度、
              倍速、`useBeatSync` / `usePlayPauseSync` 挂在元素上的监听器全部
              原样保留，底部 ControlBar 的每一个按钮都继续驱动同一个老师视频。
              CompareMode 只是把这个元素画进 canvas 左半边而已。
              不用 display:none：Safari 可能节流隐藏视频的解码/帧更新。
              保留一个 1px 媒体 sink，避免对照画面和逐拍 seek 被隐藏策略干扰。
            */}
            <Box
              aria-hidden={compareOpen}
              {...(compareOpen ? { inert: '' } : {})}
              sx={compareOpen ? {
                position: 'fixed',
                top: 0,
                left: 0,
                width: '1px',
                height: '1px',
                overflow: 'hidden',
                opacity: 0.001,
                pointerEvents: 'none',
              } : { display: 'block' }}
            >
              <VideoPlayer
                src={videoSrc}
                mirror={mirror}
                beatMirror={beatMirror}
                videoRef={videoRef}
                fullscreenTargetRef={compareOpen ? compareDisplayRef : undefined}
                shortcutsEnabled={!shortcutHelpOpen && !lowConfOpen && !jumpDialogOpen}
                beatIndex={beatIndex}
                pulse={pulse}
                onTogglePlay={togglePlay}
                stepBeat={handleStepBeat}
                onPrevSegment={handlePrev}
                onNextSegment={handleNext}
                onAdjustPlaybackRate={handleAdjustPlaybackRate}
                onResetPlaybackRate={() => setPlaybackRate(1)}
                onToggleLoop={toggleLoopEnabled}
                onSelectLoopMode={setLoopMode}
                onSetA={() => handleShortcutSetAB('a')}
                onSetB={() => handleShortcutSetAB('b')}
                onClearAB={handleClearAB}
                onToggleMirror={() => setMirror(!useLessonStore.getState().mirror)}
                onToggleBeatMirror={() =>
                  setBeatMirror(!useLessonStore.getState().beatMirror)
                }
                onToggleVoice={handleToggleVoice}
                onToggleMetronome={handleToggleMetronome}
                onToggleLearned={handleMarkLearned}
                onShowShortcuts={() => setShortcutHelpOpen(true)}
                onJumpToTime={handleOpenJumpToTime}
                // The overlay dots are 0-based; `Segment.index` (and therefore
                // `goToSegment`) is 1-based, so convert here. `total` makes the
                // dot count equal the number of selectable sections.
                total={offsetSegments.length}
                currentSegment={currentSegment}
                onDotClick={(i) => goToSegment(i + 1)}
              />
            </Box>
            {compareOpen && (
              <CompareMode
                open={compareOpen}
                displayRef={compareDisplayRef}
                onClose={() => setCompareOpen(false)}
                teacherVideoRef={videoRef}
                src={videoSrc}
                segment={resolveCompareSegment(offsetSegments, currentSegment)}
                segmentIndex={currentSegment}
                onBeforeTeacherSeek={(target) => {
                  // Recording seeks are explicit navigation, just like a list
                  // click. Keep the selected phrase authoritative when the
                  // browser decodes a frame just before its exact boundary.
                  forceLoopTargetRef.current = target.index
                }}
                mirror={mirror}
                beatIndex={beatIndex}
                pulse={pulse}
                beatMirror={beatMirror}
                voiceEnabled={voiceEnabled}
                voiceVolume={voiceVolume}
                videoName={result.videoName}
                protectStemJobs={stemMusic.job.enabled}
                onRecordingStateChange={stemMusic.setRecordingBusy}
                practiceAudioError={stemMusic.audioError}
              />
            )}
            <ControlBar
              playing={playing}
              canPrev={currentSegment > 1}
              canNext={currentSegment < total}
              currentSegment={currentSegment}
              currentTime={currentTime}
              duration={duration}
              waveformPeaks={waveformPeaks}
              onSeekTime={handleSeekTime}
              onTogglePlay={togglePlay}
              onPrev={handlePrev}
              onNext={handleNext}
              onStepBeat={(dir) => handleStepBeat(dir, 'preserve')}
              onMarkLearned={handleMarkLearned}
              learned={learnedSegments.includes(currentSegment)}
              segments={offsetSegments}
              onSetA={() => handleSetAB('a')}
              onSetB={() => handleSetAB('b')}
              onMoveABPoint={handleMoveABPoint}
              onClearAB={handleClearAB}
              onCompare={() => setCompareOpen((o) => !o)}
              comparing={compareOpen}
              onConfirmBeatOffset={handleConfirmBeatOffset}
              onUndoRhythm={canUndoRhythm ? () => { void handleUndoRhythm() } : undefined}
              rhythmBusy={recomputing}
              onShowShortcuts={() => setShortcutHelpOpen(true)}
            />
            {!demoResult && <MusicSeparation music={stemMusic} />}
            {!demoResult && taskId && <LessonExport
              key={taskId}
              taskId={taskId}
              videoName={result.videoName}
              videoSrc={videoSrc}
              segments={offsetSegments}
              mirror={mirror}
              beatMirror={beatMirror}
              playbackRate={playbackRate}
              metronomeEnabled={metronomeEnabled}
              metronome={{
                sound: metronomeSound,
                rate: metronomeRate,
                volume: metronomeVolume,
                ...(metronomeRate === 'double' ? { midpoints: metronomeMidpoints } : {}),
              }}
              voiceEnabled={voiceEnabled}
              voiceVolume={voiceVolume}
              music={stemMusic}
            />}
          </Box>
        </Box>
      </Container>

      <Dialog open={lowConfOpen} onClose={() => setLowConfOpen(false)} container={playerDialogContainer} PaperProps={playerDialogPaperProps}>
        <DialogTitle>节拍置信度较低</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 2 }}>
            自动检测的节拍可能不准，请选择一种方式重新生成 8 拍分段：
          </Typography>
          <TextField
            fullWidth
            size="small"
            label="手动第一拍时间（秒）"
            type="number"
            value={firstBeat}
            onChange={(e) => setFirstBeat(e.target.value)}
            sx={{ mb: 1 }}
          />
          <Typography variant="caption" color="text.secondary">
            仅在「手动标第一拍」时使用。
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button disabled={recomputing} onClick={() => handleRecompute('auto')}>自动重算</Button>
          <Button disabled={recomputing} onClick={() => handleRecompute('fixed120')}>固定 120 BPM</Button>
          <Button disabled={recomputing} variant="contained" onClick={() => handleRecompute('manual_first_beat')}>
            手动标第一拍
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={shortcutHelpOpen}
        onClose={() => setShortcutHelpOpen(false)}
        container={playerDialogContainer}
        PaperProps={playerDialogPaperProps}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>扒舞快捷键</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            页面内可直接使用快捷键，无需先点击播放器。输入框、菜单和弹窗内不触发练舞快捷键，浏览器组合键仍保留。
          </Typography>
          {SHORTCUT_GROUPS.map((group) => (
            <Box key={group.title} sx={{ mb: 2 }}>
              <Typography variant="subtitle2" sx={{ mb: 0.75 }}>
                {group.title}
              </Typography>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: '1fr', sm: '190px 1fr' },
                  columnGap: 2,
                  rowGap: 0.75,
                }}
              >
                {group.rows.map(([keys, action]) => (
                  <Box key={keys} sx={{ display: 'contents' }}>
                    <Typography
                      component="kbd"
                      variant="body2"
                      sx={{ fontFamily: 'monospace', fontWeight: 700 }}
                    >
                      {keys}
                    </Typography>
                    <Typography variant="body2">{action}</Typography>
                  </Box>
                ))}
              </Box>
            </Box>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShortcutHelpOpen(false)}>知道了</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={jumpDialogOpen} onClose={() => setJumpDialogOpen(false)} container={playerDialogContainer} PaperProps={playerDialogPaperProps} fullWidth maxWidth="xs">
        <Box component="form" onSubmit={(event) => { event.preventDefault(); handleJumpToTime() }}>
          <DialogTitle>跳到时间</DialogTitle>
          <DialogContent>
            <TextField
              autoFocus
              fullWidth
              margin="dense"
              label="播放位置"
              value={jumpTime}
              error={jumpTimeError}
              helperText={jumpTimeError ? '请输入有效时间，例如 83.4 或 01:23.400' : '秒数、分:秒 或 时:分:秒；保持当前播放或暂停状态'}
              onChange={(event) => { setJumpTime(event.target.value); setJumpTimeError(false) }}
              onFocus={(event) => event.target.select()}
              inputProps={{ inputMode: 'decimal' }}
            />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setJumpDialogOpen(false)}>取消</Button>
            <Button type="submit" variant="contained">跳转</Button>
          </DialogActions>
        </Box>
      </Dialog>

      <Snackbar
        open={!!snack}
        autoHideDuration={2500}
        onClose={() => setSnack(null)}
        message={snack ?? ''}
      />
      {stage0aDiagnostics.enabled && <PerformanceDiagnosticsPanel />}
    </Box>
  )
}
