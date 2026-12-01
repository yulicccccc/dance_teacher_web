import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, Stack, Typography } from '@mui/material'
import { STEM_NAMES, type StemName } from '../audio/stemMix'
import type { useStemMusic } from '../stems/useStemMusic'

const labels: Record<StemName, string> = { vocals: '人声', drums: '鼓点', bass: '低音', other: '其他伴奏' }
export default function MusicSeparation({ music }: { music: ReturnType<typeof useStemMusic> }) {
  const processing = ['checking', 'queued', 'extracting_source', 'separating', 'waveforming', 'waiting_for_core'].includes(music.job.status)
  const canSwitch = !music.recordingBusy
  return <Box sx={{ mt: 2, p: 2, border: '1px solid', borderColor: 'divider', borderRadius: 2 }}>
    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
      <Typography variant="subtitle2">音乐分轨</Typography>
      {processing && <><CircularProgress size={14} /><Typography variant="caption">
        {music.job.deferredForPractice ? '练习期间暂停处理，暂停播放后继续' : '处理中…原曲可正常练习'}
      </Typography></>}
      {music.manifest && <Typography variant="caption" color="success.main">已就绪 · 本地播放测试版</Typography>}
      {music.job.status === 'unavailable' && !music.manifest && <Typography variant="caption" color="text.secondary">当前服务未启用分轨，原曲仍可使用</Typography>}
    </Stack>
    <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
      <Button size="small" variant={music.source === 'original' ? 'contained' : 'outlined'}
        disabled={!canSwitch} aria-pressed={music.source === 'original'}
        onClick={() => void music.selectSource('original')}>原曲</Button>
      <Button size="small" variant={music.source === 'separated' ? 'contained' : 'outlined'}
        disabled={!music.manifest || !canSwitch || music.switching} aria-pressed={music.source === 'separated'}
        onClick={() => void music.selectSource('separated')}>{music.switching ? '准备音轨…' : '分离音轨'}</Button>
    </Stack>
    {music.manifest && <>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} useFlexGap flexWrap="wrap" sx={{ mt: 1 }}>
        {STEM_NAMES.map(name => <Stack key={name} direction="row" alignItems="center">
          <FormControlLabel control={<Checkbox size="small" checked={music.enabled[name]}
            onChange={() => music.toggleStem(name)} />} label={labels[name]} />
          <Button size="small" variant={music.focused === name ? 'contained' : 'outlined'}
            aria-label={`${labels[name]}${music.focused === name ? '取消突出' : '突出'}`}
            aria-pressed={music.focused === name} onClick={() => music.focusStem(name)}>
            {music.focused === name ? '取消突出' : '突出'}
          </Button>
        </Stack>)}
      </Stack>
      <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 1 }}>
        <FormControlLabel control={<Checkbox size="small" checked={music.melody}
          disabled={!music.manifest.melody || !canSwitch || music.switching}
          onChange={(_, checked) => void music.selectMelody(checked)} />} label="音律突出（C）" />
        <Button size="small" variant="outlined" disabled={!music.manifest.melody || !canSwitch || music.switching}
          onClick={() => void music.listenOnlyMelody()}>只听音律</Button>
        {!music.manifest.melody && <Typography variant="caption" color="text.secondary">
          {music.manifest.melodyError ?? (music.job.melody?.status === 'failed' ? '音律版本处理失败，四轨仍可使用' :
            music.job.melody?.deferredForPractice ? '音律版本等待暂停练习后处理' : '音律版本后台处理中…')}
        </Typography>}
        {music.job.melody?.status === 'failed' && <Button size="small" disabled={!canSwitch || music.switching}
          onClick={() => void music.retry()}>重试音律</Button>}
      </Stack>
      <Typography variant="caption" color="text.secondary" display="block">
        C 使用减弱打击声的「其他伴奏」，不保证纯主旋律；可以与其他三轨自由组合。
        「只听音律」会关闭人声、鼓点和低音。取消 C 可恢复标准其他伴奏，不改变四轨开关。
      </Typography>
      <Typography variant="caption" color="text.secondary">
        分轨只改变音乐，不改变练习。分离音轨时，全部取消会让音乐静音；四轨全开是分离重建，不等同原曲。
        {music.recordingBusy && ' 录制期间锁定原曲／分轨／C来源切换；音轨开关和突出仍可调整。'}
      </Typography>
    </>}
    {(music.audioError || music.job.status === 'failed') && <Alert severity="warning" sx={{ mt: 1 }}>
      {music.audioError ?? music.job.error ?? '分轨生成失败，原曲仍可正常练习'}
      {music.job.status === 'failed' && music.job.enabled && <Button size="small" disabled={music.recordingBusy} onClick={() => void music.retry()}>重试分轨</Button>}
    </Alert>}
  </Box>
}
