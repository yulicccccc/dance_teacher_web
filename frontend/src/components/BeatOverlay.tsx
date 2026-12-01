import { Box, Stack } from '@mui/material'

interface Props {
  beatIndex: number // 1..8 (0 = none yet)
  pulse: boolean
  total?: number
  /** Selected practice section; independent from the current 1–8 beat. */
  currentSegment?: number
  /** Mirror the count and beat dots, never the section-navigation layout. */
  mirror?: boolean
  /** Click a section dot to jump; receives the 0-based section index. */
  onDotClick?: (segmentIndex: number) => void
}

/**
 * Visual beat counter overlaid on the video (PRD P0-7). Shows the current
 * 1..8 count in a bounded top-right area. Beat dots and section navigation are
 * separate: a long song must never push a mirrored count outside the video.
 */
export default function BeatOverlay({
  beatIndex,
  pulse,
  total = 8,
  currentSegment,
  mirror = false,
  onDotClick,
}: Props) {
  return (
    <Box
      className="absolute top-0 right-0 p-4 pointer-events-none flex flex-col items-end"
      data-testid="beat-overlay"
      style={{
        textShadow: '0 2px 12px rgba(0,0,0,0.6)',
        width: '20rem',
        maxWidth: '100%',
        boxSizing: 'border-box',
        paddingRight: '3.5rem',
      }}
    >
      <Box
        data-testid="beat-count-mirror"
        style={{ transform: mirror ? 'scaleX(-1)' : 'none' }}
      >
        <Box
          data-testid="beat-count"
          className="font-bold select-none"
          style={{
            fontSize: 'clamp(2.5rem, 8vw, 6rem)',
            lineHeight: 1,
            color: '#fff',
            transform: pulse ? 'scale(1.25)' : 'scale(1)',
            transition: 'transform 200ms ease-out',
          }}
        >
          {beatIndex > 0 ? beatIndex : ''}
        </Box>
      </Box>
      <Stack
        direction="row"
        spacing={1}
        className="mt-2"
        data-testid="beat-dots"
        aria-hidden="true"
        style={{
          transform: mirror ? 'scaleX(-1)' : 'none',
          maxWidth: '100%',
        }}
      >
        {Array.from({ length: 8 }).map((_, i) => {
          const on = i + 1 === beatIndex
          return (
            <Box
              key={i}
              data-beat-dot={i + 1}
              data-active={on ? 'true' : 'false'}
              sx={{
                width: 14,
                height: 14,
                borderRadius: '50%',
                background: on ? '#22d3ee' : 'rgba(255,255,255,0.3)',
                transform: on && pulse ? 'scale(1.4)' : 'scale(1)',
                transition: 'transform 200ms ease-out',
              }}
            />
          )
        })}
      </Stack>
      {onDotClick && total > 0 && (
        <Box sx={{ mt: 1, width: '100%', minWidth: 0 }}>
          <Box component="span" sx={{ color: '#fff', fontSize: 12 }}>
            小节快速跳转{currentSegment ? ` · ${currentSegment}/${total}` : ''}
          </Box>
          <Box
            data-testid="section-navigation"
            role="group"
            aria-label="小节快速跳转"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            style={{
              display: 'flex',
              gap: 8,
              width: '100%',
              maxWidth: '100%',
              overflowX: 'auto',
              pointerEvents: 'auto',
              paddingTop: 4,
              // Keep the horizontal scrollbar below the small section buttons.
              paddingBottom: 20,
            }}
          >
            {Array.from({ length: total }).map((_, i) => (
              <Box
                component="button"
                type="button"
                key={i}
                className="rounded-full"
                aria-label={`跳到第 ${i + 1} 小节`}
                aria-current={i + 1 === currentSegment ? 'true' : undefined}
                title={`第 ${i + 1} 小节`}
                onClick={() => onDotClick(i)}
                sx={{
                  flexShrink: 0,
                  width: 14,
                  height: 14,
                  p: 0,
                  border: 0,
                  background: i + 1 === currentSegment ? '#22d3ee' : 'rgba(255,255,255,0.3)',
                  cursor: 'pointer',
                }}
              />
            ))}
          </Box>
        </Box>
      )}
    </Box>
  )
}
