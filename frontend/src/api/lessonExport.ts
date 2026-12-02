import { extractApiError, http } from './client'
import type { MetronomeSound } from '../audio/countVoiceAudio'
import type { MetronomeRate } from '../audio/metronomeTiming'
import type { StemName } from '../audio/stemMix'

export type LessonExportBeat = { time: number; count: number }

export interface LessonExportRequest {
  beats: LessonExportBeat[]
  showCounts: boolean
  mirror: boolean
  beatMirror: boolean
  playbackRate: number
  music: { source: 'none' | 'original' } | {
    source: 'separated'
    gains: Record<StemName, number>
    melody: boolean
  }
  metronome?: { sound: MetronomeSound; rate: MetronomeRate; volume: number; midpoints?: number[] }
  voice?: { volume: number }
}

function endpoint(taskId: string) {
  return '/analysis/' + encodeURIComponent(taskId) + '/export-mp4'
}

export async function isLessonExportEnabled(taskId: string, signal: AbortSignal): Promise<boolean> {
  // Do not probe or expose the desktop-only feature on the public site.
  if (!['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) return false
  try {
    const { data } = await http.get<{ enabled: boolean }>(endpoint(taskId), { signal, timeout: 5000 })
    return data?.enabled === true
  } catch {
    return false
  }
}

export async function prepareLessonExport(taskId: string, request: LessonExportRequest): Promise<Blob> {
  try {
    const { data } = await http.post<Blob>(endpoint(taskId), request, {
      responseType: 'blob',
      // Let the encoder set its own time limits for long videos.
      timeout: 0,
    })
    if (data?.type.toLowerCase().split(';', 1)[0] !== 'video/mp4' || !data.size) {
      throw new Error('未收到有效的 MP4 文件，请重新导出。')
    }
    return data
  } catch (error) {
    const response = (error as { response?: { data?: unknown } } | null)?.response?.data
    // Axios returns JSON errors as blobs when the successful result is a video.
    if (response instanceof Blob) {
      const diagnostic = await response.text().then(text => JSON.parse(text)).catch(() => null)
      if (typeof diagnostic?.message === 'string') throw new Error(diagnostic.message)
      if (typeof diagnostic?.detail === 'string') throw new Error(diagnostic.detail)
    }
    throw new Error(extractApiError(error).message)
  }
}

export function downloadLessonExport(blob: Blob, name: string): void {
  const base = name.replace(/\.[^.]{1,8}$/, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 120)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = (base || '舞蹈视频') + '-练舞.mp4'
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    // Give the browser time to consume the blob URL after the click.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}
