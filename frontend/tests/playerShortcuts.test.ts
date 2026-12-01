import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchPlayerShortcut, type PlayerShortcutActions } from '../src/utils/playerShortcuts'

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function sendKey(key: string, init: KeyboardEventInit = {}, actions: PlayerShortcutActions = {}, target: Element = document.body) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  let handled: boolean | undefined
  document.addEventListener('keydown', (input) => { handled = dispatchPlayerShortcut(input, actions) }, { once: true })
  target.dispatchEvent(event)
  return { event, handled }
}

describe('page-level player shortcut dispatch', () => {
  it.each([
    ['r', { metaKey: true }], ['r', { ctrlKey: true }], ['f', { altKey: true }],
    ['j', { ctrlKey: true }], ['Enter', { ctrlKey: true }],
    ['f', { metaKey: true }], ['j', { metaKey: true, shiftKey: true }],
  ] as const)('preserves browser or operating-system combinations: %s %j', (key, init) => {
    const callback = vi.fn()
    const { event, handled } = sendKey(key, init, {
      onToggleLoop: callback, onFullscreen: callback, onJumpToTime: callback,
    })
    expect(handled).toBe(false)
    expect(event.defaultPrevented).toBe(false)
    expect(callback).not.toHaveBeenCalled()
  })

  it('claims only the explicit Mac fullscreen and jump aliases', () => {
    const onFullscreen = vi.fn()
    const onJumpToTime = vi.fn()
    const actions = { onFullscreen, onJumpToTime }
    expect(sendKey('Enter', { metaKey: true }, actions).handled).toBe(true)
    expect(sendKey('f', { metaKey: true, ctrlKey: true }, actions).handled).toBe(true)
    expect(sendKey('j', { metaKey: true }, actions).handled).toBe(true)
    expect(onFullscreen).toHaveBeenCalledTimes(2)
    expect(onJumpToTime).toHaveBeenCalledOnce()
  })

  it('ignores composition events and legacy IME key code 229', () => {
    const stepBeat = vi.fn()
    expect(sendKey('，', { code: 'Comma', isComposing: true }, { stepBeat }).handled).toBe(false)
    const event = new KeyboardEvent('keydown', { key: '.', code: 'Period', keyCode: 229, cancelable: true })
    expect(dispatchPlayerShortcut(event, { stepBeat })).toBe(false)
    expect(event.defaultPrevented).toBe(false)
    expect(stepBeat).not.toHaveBeenCalled()
  })

  it.each([
    '<input>', '<textarea></textarea>', '<select></select>',
    '<div role="textbox"><span></span></div>', '<div role="combobox"><span></span></div>',
    '<div contenteditable="true"><span></span></div>',
  ])('does not intercept editing surfaces: %s', (markup) => {
    document.body.innerHTML = markup
    const target = document.querySelector('span') ?? document.body.firstElementChild!
    const onTogglePlay = vi.fn()
    const result = sendKey('k', {}, { onTogglePlay }, target)
    expect(result.handled).toBe(false)
    expect(result.event.defaultPrevented).toBe(false)
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('keeps timeline navigation native while comma/period remain beat shortcuts', () => {
    const slider = document.createElement('div')
    slider.setAttribute('role', 'slider')
    document.body.append(slider)
    const stepBeat = vi.fn()
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']) {
      const result = sendKey(key, {}, { stepBeat }, slider)
      expect(result.handled).toBe(false)
      expect(result.event.defaultPrevented).toBe(false)
    }
    sendKey('，', { code: 'Comma' }, { stepBeat }, slider)
    sendKey('。', { code: 'Period' }, { stepBeat }, slider)
    expect(stepBeat.mock.calls).toEqual([[-1, 'preserve'], [1, 'preserve']])
  })

  it.each(['button', 'a', 'div'])('preserves Space/Enter on focused native or semantic buttons: %s', (tag) => {
    const control = document.createElement(tag)
    if (tag === 'a') control.setAttribute('href', '#')
    if (tag === 'div') control.setAttribute('role', 'button')
    document.body.append(control)
    const onTogglePlay = vi.fn()
    for (const key of [' ', 'Enter']) {
      const result = sendKey(key, {}, { onTogglePlay }, control)
      expect(result.handled).toBe(false)
      expect(result.event.defaultPrevented).toBe(false)
    }
    expect(sendKey('k', {}, { onTogglePlay }, control).handled).toBe(true)
    expect(onTogglePlay).toHaveBeenCalledOnce()
  })

  it.each(['dialog', 'alertdialog', 'menu', 'listbox'])('suppresses underlying practice commands for open %s surfaces', (role) => {
    const surface = document.createElement('div')
    surface.setAttribute('role', role)
    document.body.append(surface)
    const onTogglePlay = vi.fn()
    expect(sendKey('k', {}, { onTogglePlay }).handled).toBe(false)
    expect(onTogglePlay).not.toHaveBeenCalled()
    surface.setAttribute('aria-hidden', 'true')
    expect(sendKey('k', {}, { onTogglePlay }).handled).toBe(true)
    expect(onTogglePlay).toHaveBeenCalledOnce()
  })

  it('does not control the hidden teacher while a native review video exists', () => {
    const video = document.createElement('video')
    video.controls = true
    video.dataset.playerShortcuts = 'native'
    document.body.append(video)
    const onTogglePlay = vi.fn()
    expect(sendKey('k', {}, { onTogglePlay }).handled).toBe(false)
    expect(sendKey('k', {}, { onTogglePlay }, video).handled).toBe(false)
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('allows repeat navigation but does not repeat state toggles', () => {
    const stepBeat = vi.fn()
    const onAdjustPlaybackRate = vi.fn()
    const onNextSegment = vi.fn()
    const onTogglePlay = vi.fn()
    const onToggleLoop = vi.fn()
    const actions = { stepBeat, onAdjustPlaybackRate, onNextSegment, onTogglePlay, onToggleLoop }
    sendKey('.', { code: 'Period', repeat: true }, actions)
    sendKey('>', { code: 'Period', shiftKey: true, repeat: true }, actions)
    sendKey('ArrowRight', { shiftKey: true, repeat: true }, actions)
    sendKey('k', { repeat: true }, actions)
    sendKey('r', { repeat: true }, actions)
    expect(stepBeat).toHaveBeenCalledWith(1, 'preserve')
    expect(onAdjustPlaybackRate).toHaveBeenCalledWith(1)
    expect(onNextSegment).toHaveBeenCalledOnce()
    expect(onTogglePlay).not.toHaveBeenCalled()
    expect(onToggleLoop).not.toHaveBeenCalled()
  })

  it('uses the existing six loop actions without changing their mapping', () => {
    const onSelectLoopMode = vi.fn()
    for (let digit = 1; digit <= 6; digit++) {
      sendKey(String(digit), { code: `Digit${digit}` }, { onSelectLoopMode })
    }
    expect(onSelectLoopMode.mock.calls).toEqual([
      ['current'], ['front'], ['back'], ['single'], ['multi'], ['ab'],
    ])
  })

  it('does not consume disabled, already-handled or callback-free commands', () => {
    const onTogglePlay = vi.fn()
    const beforeAction = vi.fn()
    expect(sendKey('k', {}, { enabled: false, onTogglePlay, beforeAction }).handled).toBe(false)
    expect(sendKey('k', {}, { beforeAction }).handled).toBe(false)
    const prevented = new KeyboardEvent('keydown', { key: 'k', cancelable: true })
    prevented.preventDefault()
    expect(dispatchPlayerShortcut(prevented, { onTogglePlay, beforeAction })).toBe(false)
    expect(beforeAction).not.toHaveBeenCalled()
    expect(onTogglePlay).not.toHaveBeenCalled()
  })

  it('cancels the pending click before executing a claimed command', () => {
    const sequence: string[] = []
    const result = sendKey('k', {}, {
      beforeAction: () => sequence.push('cancel pending click'),
      onTogglePlay: () => sequence.push('toggle once'),
    })
    expect(result.event.defaultPrevented).toBe(true)
    expect(sequence).toEqual(['cancel pending click', 'toggle once'])
  })
})
