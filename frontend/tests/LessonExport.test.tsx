import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LessonExport from '../src/components/LessonExport'
import { downloadLessonExport, isLessonExportEnabled, prepareLessonExport } from '../src/api/lessonExport'
import { canExportLessonInBrowser, exportLessonInBrowser } from '../src/export/browserLessonExport'

vi.mock('../src/api/lessonExport', () => ({
  isLessonExportEnabled: vi.fn(),
  prepareLessonExport: vi.fn(),
  downloadLessonExport: vi.fn(),
}))

vi.mock('../src/export/browserLessonExport', () => ({
  canExportLessonInBrowser: vi.fn(),
  exportLessonInBrowser: vi.fn(),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('independent lesson MP4 export', () => {
  let root: Root
  let container: HTMLDivElement
  const file = new Blob(['test'], { type: 'video/mp4' })
  const beats = [{ time: 0.5, count: 7 }, { time: 1, count: 8 }, { time: 1.5, count: 1 }]

  const props = (): ComponentProps<typeof LessonExport> => ({
    taskId: 'lesson-a',
    videoName: '舞蹈.mov',
    videoSrc: '/api/v1/video/lesson-a',
    segments: [
      { index: 1, startBeat: 7, startTime: 0, endTime: 1.5, type: 'dance', beats: [0.5, 1] },
      { index: 2, startTime: 1.5, endTime: 2, type: 'dance', beats: [1.5] },
    ],
    mirror: true,
    beatMirror: false,
    playbackRate: 0.8,
    metronomeEnabled: true,
    metronome: { sound: 'wood', rate: 'double', volume: 0.3, midpoints: [0.75, 1.25, 1.75] },
    voiceEnabled: true,
    voiceVolume: 0.4,
    music: {
      manifest: { melody: {} } as ComponentProps<typeof LessonExport>['music']['manifest'],
      enabled: { vocals: false, drums: true, bass: false, other: true },
      source: 'separated', focused: 'drums', melody: true, recordingBusy: false, switching: false,
    },
  })

  function button(label: string) {
    const node = Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)
    if (!node) throw new Error('Missing button: ' + label)
    return node
  }

  function input(label: string) {
    const node = Array.from(document.querySelectorAll('label')).find(item => item.textContent?.trim() === label)
    if (!node?.querySelector('input')) throw new Error('Missing input: ' + label)
    return node.querySelector('input')!
  }

  async function open(config = props()) {
    await act(async () => root.render(<LessonExport {...config} />))
    act(() => button('导出当前视频 MP4').click())
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isLessonExportEnabled).mockResolvedValue(true)
    vi.mocked(prepareLessonExport).mockResolvedValue(file)
    vi.mocked(canExportLessonInBrowser).mockReturnValue(false)
    vi.mocked(exportLessonInBrowser).mockResolvedValue(file)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('starts with current practice choices and preserves the leading partial phrase', async () => {
    vi.mocked(canExportLessonInBrowser).mockReturnValue(true)
    const current = props()
    await open(current)
    expect(input('数拍（画面显示 1–8）').checked).toBe(true)
    expect(input('节拍器').checked).toBe(true)
    expect(input('口令').checked).toBe(true)
    expect(input('视频镜面').checked).toBe(true)
    expect(input('拍数镜面').checked).toBe(false)
    expect(input('伴奏用音律 C').checked).toBe(true)
    await act(async () => button('开始导出').click())
    expect(prepareLessonExport).toHaveBeenCalledWith('lesson-a', {
      beats, showCounts: true, mirror: true, beatMirror: false, playbackRate: 0.8,
      music: { source: 'separated', gains: { vocals: 0, drums: 1, bass: 0, other: 0.3 }, melody: true },
      metronome: current.metronome, voice: { volume: 0.4 },
    })
    expect(downloadLessonExport).toHaveBeenCalledWith(file, '舞蹈.mov')
    expect(exportLessonInBrowser).not.toHaveBeenCalled()
  })

  it('changes independent selections while leaving the actual practice mix untouched', async () => {
    const current = props()
    await open(current)
    act(() => input('数拍（画面显示 1–8）').click())
    act(() => input('口令').click())
    act(() => input('鼓点').click())
    act(() => input('低音').click())
    await act(async () => button('开始导出').click())
    expect(prepareLessonExport).toHaveBeenCalledWith('lesson-a', {
      beats, showCounts: false, mirror: true, beatMirror: false, playbackRate: 0.8,
      music: { source: 'separated', gains: { vocals: 0, drums: 0, bass: 1, other: 1 }, melody: true },
      metronome: current.metronome,
    })
    expect(current.music.enabled).toEqual({ vocals: false, drums: true, bass: false, other: true })
    expect(current.music.focused).toBe('drums')
  })

  it('can export the picture without any selected audio or counts', async () => {
    await open()
    for (const label of ['数拍（画面显示 1–8）', '节拍器', '口令', '音乐', '视频镜面']) {
      act(() => input(label).click())
    }
    await act(async () => button('开始导出').click())
    expect(prepareLessonExport).toHaveBeenCalledWith('lesson-a', {
      beats: [], showCounts: false, mirror: false, beatMirror: false, playbackRate: 0.8,
      music: { source: 'none' },
    })
  })

  it('allows original audio but disables unavailable stems, then displays a backend failure', async () => {
    const current = props()
    current.music = { ...current.music, source: 'original', manifest: null }
    vi.mocked(prepareLessonExport).mockRejectedValue(new Error('暂时无法生成 MP4'))
    await open(current)
    expect(input('分离音轨').disabled).toBe(true)
    await act(async () => button('开始导出').click())
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('暂时无法生成 MP4')
    expect(downloadLessonExport).not.toHaveBeenCalled()
    expect(vi.mocked(prepareLessonExport).mock.calls[0][1].music).toEqual({ source: 'original' })
  })

  it('explains the missing browser capability instead of offering a non-MP4 fallback', async () => {
    vi.mocked(isLessonExportEnabled).mockResolvedValue(false)
    await act(async () => root.render(<LessonExport {...props()} />))
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).toContain('当前浏览器不支持 MP4 导出')
  })

  it('uses browser MP4 with the original track and the same practice options, ignoring stale stems', async () => {
    vi.mocked(isLessonExportEnabled).mockResolvedValue(false)
    vi.mocked(canExportLessonInBrowser).mockReturnValue(true)
    const current = props()
    await open(current)
    expect(input('音乐').checked).toBe(true)
    expect(document.querySelector('[aria-label="导出音乐来源"]')).toBeNull()
    expect(document.body.textContent).toContain('网页支持原曲或不加音乐')
    await act(async () => button('开始导出').click())
    expect(exportLessonInBrowser).toHaveBeenCalledWith(current.videoSrc, {
      beats, showCounts: true, mirror: true, beatMirror: false, playbackRate: 0.8,
      music: { source: 'original' }, metronome: current.metronome, voice: { volume: 0.4 },
    }, { signal: expect.any(AbortSignal), onProgress: expect.any(Function) })
    expect(prepareLessonExport).not.toHaveBeenCalled()
    expect(downloadLessonExport).toHaveBeenCalledWith(file, current.videoName)
  })

  it('shows browser progress, allows a silent export, and discards cancelled output', async () => {
    vi.mocked(isLessonExportEnabled).mockResolvedValue(false)
    vi.mocked(canExportLessonInBrowser).mockReturnValue(true)
    let resolve!: (blob: Blob) => void
    const pending = new Promise<Blob>(done => { resolve = done })
    vi.mocked(exportLessonInBrowser).mockImplementationOnce((_src, _request, { onProgress }) => {
      onProgress?.(0.45)
      return pending
    })
    await open()
    act(() => input('音乐').click())
    act(() => button('开始导出').click())
    const [, request, options] = vi.mocked(exportLessonInBrowser).mock.calls[0]
    expect(request.music).toEqual({ source: 'none' })
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('45')
    expect(document.body.textContent).toContain('请保持本标签页在前台')
    act(() => button('取消导出').click())
    expect(options.signal.aborted).toBe(true)
    await act(async () => resolve(file))
    expect(downloadLessonExport).not.toHaveBeenCalled()
    expect(button('导出当前视频 MP4').disabled).toBe(false)
  })

  it('aborts outstanding browser export when the lesson changes', async () => {
    vi.mocked(isLessonExportEnabled).mockResolvedValue(false)
    vi.mocked(canExportLessonInBrowser).mockReturnValue(true)
    let resolve!: (blob: Blob) => void
    vi.mocked(exportLessonInBrowser).mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await open()
    act(() => button('开始导出').click())
    const { signal } = vi.mocked(exportLessonInBrowser).mock.calls[0][2]
    await act(async () => root.render(<LessonExport {...props()} taskId="lesson-b" videoSrc="/api/v1/video/lesson-b" />))
    expect(signal.aborted).toBe(true)
    await act(async () => resolve(file))
    expect(downloadLessonExport).not.toHaveBeenCalled()
    expect(button('导出当前视频 MP4').disabled).toBe(false)
  })
})
