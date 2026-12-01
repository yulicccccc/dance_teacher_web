import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MusicSeparation from '../src/components/MusicSeparation'
import type { useStemMusic } from '../src/stems/useStemMusic'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
describe('Music Separation controls', () => {
  let root: Root
  let host: HTMLDivElement
  let music: ReturnType<typeof useStemMusic>
  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    music = { job: { status: 'ready', enabled: true, melody: { status: 'queued' } }, manifest: {
      schemaVersion: 1, cacheKey: 'a'.repeat(64),
      timeline: { duration: 10, sampleRate: 44100, channels: 2, frameCount: 441000 },
      recommendedSharedMusicGain: 0.8, urls: {},
    },
      source: 'original', enabled: { vocals: true, drums: true, bass: false, other: true }, focused: null,
      melody: false, switching: false, recordingBusy: false, audioError: null,
      selectSource: vi.fn().mockResolvedValue(undefined), toggleStem: vi.fn(), focusStem: vi.fn(),
      selectMelody: vi.fn().mockResolvedValue(undefined), listenOnlyMelody: vi.fn().mockResolvedValue(undefined),
      retry: vi.fn().mockResolvedValue(undefined), setRecordingBusy: vi.fn() }
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })
  const render = () => act(() => root.render(createElement(MusicSeparation, { music })))
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === text)!
  it('exposes Original, Separated, four independent switches, and Focus for every stem', () => {
    render()
    act(() => button('分离音轨').click())
    expect(music.selectSource).toHaveBeenCalledWith('separated')
    const names = ['人声', '鼓点', '低音', '其他伴奏']
    const switches = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
    const canonical = switches.filter(input => names.includes(input.closest('label')?.textContent ?? ''))
    expect(canonical).toHaveLength(4)
    expect(canonical.map(input => input.closest('label')?.textContent)).toEqual(names)
    const cSource = switches.filter(input => input.closest('label')?.textContent === '音律突出（C）')
    expect(cSource).toHaveLength(1)
    expect(switches).toHaveLength(canonical.length + cSource.length)
    expect(cSource[0].disabled).toBe(true)
    expect(cSource[0].checked).toBe(false)
    expect(button('只听音律').disabled).toBe(true)
    for (const name of names) {
      const focus = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}突出"]`)!
      expect(focus).not.toBeNull()
      act(() => focus.click())
    }
    expect(music.focusStem).toHaveBeenNthCalledWith(3, 'bass')
    expect(host.textContent).toContain('分离音轨时，全部取消会让音乐静音')
  })
  it('enables the separate C source selector only when its optional cached asset is available', () => {
    music.manifest!.melody = { cacheKey: 'b'.repeat(64), url: '/c.wav', recommendedSharedMusicGain: 0.6 }
    music.job.melody = { status: 'ready' }
    render()
    const cSource = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
      .find(input => input.closest('label')?.textContent === '音律突出（C）')!
    expect(cSource.disabled).toBe(false)
    expect(button('只听音律').disabled).toBe(false)
    act(() => cSource.click())
    expect(music.selectMelody).toHaveBeenCalledWith(true)
    expect(music.toggleStem).not.toHaveBeenCalled()
  })
  it('locks only source changes during recording, not mute and Focus', () => {
    music.recordingBusy = true
    music.source = 'separated'
    render()
    expect(button('原曲').disabled).toBe(true)
    expect(button('分离音轨').disabled).toBe(true)
    const checkbox = host.querySelector<HTMLInputElement>('input[type=checkbox]')!
    expect(checkbox.disabled).toBe(false)
    act(() => checkbox.click())
    expect(music.toggleStem).toHaveBeenCalledWith('vocals')
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="鼓点突出"]')!.disabled).toBe(false)
  })
  it('shows background processing while Original stays available and allows cancelling a pending handoff', () => {
    music.job = { status: 'separating', enabled: true, deferredForPractice: true }
    music.manifest = null
    render()
    expect(host.textContent).toContain('练习期间暂停处理')
    expect(button('原曲').disabled).toBe(false)
    expect(button('分离音轨').disabled).toBe(true)
    music.manifest = {} as NonNullable<typeof music.manifest>
    music.switching = true
    render()
    expect(button('准备音轨…').disabled).toBe(true)
    expect(button('原曲').disabled).toBe(false)
  })
})
