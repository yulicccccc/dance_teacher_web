import { useEffect, useState } from 'react'
import {
  Box,
  Button,
  Collapse,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { stage0aDiagnostics } from './performanceDiagnostics'
import type { PerformanceScenario, Stage0AExport } from './perfTypes'

const SCENARIOS: Array<{ value: PerformanceScenario; label: string }> = [
  { value: 'normal-playback', label: '普通播放' },
  { value: 'comparison-preview', label: '对照预览' },
  { value: 'comparison-recording', label: '对照录制' },
  { value: 'voice-metronome', label: '口令 + 节拍器' },
  { value: 'single-loop', label: '短单节循环' },
  { value: 'ab-loop', label: '短 AB 循环' },
  { value: 'repeated-beat-seek', label: '反复前后拍' },
  { value: 'repeated-recordings', label: '重复录制' },
  { value: 'endurance-10m', label: '10 分钟耐久' },
  { value: 'custom', label: '自定义' },
]

function compactNumber(value: number | null, digits = 1): string {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(digits)
}

export default function PerformanceDiagnosticsPanel() {
  const [expanded, setExpanded] = useState(true)
  const [scenario, setScenario] = useState<PerformanceScenario>('normal-playback')
  const [notes, setNotes] = useState('')
  const [active, setActive] = useState(false)
  const [snapshot, setSnapshot] = useState<Stage0AExport | null>(null)
  const [message, setMessage] = useState('诊断尚未开始')

  useEffect(() => {
    const update = () => {
      const status = stage0aDiagnostics.status()
      setActive(status.active)
      // Never clone/sort the growing raw arrays during an active benchmark;
      // that observer overhead would contaminate the very frame gaps and long
      // tasks we are measuring. Build the summary only after capture stops.
      if (!status.active) setSnapshot(stage0aDiagnostics.getExport())
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [])

  if (!stage0aDiagnostics.enabled) return null

  const summary = snapshot?.summary
  const start = () => {
    const raw = stage0aDiagnostics.startSession(scenario, notes.trim())
    setActive(true)
    setSnapshot(null)
    setMessage(`采集中：${raw.sessionId}`)
  }
  const stop = () => {
    const result = stage0aDiagnostics.stopSession()
    setActive(false)
    setSnapshot(result)
    setMessage(result ? '采集已停止，可下载或保存 JSON' : '没有活动采集')
  }
  const download = async () => {
    setMessage(
      (await stage0aDiagnostics.downloadExport())
        ? '原始 JSON 已下载'
        : '没有可下载的数据',
    )
  }
  const save = async () => {
    try {
      const path = await stage0aDiagnostics.saveExport()
      setMessage(path ? `已保存到项目：${path}` : '没有可保存的数据')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <Paper
      data-testid="stage0a-diagnostics"
      elevation={8}
      sx={{
        position: 'fixed',
        zIndex: 1500,
        right: 12,
        bottom: 12,
        width: { xs: 'calc(100vw - 24px)', sm: 380 },
        maxHeight: 'calc(100vh - 24px)',
        overflow: 'auto',
        border: '1px solid',
        borderColor: active ? 'warning.main' : 'divider',
      }}
    >
      <Button
        fullWidth
        color={active ? 'warning' : 'primary'}
        onClick={() => setExpanded((value) => !value)}
        sx={{ justifyContent: 'space-between', px: 2 }}
      >
        <span>Stage 0A 性能诊断{active ? ' · 采集中' : ''}</span>
        <span>{expanded ? '收起' : '展开'}</span>
      </Button>
      <Collapse in={expanded}>
        <Box sx={{ p: 2, pt: 0 }}>
          <Typography variant="caption" color="text.secondary">
            仅由 ?perf=1 开启；不会修改播放、循环、录制或摄像头参数。
          </Typography>
          <Stack spacing={1.25} sx={{ mt: 1.5 }}>
            <TextField
              select
              size="small"
              label="测试场景"
              value={scenario}
              disabled={active}
              onChange={(event) =>
                setScenario(event.target.value as PerformanceScenario)
              }
            >
              {SCENARIOS.map((item) => (
                <MenuItem key={item.value} value={item.value}>
                  {item.label}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              size="small"
              label="备注（摄像头/速度/步骤等）"
              value={notes}
              disabled={active}
              onChange={(event) => setNotes(event.target.value)}
              multiline
              minRows={2}
            />
            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
              <Button variant="contained" disabled={active} onClick={start}>
                开始采集
              </Button>
              <Button variant="contained" color="warning" disabled={!active} onClick={stop}>
                停止
              </Button>
              <Button
                variant="outlined"
                disabled={!snapshot || active}
                onClick={() => void download()}
              >
                下载 JSON
              </Button>
              <Button
                variant="outlined"
                disabled={!snapshot || active}
                onClick={() => void save()}
              >
                保存到项目
              </Button>
            </Stack>
          </Stack>

          {summary && (
            <Box
              sx={{
                mt: 1.5,
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 0.75,
              }}
            >
              <Typography variant="caption">
                Canvas FPS：{compactNumber(summary.canvas.fps)}
              </Typography>
              <Typography variant="caption">
                Canvas p95：{compactNumber(summary.canvas.p95Ms)} ms
              </Typography>
              <Typography variant="caption">
                老师掉帧：{summary.teacherVideo.droppedFramesDelta ?? '—'}
              </Typography>
              <Typography variant="caption">
                Long tasks：
                {summary.longTasks.supported ? summary.longTasks.count : '浏览器不支持'}
              </Typography>
              <Typography variant="caption">
                Seek p95：{compactNumber(summary.seeks.visibleLatencyP95Ms)} ms
              </Typography>
              <Typography variant="caption">
                录制：{summary.recordings.completed}/{summary.recordings.attempts}
              </Typography>
            </Box>
          )}
          <Typography
            variant="caption"
            color={message.includes('failed') || message.includes('失败') ? 'error' : 'text.secondary'}
            sx={{ display: 'block', mt: 1.25, overflowWrap: 'anywhere' }}
          >
            {message}
          </Typography>
        </Box>
      </Collapse>
    </Paper>
  )
}
