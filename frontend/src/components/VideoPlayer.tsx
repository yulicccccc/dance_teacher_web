import { Box, IconButton, type SxProps, type Theme } from '@mui/material'
import FullscreenIcon from '@mui/icons-material/Fullscreen'
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit'
import { useEffect, useRef, useState, type RefObject } from 'react'
import BeatOverlay from './BeatOverlay'
import type { LoopMode } from '../store/lessonStore'
import type { BeatStepBehavior } from '../hooks/useBeatSync'
import { dispatchPlayerShortcut, type PlayerShortcutActions } from '../utils/playerShortcuts'
import { hasPlayerFullscreen, togglePlayerFullscreen } from '../utils/fullscreen'

interface Props {
  src: string
  mirror: boolean
  beatMirror: boolean
  videoRef: RefObject<HTMLVideoElement>
  beatIndex: number
  pulse: boolean
  /** Single-click / keyboard playback toggle supplied by the page controller. */
  onTogglePlay?: () => void
  /** Seek to the adjacent beat; keyboard preserves state, Shift+double-click freezes. */
  stepBeat?: (dir: 1 | -1, behavior?: BeatStepBehavior) => void
  onPrevSegment?: () => void
  onNextSegment?: () => void
  onAdjustPlaybackRate?: (dir: 1 | -1) => void
  onResetPlaybackRate?: () => void
  onToggleLoop?: () => void
  onSelectLoopMode?: (mode: LoopMode) => void
  onSetA?: () => void
  onSetB?: () => void
  onClearAB?: () => void
  onToggleMirror?: () => void
  onToggleBeatMirror?: () => void
  onToggleVoice?: () => void
  onToggleMetronome?: () => void
  onToggleLearned?: () => void
  onShowShortcuts?: () => void
  onJumpToTime?: () => void
  shortcutsEnabled?: boolean
  /** When comparing, fullscreen the visible comparison display, not this hidden video. */
  fullscreenTargetRef?: RefObject<HTMLDivElement>
  /** Beat dot click-through from the overlay (0-based dot index). When the
   *  overlay is used as a *segment* selector the parent passes `total` equal to
   *  the segment count so the dot count matches the selectable sections. */
  onDotClick?: (segmentIndex: number) => void
  /** Number of overlay dots. Defaults to 8 (a single phrase's beat count); the
   *  parent passes the segment count when the dots act as a section selector. */
  total?: number
  currentSegment?: number
}

/**
 * Wraps the native <video> with the mirror transform (simulated dance-studio
 * mirror, default on) and the beat overlay. All real-time sync is driven by
 * `useBeatSync` reading `videoRef`.
 *
 * A fullscreen button is overlaid on the container (top-right). We fullscreen
 * the *wrapper* element — not the inner <video> — so the mirror transform and
 * the beat overlay scale together with the video; `requestFullscreen` only
 * enlarges the container and leaves the inner layout untouched.
 */
export default function VideoPlayer({
  src,
  mirror,
  beatMirror,
  videoRef,
  beatIndex,
  pulse,
  onTogglePlay,
  stepBeat,
  onPrevSegment,
  onNextSegment,
  onAdjustPlaybackRate,
  onResetPlaybackRate,
  onToggleLoop,
  onSelectLoopMode,
  onSetA,
  onSetB,
  onClearAB,
  onToggleMirror,
  onToggleBeatMirror,
  onToggleVoice,
  onToggleMetronome,
  onToggleLearned,
  onShowShortcuts,
  onJumpToTime,
  shortcutsEnabled = true,
  fullscreenTargetRef,
  onDotClick,
  total,
  currentSegment,
}: Props) {
  const mirrorSx: SxProps<Theme> = mirror
    ? { transform: 'scaleX(-1)' }
    : { transform: 'none' }
  // Container ref for the Fullscreen API.
  const containerRef = useRef<HTMLDivElement | null>(null)
  const singleClickTimerRef = useRef<number | null>(null)
  const shortcutsRef = useRef<PlayerShortcutActions>({})
  const [isFullscreen, setIsFullscreen] = useState(false)

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => dispatchPlayerShortcut(event, shortcutsRef.current)
    document.addEventListener('keydown', onShortcut)
    return () => document.removeEventListener('keydown', onShortcut)
  }, [])

  useEffect(() => {
    const video = videoRef.current as
      | (HTMLVideoElement & { webkitDisplayingFullscreen?: boolean })
      | null
    const webkitDocument = document as Document & {
      webkitFullscreenElement?: Element | null
    }
    const onChange = () => {
      setIsFullscreen(
        document.fullscreenElement === (fullscreenTargetRef?.current ?? containerRef.current) ||
          webkitDocument.webkitFullscreenElement === (fullscreenTargetRef?.current ?? containerRef.current) ||
          video?.webkitDisplayingFullscreen === true,
      )
    }
    document.addEventListener('fullscreenchange', onChange)
    document.addEventListener('webkitfullscreenchange', onChange)
    video?.addEventListener('webkitbeginfullscreen', onChange)
    video?.addEventListener('webkitendfullscreen', onChange)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      document.removeEventListener('webkitfullscreenchange', onChange)
      video?.removeEventListener('webkitbeginfullscreen', onChange)
      video?.removeEventListener('webkitendfullscreen', onChange)
      if (singleClickTimerRef.current !== null) {
        window.clearTimeout(singleClickTimerRef.current)
      }
    }
  }, [videoRef, fullscreenTargetRef])

  const cancelPendingSingleClick = () => {
    if (singleClickTimerRef.current === null) return
    window.clearTimeout(singleClickTimerRef.current)
    singleClickTimerRef.current = null
  }

  const schedulePlaybackToggle = () => {
    if (!onTogglePlay) return
    cancelPendingSingleClick()
    // Wait briefly so a double-click can claim the gesture without producing
    // two transient play/pause toggles first.
    singleClickTimerRef.current = window.setTimeout(() => {
      singleClickTimerRef.current = null
      onTogglePlay()
    }, 220)
  }

  const toggleFullscreen = () => {
    togglePlayerFullscreen(fullscreenTargetRef?.current ?? containerRef.current,
      fullscreenTargetRef ? null : videoRef.current)
  }

  shortcutsRef.current = {
    enabled: shortcutsEnabled,
    beforeAction: cancelPendingSingleClick,
    onTogglePlay, stepBeat, onPrevSegment, onNextSegment,
    onAdjustPlaybackRate, onResetPlaybackRate, onToggleLoop, onSelectLoopMode,
    onSetA, onSetB, onClearAB, onToggleMirror, onToggleBeatMirror,
    onToggleVoice, onToggleMetronome, onToggleLearned, onShowShortcuts, onJumpToTime,
    onFullscreen: toggleFullscreen,
    onExitFullscreen: hasPlayerFullscreen(videoRef.current) ? () => {
      // Escape may already have exited native fullscreen before this key event.
      // Never turn that exit into a fresh fullscreen request via a stale render.
      if (hasPlayerFullscreen(videoRef.current)) toggleFullscreen()
    } : undefined,
  }

  return (
    <Box
      ref={containerRef}
      className="relative w-full aspect-video bg-black rounded-xl overflow-hidden"
      role="region"
      tabIndex={0}
      aria-label="视频播放区：单击播放或暂停；双击任意位置全屏；Shift加双击左侧上一拍、右侧下一拍定格；按问号查看全部快捷键"
      title="单击播放/暂停 · 双击全屏 · Shift+双击左右逐拍定格 · 按 ? 查看全部快捷键"
      onClick={schedulePlaybackToggle}
      onDoubleClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        cancelPendingSingleClick()
        const el = containerRef.current
        if (!el) return
        const rect = el.getBoundingClientRect()
        const relativeX = e.clientX - rect.left
        if (e.shiftKey && relativeX < rect.width / 3) stepBeat?.(-1)
        else if (e.shiftKey && relativeX > (rect.width * 2) / 3) stepBeat?.(1)
        else toggleFullscreen()
      }}
      sx={{ cursor: 'pointer', touchAction: 'manipulation', userSelect: 'none' }}
    >
      <Box className="w-full h-full" sx={mirrorSx}>
        <video ref={videoRef} src={src} className="w-full h-full object-contain" playsInline />
      </Box>
      <BeatOverlay
        beatIndex={beatIndex}
        pulse={pulse}
        mirror={beatMirror}
        total={total}
        currentSegment={currentSegment}
        onDotClick={onDotClick}
      />
      <IconButton
        onClick={(e) => {
          e.stopPropagation()
          cancelPendingSingleClick()
          toggleFullscreen()
        }}
        // Swallow double-clicks so rapidly toggling fullscreen does not bubble
        // to the container and trigger a beat jump.
        onDoubleClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
        }}
        aria-label={isFullscreen ? '退出全屏' : '全屏'}
        sx={{
          position: 'absolute',
          top: 8,
          right: 8,
          color: 'common.white',
          backgroundColor: 'rgba(0,0,0,0.35)',
          '&:hover': { backgroundColor: 'rgba(0,0,0,0.55)' },
        }}
      >
        {isFullscreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
      </IconButton>
    </Box>
  )
}
