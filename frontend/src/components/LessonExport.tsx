import { useEffect, useRef, useState } from 'react'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, FormGroup, LinearProgress, Radio, RadioGroup, Stack, Typography,
} from '@mui/material'
import DownloadIcon from '@mui/icons-material/Download'
import {
  downloadLessonExport, isLessonExportEnabled, prepareLessonExport, type LessonExportRequest,
} from '../api/lessonExport'
import { getStemGains, STEM_NAMES, type StemEnabledMap, type StemName } from '../audio/stemMix'
import { canExportLessonInBrowser, exportLessonInBrowser } from '../export/browserLessonExport'
import type { useStemMusic } from '../stems/useStemMusic'
import type { Segment } from '../types/api'

const trackLabels: Record<StemName, string> = {
  vocals: '人声', drums: '鼓点', bass: '低音', other: '其他伴奏',
}

interface Props {
  taskId: string
  videoName: string
  videoSrc: string
  segments: Segment[]
  mirror: boolean
  beatMirror: boolean
  playbackRate: number
  metronomeEnabled: boolean
  metronome: NonNullable<LessonExportRequest['metronome']>
  voiceEnabled: boolean
  voiceVolume: number
  music: Pick<ReturnType<typeof useStemMusic>,
    'manifest' | 'source' | 'enabled' | 'focused' | 'melody' | 'switching' | 'recordingBusy'>
}

interface Options {
  showCounts: boolean
  includeMetronome: boolean
  includeVoice: boolean
  includeMusic: boolean
  mirror: boolean
  beatMirror: boolean
  source: 'original' | 'separated'
  tracks: StemEnabledMap
  focus: StemName | null
  melody: boolean
}

export default function LessonExport({
  taskId, videoName, videoSrc, segments, mirror, beatMirror, playbackRate, metronomeEnabled, metronome,
  voiceEnabled, voiceVolume, music,
}: Props) {
  const [mode, setMode] = useState<'local' | 'browser' | 'unsupported' | null>(null)
  const [options, setOptions] = useState<Options | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const activeExport = useRef<AbortController | null>(null)
  const browserExport = mode === 'browser'

  useEffect(() => {
    const controller = new AbortController()
    setMode(null)
    setOptions(null)
    setBusy(false)
    setError(null)
    void isLessonExportEnabled(taskId, controller.signal).then(enabled => {
      if (!controller.signal.aborted) {
        setMode(enabled ? 'local' : canExportLessonInBrowser() ? 'browser' : 'unsupported')
      }
    })
    return () => {
      controller.abort()
      activeExport.current?.abort()
      activeExport.current = null
    }
  }, [taskId, videoSrc])

  function open() {
    // A prior local mix may still be in memory; web export never accepts stems.
    const source = browserExport ? 'original' : music.source
    const tracks = { ...music.enabled }
    if (source === 'separated' && music.focused) tracks[music.focused] = true
    setError(null)
    setOptions({
      showCounts: true,
      includeMetronome: metronomeEnabled,
      includeVoice: voiceEnabled,
      includeMusic: source === 'original' || Object.values(tracks).some(Boolean),
      mirror,
      beatMirror,
      source,
      tracks,
      focus: source === 'separated' ? music.focused : null,
      melody: !browserExport && music.melody && Boolean(music.manifest?.melody),
    })
  }

  function change(patch: Partial<Options>) {
    setOptions(previous => previous && { ...previous, ...patch })
  }

  const hasTracks = options != null && Object.values(options.tracks).some(Boolean)
  const needsStems = !browserExport && options?.includeMusic && options.source === 'separated' && hasTracks
  const unavailableStems = needsStems && (!music.manifest ||
    (options.melody && options.tracks.other && !music.manifest.melody))
  const blocked = music.recordingBusy || music.switching

  async function exportVideo() {
    if (!options || !mode || mode === 'unsupported' || activeExport.current || blocked || unavailableStems) return
    let audio: LessonExportRequest['music'] = { source: 'none' }
    if (options.includeMusic) {
      if (browserExport || options.source === 'original') audio = { source: 'original' }
      else if (hasTracks) audio = {
        source: 'separated',
        gains: getStemGains(options.tracks, options.focus),
        melody: options.melody && options.tracks.other,
      }
    }
    const request: LessonExportRequest = {
      beats: options.showCounts || options.includeMetronome || options.includeVoice
        ? segments.flatMap(segment => segment.beats.map((time, index) => ({
          time, count: (segment.startBeat ?? 1) + index,
        }))) : [],
      showCounts: options.showCounts,
      mirror: options.mirror,
      beatMirror: options.beatMirror,
      playbackRate,
      music: audio,
      ...(options.includeMetronome ? { metronome } : {}),
      ...(options.includeVoice ? { voice: { volume: voiceVolume } } : {}),
    }
    const controller = new AbortController()
    activeExport.current = controller
    setError(null)
    setProgress(0)
    setBusy(true)
    try {
      const blob = browserExport
        ? await exportLessonInBrowser(videoSrc, request, {
          signal: controller.signal,
          onProgress: fraction => {
            if (activeExport.current === controller && !controller.signal.aborted && Number.isFinite(fraction)) {
              setProgress(Math.round(Math.max(0, Math.min(1, fraction)) * 100))
            }
          },
        })
        : await prepareLessonExport(taskId, request)
      if (activeExport.current === controller && !controller.signal.aborted) {
        downloadLessonExport(blob, videoName)
        setOptions(null)
      }
    } catch (failure) {
      if (activeExport.current === controller && !controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '导出失败，请重试。')
      }
    } finally {
      if (activeExport.current === controller) {
        activeExport.current = null
        setBusy(false)
      }
    }
  }

  function closeDialog() {
    if (browserExport) activeExport.current?.abort()
    setOptions(null)
  }

  if (mode === null) return null
  if (mode === 'unsupported') return (
    <Typography variant="body2" color="text.secondary" sx={{ my: 2 }}>
      当前浏览器不支持 MP4 导出，请尝试新版 Chrome，或用本地 App 导出。
    </Typography>
  )
  const flag = (key: 'showCounts' | 'includeMetronome' | 'includeVoice' | 'includeMusic' |
    'mirror' | 'beatMirror', label: string) => (
    <FormControlLabel label={label} control={
      <Checkbox disabled={busy} checked={Boolean(options?.[key])} onChange={(_, checked) => change({ [key]: checked })} />
    } />
  )
  return <Box sx={{ my: 2 }}>
    <Button variant="outlined" startIcon={<DownloadIcon />} disabled={busy || blocked} onClick={open}>
      {busy ? '正在导出 MP4…' : '导出当前视频 MP4'}
    </Button>
    {!options && error && <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert>}
    <Dialog open={options !== null} onClose={() => {
      if (!browserExport || !activeExport.current) closeDialog()
    }} fullWidth maxWidth="sm">
      <DialogTitle>导出当前视频 MP4</DialogTitle>
      {options && <DialogContent>
        <Stack spacing={2}>
          <Typography color="text.secondary" variant="body2">
            按当前 {playbackRate}× 速度导出整段老师视频，不启用循环、不用摄像头。
            只加入勾选的内容，不改变练习设置。
          </Typography>
          <FormGroup row>
            {flag('showCounts', '数拍（画面显示 1–8）')}
            {flag('includeMetronome', '节拍器')}
            {flag('includeVoice', '口令')}
            {flag('includeMusic', '音乐')}
            {flag('mirror', '视频镜面')}
            {options.showCounts && flag('beatMirror', '拍数镜面')}
          </FormGroup>
          {browserExport && <Typography variant="body2" color="text.secondary">
            网页支持原曲或不加音乐，成片最高 720p / 30 帧、最长 10 分钟。导出所需时间约等于成片时长；分轨和更长视频请用本地 App。
          </Typography>}
          {!browserExport && options.includeMusic && <Box>
            <RadioGroup row aria-label="导出音乐来源" value={options.source}
              onChange={(_, value) => change({ source: value === 'separated' ? 'separated' : 'original' })}>
              <FormControlLabel label="原曲" value="original" control={<Radio disabled={busy} />} />
              <FormControlLabel label="分离音轨" value="separated"
                control={<Radio disabled={busy || !music.manifest} />} />
            </RadioGroup>
            {options.source === 'separated' && <FormGroup row>
              {STEM_NAMES.map(name => <FormControlLabel key={name} label={trackLabels[name]} control={
                <Checkbox checked={options.tracks[name]} disabled={busy} onChange={(_, checked) => change({
                  tracks: { ...options.tracks, [name]: checked },
                  focus: !checked && name === options.focus ? null : options.focus,
                })} />
              } />)}
              <FormControlLabel label="伴奏用音律 C" control={<Checkbox checked={options.melody && options.tracks.other}
                disabled={busy || !options.tracks.other || !music.manifest?.melody}
                onChange={(_, checked) => change({ melody: checked })} />} />
            </FormGroup>}
            {options.source === 'separated' && options.focus && <Typography variant="caption" color="text.secondary">
              已沿用练习时的「突出{trackLabels[options.focus]}」混音。
            </Typography>}
            {!music.manifest && <Typography variant="caption" color="text.secondary" display="block">
              分轨未就绪时，可以选原曲或不加音乐。
            </Typography>}
          </Box>}
          {unavailableStems && <Alert severity="warning">选中的音轨尚未就绪，请等待或改选原曲。</Alert>}
          {busy && <Box>
            <LinearProgress aria-label="正在生成 MP4" variant={browserExport ? 'determinate' : 'indeterminate'}
              value={browserExport ? progress : undefined} />
            <Typography variant="caption" color="text.secondary">
              {browserExport ? `正在浏览器内生成视频（${progress}%）。请保持本标签页在前台，不要切换或锁屏。`
                : '正在本机生成视频，可以返回继续练习，请保留本标签页。'}
            </Typography>
          </Box>}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>}
      <DialogActions>
        <Button onClick={closeDialog}>{busy ? (browserExport ? '取消导出' : '返回练习') : '取消'}</Button>
        <Button variant="contained" onClick={() => void exportVideo()} disabled={busy || blocked || unavailableStems}>
          开始导出
        </Button>
      </DialogActions>
    </Dialog>
  </Box>
}
