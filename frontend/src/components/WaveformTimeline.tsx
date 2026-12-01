import { useId, useMemo, useRef, useState } from 'react'
import { Box, Button, Stack, Typography } from '@mui/material'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import ReplayIcon from '@mui/icons-material/Replay'
import type { ABLoop, Segment } from '../types/api'
import { formatDuration } from '../utils/format'

const VIEWBOX_WIDTH = 1000
const VIEWBOX_HEIGHT = 100

const PLACEHOLDER_PEAKS = Array.from({ length: 128 }, (_, index) => {
  const pulse = Math.abs(Math.sin(index * 0.43))
  const phrase = 0.7 + 0.3 * Math.abs(Math.sin(index * 0.075))
  return 0.16 + pulse * phrase * 0.36
})

interface Props {
  currentTime: number
  duration: number
  peaks?: number[] | null
  segments: Segment[]
  abLoop: ABLoop | null
  abActive: boolean
  onSeekTime: (time: number) => void
  onSetA: () => void
  onSetB: () => void
  onMoveABPoint: (which: 'a' | 'b', time: number) => void
  onToggleAB: () => void
  onClearAB: () => void
}

type Interaction = 'seek-pending' | 'seek' | 'a' | 'b'

const TOUCH_SCRUB_THRESHOLD = 8
const MARKER_DRAG_THRESHOLD = 3
const B_END_SNAP_PX = 12

interface MarkerDrag {
  which: 'a' | 'b'
  startClientX: number
  startTime: number
}

export function clampTimelineTime(value: number, duration: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(duration) || duration <= 0) return 0
  return Math.min(duration, Math.max(0, value))
}

export function timeFromClientX(
  clientX: number,
  left: number,
  width: number,
  duration: number,
): number {
  if (!Number.isFinite(width) || width <= 0) return 0
  return clampTimelineTime(((clientX - left) / width) * duration, duration)
}

export function timelinePercent(time: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0
  return (clampTimelineTime(time, duration) / duration) * 100
}

export function waveformPath(peaks: number[]): string {
  if (peaks.length === 0) return ''
  const values = peaks.map((peak) =>
    Number.isFinite(peak) ? Math.min(1, Math.max(0.025, peak)) : 0.025,
  )
  const denominator = Math.max(1, values.length - 1)
  const upper = values.map((peak, index) => {
    const x = (index / denominator) * VIEWBOX_WIDTH
    const y = VIEWBOX_HEIGHT / 2 - peak * 44
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })
  const lower = values
    .map((peak, index) => {
      const x = (index / denominator) * VIEWBOX_WIDTH
      const y = VIEWBOX_HEIGHT / 2 + peak * 44
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .reverse()
  return `M ${upper[0]} L ${upper.slice(1).join(' L ')} L ${lower.join(' L ')} Z`
}

function preciseTime(time: number): string {
  const safe = Math.max(0, Number.isFinite(time) ? time : 0)
  const centiseconds = Math.floor((safe % 1) * 100)
  return `${formatDuration(safe)}.${String(centiseconds).padStart(2, '0')}`
}

export default function WaveformTimeline({
  currentTime,
  duration,
  peaks,
  segments,
  abLoop,
  abActive,
  onSeekTime,
  onSetA,
  onSetB,
  onMoveABPoint,
  onToggleAB,
  onClearAB,
}: Props) {
  const trackRef = useRef<HTMLDivElement>(null)
  const interactionRef = useRef<Interaction | null>(null)
  const pointerIdRef = useRef<number | null>(null)
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  const markerDragRef = useRef<MarkerDrag | null>(null)
  const [markerDraft, setMarkerDraft] = useState<{ which: 'a' | 'b'; time: number } | null>(null)
  const clipId = `waveform-progress-${useId().replace(/:/g, '')}`
  const displayPeaks = peaks && peaks.length > 0 ? peaks : PLACEHOLDER_PEAKS
  const path = useMemo(() => waveformPath(displayPeaks), [displayPeaks])
  const playheadPercent = timelinePercent(currentTime, duration)
  const validAB = abLoop != null && abLoop.aTime < abLoop.bTime
  const displayATime = markerDraft?.which === 'a' ? markerDraft.time : abLoop?.aTime
  const displayBTime = markerDraft?.which === 'b' ? markerDraft.time : abLoop?.bTime
  const aPercent = displayATime == null ? 0 : timelinePercent(displayATime, duration)
  const bPercent = displayBTime == null ? 0 : timelinePercent(displayBTime, duration)
  const segmentStride = Math.max(1, Math.ceil(segments.length / 80))

  const eventTime = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect) return 0
    return timeFromClientX(clientX, rect.left, rect.width, duration)
  }

  const markerTime = (clientX: number) => {
    const drag = markerDragRef.current
    const rect = trackRef.current?.getBoundingClientRect()
    if (!drag || !rect || rect.width <= 0) return drag?.startTime ?? 0
    const delta = ((clientX - drag.startClientX) / rect.width) * duration
    // A rounded, bordered track can look finished before the pointer reaches
    // its exact right edge. Send the physical duration from this end zone.
    const nearRightEdge = clientX >= rect.left + rect.width - Math.min(B_END_SNAP_PX, rect.width * 0.05)
    const candidate = drag.which === 'a' && clientX <= rect.left ? 0
      : drag.which === 'b' && nearRightEdge ? duration
        : clampTimelineTime(drag.startTime + delta, duration)
    if (!abLoop || !validAB) return candidate
    const gap = Math.max(0.001, duration / 1_000_000)
    return drag.which === 'a'
      ? Math.min(candidate, abLoop.bTime - gap)
      : Math.max(candidate, abLoop.aTime + gap)
  }

  const applyPointer = (clientX: number) => {
    const interaction = interactionRef.current
    if (!interaction) return
    const time = eventTime(clientX)
    if (interaction === 'seek') onSeekTime(time)
    else if (interaction === 'a' || interaction === 'b') {
      setMarkerDraft({ which: interaction, time: markerTime(clientX) })
    }
  }

  const capturePointer = (pointerId: number) => {
    pointerIdRef.current = pointerId
    trackRef.current?.setPointerCapture?.(pointerId)
  }

  const releasePointer = () => {
    const pointerId = pointerIdRef.current
    if (pointerId != null && trackRef.current?.hasPointerCapture?.(pointerId)) {
      trackRef.current.releasePointerCapture(pointerId)
    }
    pointerIdRef.current = null
    interactionRef.current = null
    touchStartRef.current = null
    markerDragRef.current = null
    setMarkerDraft(null)
  }

  const beginSeek = (event: React.PointerEvent<HTMLDivElement>) => {
    if (duration <= 0 || event.isPrimary === false) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (event.pointerType === 'touch') {
      interactionRef.current = 'seek-pending'
      touchStartRef.current = { x: event.clientX, y: event.clientY }
    } else {
      interactionRef.current = 'seek'
    }
    capturePointer(event.pointerId)
    if (interactionRef.current === 'seek') applyPointer(event.clientX)
  }

  const beginMarkerDrag = (
    which: 'a' | 'b',
    event: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (duration <= 0 || event.isPrimary === false) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.stopPropagation()
    interactionRef.current = which
    const startTime = which === 'a' ? abLoop?.aTime : abLoop?.bTime
    if (startTime == null) return
    markerDragRef.current = { which, startClientX: event.clientX, startTime }
    capturePointer(event.pointerId)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== pointerIdRef.current) return
    if (interactionRef.current === 'seek-pending') {
      const start = touchStartRef.current
      if (!start) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      if (Math.abs(dy) >= TOUCH_SCRUB_THRESHOLD && Math.abs(dy) > Math.abs(dx)) {
        releasePointer()
        return
      }
      if (Math.abs(dx) < TOUCH_SCRUB_THRESHOLD || Math.abs(dx) <= Math.abs(dy)) return
      interactionRef.current = 'seek'
    }
    applyPointer(event.clientX)
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== pointerIdRef.current) return
    const interaction = interactionRef.current
    if (interaction === 'seek-pending') onSeekTime(eventTime(event.clientX))
    else if (interaction === 'seek') applyPointer(event.clientX)
    else if (interaction === 'a' || interaction === 'b') {
      const drag = markerDragRef.current
      if (drag) {
        const dx = event.clientX - drag.startClientX
        const time = markerTime(event.clientX)
        const shortDragToEnd = interaction === 'b' && dx >= 1 &&
          drag.startTime < duration && time === duration
        if (Math.abs(dx) >= MARKER_DRAG_THRESHOLD || shortDragToEnd) {
          onMoveABPoint(interaction, time)
        }
      }
    }
    releasePointer()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(0.1, duration / 100)
    let next: number | null = null
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = currentTime - step
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = currentTime + step
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = duration
    if (next == null) return
    event.preventDefault()
    onSeekTime(clampTimelineTime(next, duration))
  }

  const marker = (which: 'a' | 'b', time: number, percent: number) => (
    <Box
      component="button"
      type="button"
      data-testid={`ab-marker-${which}`}
      data-handle-lane={which === 'a' ? 'top' : 'bottom'}
      data-time-percent={percent}
      aria-label={`拖动 ${which.toUpperCase()} 点，当前 ${preciseTime(time)}`}
      onPointerDown={(event) => beginMarkerDrag(which, event)}
      onKeyDown={(event) => event.stopPropagation()}
      sx={{
        position: 'absolute',
        zIndex: 5,
        top: which === 'a' ? 0 : '50%',
        bottom: which === 'a' ? '50%' : 0,
        left: `${percent}%`,
        width: 44,
        minWidth: 44,
        p: 0,
        border: 0,
        bgcolor: 'transparent',
        color: which === 'a' ? '#0288d1' : '#ef5350',
        transform: 'translateX(-22px)',
        cursor: 'ew-resize',
        touchAction: 'none',
        '&::before': {
          content: '""',
          position: 'absolute',
          top: which === 'a' ? 0 : undefined,
          bottom: which === 'b' ? 0 : undefined,
          height: '200%',
          pointerEvents: 'none',
          left: '50%',
          width: 3,
          bgcolor: 'currentColor',
          boxShadow: '0 0 0 1px rgba(255,255,255,.75)',
        },
        '&:focus-visible': { outline: '3px solid', outlineColor: 'primary.light' },
      }}
    >
      <Box
        component="span"
        sx={{
          position: 'absolute',
          top: which === 'a' ? 3 : undefined,
          bottom: which === 'b' ? 3 : undefined,
          left: '50%',
          transform: 'translateX(-50%)',
          minWidth: 24,
          height: 24,
          px: 0.5,
          borderRadius: 1,
          bgcolor: which === 'a' ? '#0288d1' : '#c62828',
          color: 'white',
          fontWeight: 800,
          lineHeight: '24px',
          fontSize: 13,
        }}
      >
        {which.toUpperCase()}
      </Box>
    </Box>
  )

  return (
    <Box sx={{ width: '100%' }}>
      <Box
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="视频播放进度波形"
        aria-valuemin={0}
        aria-valuemax={Math.max(0, duration)}
        aria-valuenow={clampTimelineTime(currentTime, duration)}
        aria-valuetext={`${preciseTime(currentTime)} / ${preciseTime(duration)}`}
        data-waveform-source={peaks && peaks.length > 0 ? 'audio' : 'placeholder'}
        onPointerDown={beginSeek}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={releasePointer}
        onKeyDown={handleKeyDown}
        sx={{
          position: 'relative',
          height: { xs: 76, sm: 88 },
          overflow: 'hidden',
          borderRadius: 1.5,
          bgcolor: '#edf2f7',
          border: '1px solid',
          borderColor: 'divider',
          cursor: duration > 0 ? 'pointer' : 'default',
          touchAction: 'pan-y',
          userSelect: 'none',
          '&:focus-visible': { outline: '3px solid', outlineColor: 'primary.light' },
        }}
      >
        <svg
          width="100%"
          height="100%"
          viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
          preserveAspectRatio="none"
          aria-hidden="true"
          style={{ display: 'block' }}
        >
          <defs>
            <clipPath id={clipId}>
              <rect x="0" y="0" width={(playheadPercent / 100) * VIEWBOX_WIDTH} height={VIEWBOX_HEIGHT} />
            </clipPath>
          </defs>
          <path d={path} fill="#718096" opacity="0.82" />
          <path d={path} fill="#1e88e5" clipPath={`url(#${clipId})`} />
        </svg>

        {segments
          .filter((_, index) => index % segmentStride === 0)
          .map((segment) => (
            <Box
              key={segment.index}
              aria-hidden="true"
              sx={{
                position: 'absolute',
                left: `${timelinePercent(segment.startTime, duration)}%`,
                bottom: 0,
                width: 1,
                height: 12,
                bgcolor: 'rgba(26,32,44,.28)',
                pointerEvents: 'none',
              }}
            />
          ))}

        {validAB && displayATime != null && displayBTime != null && (
          <Box
            data-testid="ab-selection"
            data-start-percent={aPercent}
            data-end-percent={bPercent}
            aria-hidden="true"
            sx={{
              position: 'absolute',
              zIndex: 2,
              top: 0,
              bottom: 0,
              left: `${aPercent}%`,
              width: `${bPercent - aPercent}%`,
              bgcolor: 'rgba(3,169,244,.22)',
              borderTop: '2px solid rgba(3,169,244,.7)',
              borderBottom: '2px solid rgba(3,169,244,.7)',
              pointerEvents: 'none',
            }}
          />
        )}

        <Box
          aria-hidden="true"
          sx={{
            position: 'absolute',
            zIndex: 4,
            top: 0,
            bottom: 0,
            left: `${playheadPercent}%`,
            width: 2,
            bgcolor: '#d32f2f',
            boxShadow: '0 0 0 1px rgba(255,255,255,.75)',
            pointerEvents: 'none',
          }}
        />

        {abLoop && validAB && displayATime != null && marker('a', displayATime, aPercent)}
        {abLoop && validAB && displayBTime != null && marker('b', displayBTime, bPercent)}
        {abLoop && !validAB && (
          <Box
            data-testid="ab-marker-draft"
            aria-label={`AB 起点尚未完成，当前 ${preciseTime(abLoop.aTime)}`}
            sx={{
              position: 'absolute',
              zIndex: 5,
              top: 3,
              left: `${aPercent}%`,
              transform: 'translateX(-50%)',
              px: 1,
              height: 24,
              borderRadius: 1,
              bgcolor: '#0288d1',
              color: 'white',
              fontSize: 12,
              fontWeight: 800,
              lineHeight: '24px',
              pointerEvents: 'none',
            }}
          >
            A/B
          </Box>
        )}
      </Box>

      <Stack direction="row" justifyContent="space-between" sx={{ mt: 0.5, px: 0.25 }}>
        <Typography variant="caption" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {preciseTime(currentTime)}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {peaks && peaks.length > 0 ? '音频波形' : '波形预览'}
        </Typography>
        <Typography variant="caption" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {preciseTime(duration)}
        </Typography>
      </Stack>

      <Stack
        direction="row"
        sx={{
          mt: 0.75,
          width: '100%',
          '& > button': { flex: 1, minWidth: 0, minHeight: 44, borderRadius: 0 },
          '& > button:first-of-type': { borderRadius: '8px 0 0 8px' },
          '& > button:last-of-type': { borderRadius: '0 8px 8px 0' },
        }}
      >
        <Button
          variant="outlined"
          color="inherit"
          startIcon={<DeleteOutlineIcon />}
          disabled={!abLoop}
          onClick={onClearAB}
          aria-label="清除 AB 范围"
        >
          清除
        </Button>
        <Button variant="outlined" onClick={onSetA} aria-label="把当前播放位置设为 A 点">
          设 A
        </Button>
        <Button
          variant={abActive ? 'contained' : 'outlined'}
          startIcon={<ReplayIcon />}
          disabled={!validAB}
          onClick={onToggleAB}
          aria-pressed={abActive}
          aria-label={abActive ? '关闭 AB 循环' : '开启 AB 循环'}
        >
          A↔B
        </Button>
        <Button variant="outlined" onClick={onSetB} aria-label="把当前播放位置设为 B 点">
          设 B
        </Button>
      </Stack>

      <Typography
        variant="caption"
        color={validAB ? 'text.secondary' : abLoop ? 'warning.main' : 'text.secondary'}
        sx={{ display: 'block', mt: 0.5, minHeight: '1.25em', textAlign: 'center' }}
      >
        {validAB
          ? `A ${preciseTime(abLoop.aTime)} － B ${preciseTime(abLoop.bTime)} · 可拖动 A/B 边界`
          : abLoop
            ? '已放下一个边界，请移动播放头再设置另一端'
            : '拖动波形定位；设置 A、B 后即可循环'}
      </Typography>
    </Box>
  )
}
