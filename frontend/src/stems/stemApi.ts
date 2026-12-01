import { http } from '../api/client'
import { STEM_NAMES, type StemName } from '../audio/stemMix'

export interface StemStatus {
  status: string
  enabled: boolean
  workerConfigured?: boolean
  reason?: string
  error?: string
  deferredForPractice?: boolean
  melody?: {
    status: 'not_started' | 'queued' | 'processing' | 'ready' | 'failed'
    error?: string
    deferredForPractice?: boolean
  }
}

export interface StemManifest {
  schemaVersion: number
  cacheKey: string
  timeline: { duration: number; sampleRate: number; channels: number; frameCount: number }
  recommendedSharedMusicGain: number
  urls: Record<string, string>
  melody?: { cacheKey: string; url: string; recommendedSharedMusicGain: number }
  melodyError?: string
}

const path = (id: string) => `/analysis/${encodeURIComponent(id)}/stems`
export async function getStemStatus(id: string, signal: AbortSignal): Promise<StemStatus> {
  return (await http.get<StemStatus>(path(id), { signal, timeout: 10000 })).data
}
export async function ensureStems(id: string, signal: AbortSignal): Promise<StemStatus> {
  return (await http.post<StemStatus>(path(id), {}, { signal, timeout: 10000 })).data
}
export async function retryStems(id: string, signal: AbortSignal): Promise<StemStatus> {
  return (await http.post<StemStatus>(`${path(id)}/retry`, {}, { signal, timeout: 10000 })).data
}
export async function getStemManifest(id: string, signal: AbortSignal): Promise<StemManifest> {
  const data = (await http.get<StemManifest>(`${path(id)}/manifest`, { signal, timeout: 10000 })).data
  if (data?.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(data.cacheKey) ||
      data.timeline?.sampleRate !== 44100 || data.timeline?.channels !== 2 ||
      !Number.isFinite(data.timeline.duration) || data.timeline.duration <= 0 ||
      !Number.isInteger(data.timeline.frameCount) || data.timeline.frameCount <= 0 ||
      data.timeline.frameCount > 44100 * 600 ||
      Math.abs(data.timeline.duration - data.timeline.frameCount / 44100) > 1 / 44100 ||
      !Number.isFinite(data.recommendedSharedMusicGain) ||
      data.recommendedSharedMusicGain <= 0 || data.recommendedSharedMusicGain > 1) {
    throw new Error('分轨缓存格式不兼容，原曲仍可使用')
  }
  for (const name of STEM_NAMES) {
    const value = data.urls?.[`${name}.wav`]
    if (typeof value !== 'string' || !value) throw new Error('分轨音频地址无效，原曲仍可使用')
    const url = new URL(value, window.location.origin)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin) {
      throw new Error('分轨音频地址无效，原曲仍可使用')
    }
  }
  if (data.melody) {
    const melody = data.melody
    try {
      const url = typeof melody.url === 'string' && melody.url
        ? new URL(melody.url, window.location.origin) : null
      if (!/^[a-f0-9]{64}$/.test(melody.cacheKey) || !url ||
          !['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin ||
          !Number.isFinite(melody.recommendedSharedMusicGain) ||
          melody.recommendedSharedMusicGain <= 0 ||
          melody.recommendedSharedMusicGain > data.recommendedSharedMusicGain) {
        throw new Error('invalid optional melody asset')
      }
    } catch {
      // An optional derivative can never make canonical four-stem playback or
      // comparison recording unavailable. Do not route this to audioError.
      return { ...data, melody: undefined, melodyError: '音律缓存暂不可用，四轨仍可正常使用' }
    }
  }
  return data
}
export function stemUrls(manifest: StemManifest, melody = false): Record<StemName, string> {
  return Object.fromEntries(STEM_NAMES.map(name => {
    const derivative = name === 'other' && melody ? manifest.melody : undefined
    const url = new URL(derivative?.url ?? manifest.urls[`${name}.wav`], window.location.origin)
    url.searchParams.set('cache', derivative?.cacheKey ?? manifest.cacheKey)
    return [name, url.href]
  })) as Record<StemName, string>
}
