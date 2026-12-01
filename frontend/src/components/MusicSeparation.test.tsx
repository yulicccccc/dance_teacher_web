import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MusicSeparation from './MusicSeparation'
import type { useStemMusic } from '../stems/useStemMusic'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Music Separation C derivative controls', () => {
  let root: Root
  let host: HTMLDivElement
  let music: ReturnType<typeof useStemMusic>
  const button = (text: string) => Array.from(host.querySelectorAll('button'))
    .find(element => element.textContent === text)!
  const cInput = () => Array.from(host.querySelectorAll('input'))
    .find(element => element.closest('label')?.textContent?.includes('音律突出（C）'))!
  function render() { act(() => root.render(<MusicSeparation music={music} />)) }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    music = {
      job: { status: 'ready', enabled: true, melody: { status: 'ready' } },
      manifest: {
        schemaVersion: 1, cacheKey: 'a'.repeat(64),
        timeline: { duration: 10, frameCount: 441000, sampleRate: 44100, channels: 2 },
        recommendedSharedMusicGain: 0.8, urls: {},
        melody: { cacheKey: 'b'.repeat(64), url: '/c.wav', recommendedSharedMusicGain: 0.6 },
      },
      source: 'separated', enabled: { vocals: true, drums: true, bass: true, other: true },
      focused: null, melody: false, switching: false, recordingBusy: false, audioError: null,
      selectSource: vi.fn(), selectMelody: vi.fn(), listenOnlyMelody: vi.fn(),
      toggleStem: vi.fn(), focusStem: vi.fn(), retry: vi.fn(), setRecordingBusy: vi.fn(),
    }
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  it('keeps four canonical controls and adds an optional source choice rather than a fifth stem', () => {
    render()
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(5)
    expect(host.textContent).toContain('不保证纯主旋律')
    act(() => cInput().click())
    expect(music.selectMelody).toHaveBeenCalledWith(true)
    act(() => button('只听音律').click())
    expect(music.listenOnlyMelody).toHaveBeenCalledOnce()
    expect(music.toggleStem).not.toHaveBeenCalled()
  })

  it('locks C source/preset during recording while independent mute and Focus remain available', () => {
    music.recordingBusy = true
    render()
    expect(cInput().disabled).toBe(true)
    expect(button('只听音律').disabled).toBe(true)
    expect(button('原曲').disabled).toBe(true)
    const vocal = host.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(vocal.disabled).toBe(false)
    act(() => vocal.click())
    expect(music.toggleStem).toHaveBeenCalledWith('vocals')
    const focus = host.querySelector('button[aria-label="鼓点突出"]') as HTMLButtonElement
    expect(focus.disabled).toBe(false)
    act(() => focus.click())
    expect(music.focusStem).toHaveBeenCalledWith('drums')
  })

  it('a failed derivative offers only its retry while existing four stems stay available', () => {
    music.manifest = { ...music.manifest!, melody: undefined }
    music.job.melody = { status: 'failed', error: 'transient' }
    render()
    expect(cInput().disabled).toBe(true)
    expect(button('只听音律').disabled).toBe(true)
    expect(button('分离音轨').disabled).toBe(false)
    expect(host.textContent).toContain('四轨仍可使用')
    act(() => button('重试音律').click())
    expect(music.retry).toHaveBeenCalledOnce()
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })
})
