import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STEM_NAMES } from '../audio/stemMix'
import {
  ensureStems,
  getStemManifest,
  getStemStatus,
  retryStems,
  stemUrls,
  type StemManifest,
} from './stemApi'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../api/client', () => ({ http }))

function manifest(): StemManifest {
  return {
    schemaVersion: 1,
    cacheKey: 'a'.repeat(64),
    timeline: { duration: 10, sampleRate: 44100, channels: 2, frameCount: 441000 },
    recommendedSharedMusicGain: 0.72,
    urls: Object.fromEntries(STEM_NAMES.map((name) => [
      `${name}.wav`, `/api/v1/analysis/song/stems/files/${name}.wav`,
    ])),
  }
}

describe('local Stem API and immutable media URLs', () => {
  let signal: AbortSignal

  beforeEach(() => {
    vi.clearAllMocks()
    signal = new AbortController().signal
  })

  it('reads status without starting a job and forwards the exact abort signal', async () => {
    const status = { status: 'ready', enabled: true }
    http.get.mockResolvedValue({ data: status })
    expect(await getStemStatus('song /?汉字', signal)).toBe(status)
    expect(http.get).toHaveBeenCalledWith(
      `/analysis/${encodeURIComponent('song /?汉字')}/stems`,
      { signal, timeout: 10000 },
    )
    expect(http.post).not.toHaveBeenCalled()
  })

  it('separates automatic ensure from explicit retry and preserves cancellation', async () => {
    const status = { status: 'queued', enabled: true }
    http.post.mockResolvedValue({ data: status })
    expect(await ensureStems('one/two', signal)).toBe(status)
    expect(http.post).toHaveBeenNthCalledWith(1,
      '/analysis/one%2Ftwo/stems', {}, { signal, timeout: 10000 },
    )
    expect(await retryStems('one/two', signal)).toBe(status)
    expect(http.post).toHaveBeenNthCalledWith(2,
      '/analysis/one%2Ftwo/stems/retry', {}, { signal, timeout: 10000 },
    )
  })

  it('accepts only a compatible aligned four-track manifest', async () => {
    const data = manifest()
    http.get.mockResolvedValue({ data })
    expect(await getStemManifest('one/two', signal)).toBe(data)
    expect(http.get).toHaveBeenCalledWith(
      '/analysis/one%2Ftwo/stems/manifest', { signal, timeout: 10000 },
    )
  })

  it.each([
    ['null', () => null],
    ['missing object', () => ({})],
    ['different schema', () => ({ ...manifest(), schemaVersion: 2 })],
    ['short cache hash', () => ({ ...manifest(), cacheKey: 'a'.repeat(63) })],
    ['nonhex cache hash', () => ({ ...manifest(), cacheKey: 'g'.repeat(64) })],
    ['uppercase cache hash', () => ({ ...manifest(), cacheKey: 'A'.repeat(64) })],
    ['missing timeline', () => ({ ...manifest(), timeline: null })],
    ['different sample rate', () => ({ ...manifest(), timeline: { ...manifest().timeline, sampleRate: 48000 } })],
    ['mono', () => ({ ...manifest(), timeline: { ...manifest().timeline, channels: 1 } })],
    ['zero duration', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: 0 } })],
    ['negative duration', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: -1 } })],
    ['infinite duration', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: Infinity } })],
    ['NaN duration', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: NaN } })],
    ['zero frame count', () => ({ ...manifest(), timeline: { ...manifest().timeline, frameCount: 0 } })],
    ['negative frame count', () => ({ ...manifest(), timeline: { ...manifest().timeline, frameCount: -1 } })],
    ['fractional frame count', () => ({ ...manifest(), timeline: { ...manifest().timeline, frameCount: 441000.5 } })],
    ['infinite frame count', () => ({ ...manifest(), timeline: { ...manifest().timeline, frameCount: Infinity } })],
    ['ten-minute cap exceeded', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: 601, frameCount: 44100 * 601 } })],
    ['misaligned duration', () => ({ ...manifest(), timeline: { ...manifest().timeline, duration: 10.001 } })],
    ['zero common gain', () => ({ ...manifest(), recommendedSharedMusicGain: 0 })],
    ['negative common gain', () => ({ ...manifest(), recommendedSharedMusicGain: -1 })],
    ['gain above unity', () => ({ ...manifest(), recommendedSharedMusicGain: 1.01 })],
    ['NaN common gain', () => ({ ...manifest(), recommendedSharedMusicGain: NaN })],
  ])('rejects %s without hiding Original availability', async (_name, data) => {
    http.get.mockResolvedValue({ data: data() })
    await expect(getStemManifest('song', signal)).rejects.toThrow(/原曲仍可使用/)
  })

  it('accepts a one-sample rounding tolerance but rejects larger disagreement', async () => {
    const data = manifest()
    data.timeline.duration += 0.5 / 44100
    http.get.mockResolvedValue({ data })
    await expect(getStemManifest('song', signal)).resolves.toBe(data)
    data.timeline.duration = 10 + 2 / 44100
    await expect(getStemManifest('song', signal)).rejects.toThrow(/格式不兼容/)
  })

  it('accepts exactly the supported maximum duration', async () => {
    const data = manifest()
    data.timeline.duration = 600
    data.timeline.frameCount = 44100 * 600
    data.recommendedSharedMusicGain = 1
    http.get.mockResolvedValue({ data })
    await expect(getStemManifest('song', signal)).resolves.toBe(data)
  })

  it.each(STEM_NAMES)('requires the %s asset even when other tracks are present', async (name) => {
    const data = manifest()
    delete data.urls[`${name}.wav`]
    http.get.mockResolvedValue({ data })
    await expect(getStemManifest('song', signal)).rejects.toThrow(/音频地址无效/)
  })

  it.each(['', 'https://external.invalid/drums.wav', '//external.invalid/drums.wav', 'data:audio/wav;base64,AAAA'])
    ('rejects an empty or nonlocal track URL: %s', async (url) => {
      const data = manifest()
      data.urls['drums.wav'] = url
      http.get.mockResolvedValue({ data })
      await expect(getStemManifest('song', signal)).rejects.toThrow(/音频地址无效/)
    })

  it.each([42, true, { path: '/drums.wav' }, `blob:${window.location.origin}/fake-track`])
    ('rejects type-coerced or same-origin non-HTTP track URLs: %s', async (url) => {
      const data = manifest()
      data.urls['drums.wav'] = url as string
      http.get.mockResolvedValue({ data })
      await expect(getStemManifest('song', signal)).rejects.toThrow(/音频地址无效/)
    })

  it('accepts absolute same-origin URLs and keeps every cache query immutable', async () => {
    const data = manifest()
    data.urls['drums.wav'] = `${window.location.origin}/stems/drums.wav?download=1&cache=old`
    http.get.mockResolvedValue({ data })
    await getStemManifest('song', signal)
    const before = JSON.stringify(data)
    const urls = stemUrls(data)
    expect(Object.keys(urls)).toEqual([...STEM_NAMES])
    for (const name of STEM_NAMES) {
      const url = new URL(urls[name])
      expect(url.origin).toBe(window.location.origin)
      expect(url.searchParams.getAll('cache')).toEqual([data.cacheKey])
    }
    expect(new URL(urls.drums).searchParams.get('download')).toBe('1')
    expect(JSON.stringify(data)).toBe(before)
  })

  it('propagates upstream request/abort failures instead of issuing hidden retries', async () => {
    const error = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    http.get.mockRejectedValue(error)
    http.post.mockRejectedValue(error)
    await expect(getStemStatus('song', signal)).rejects.toBe(error)
    await expect(getStemManifest('song', signal)).rejects.toBe(error)
    await expect(ensureStems('song', signal)).rejects.toBe(error)
    await expect(retryStems('song', signal)).rejects.toBe(error)
    expect(http.get).toHaveBeenCalledTimes(2)
    expect(http.post).toHaveBeenCalledTimes(2)
  })

  it('accepts the optional C derivative without changing canonical four-stem keys', async () => {
    const data = manifest()
    data.melody = { cacheKey: 'b'.repeat(64), url: '/stems/melody/files/melody.wav', recommendedSharedMusicGain: 0.6 }
    http.get.mockResolvedValue({ data })
    expect(await getStemManifest('song', signal)).toBe(data)
    const before = JSON.stringify(data)
    const normal = stemUrls(data)
    const c = stemUrls(data, true)
    expect(Object.keys(c)).toEqual([...STEM_NAMES])
    for (const name of ['vocals', 'drums', 'bass'] as const) expect(c[name]).toBe(normal[name])
    expect(new URL(c.other).pathname).toBe('/stems/melody/files/melody.wav')
    expect(new URL(c.other).searchParams.get('cache')).toBe('b'.repeat(64))
    expect(new URL(normal.other).searchParams.get('cache')).toBe(data.cacheKey)
    expect(JSON.stringify(data)).toBe(before)
  })

  it.each([
    { cacheKey: 'bad', url: '/c.wav', recommendedSharedMusicGain: 0.6 },
    { cacheKey: 'b'.repeat(64), url: 'https://external.invalid/c.wav', recommendedSharedMusicGain: 0.6 },
    { cacheKey: 'b'.repeat(64), url: '/c.wav', recommendedSharedMusicGain: 0 },
    { cacheKey: 'b'.repeat(64), url: '/c.wav', recommendedSharedMusicGain: 0.8 },
  ])('drops incompatible optional C while preserving canonical four-track playback: %j', async (melody) => {
    const data = { ...manifest(), melody }
    http.get.mockResolvedValue({ data })
    const result = await getStemManifest('song', signal)
    expect(result.melody).toBeUndefined()
    expect(result.melodyError).toMatch(/四轨仍可正常使用/)
    expect(result.cacheKey).toBe(data.cacheKey)
    expect(stemUrls(result)).toEqual(stemUrls(manifest()))
  })
})
