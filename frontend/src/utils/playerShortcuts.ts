import type { BeatStepBehavior } from '../hooks/useBeatSync'
import type { LoopMode } from '../store/lessonStore'

export interface PlayerShortcutActions {
  enabled?: boolean
  beforeAction?: () => void
  onTogglePlay?: () => void
  stepBeat?: (direction: 1 | -1, behavior?: BeatStepBehavior) => void
  onPrevSegment?: () => void
  onNextSegment?: () => void
  onAdjustPlaybackRate?: (direction: 1 | -1) => void
  onResetPlaybackRate?: () => void
  onToggleLoop?: () => void
  onSelectLoopMode?: (mode: LoopMode) => void
  onSetA?: () => void
  onSetB?: () => void
  onClearAB?: () => void
  onToggleMirror?: () => void
  onToggleBeatMirror?: () => void
  onToggleVoice?: () => void
  onToggleMetronome?: () => void
  onToggleLearned?: () => void
  onShowShortcuts?: () => void
  onFullscreen?: () => void
  onExitFullscreen?: () => void
  onJumpToTime?: () => void
}

/** A single page-level dispatcher; editable/native controls keep their keys. */
export function dispatchPlayerShortcut(event: KeyboardEvent, actions: PlayerShortcutActions): boolean {
  if (actions.enabled === false || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('input, textarea, select, [role="textbox"], [role="combobox"], [contenteditable]:not([contenteditable="false"])')) return false
  const blockingSurface = Array.from(document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], video[data-player-shortcuts="native"]',
  )).some((element) => !element.closest('[hidden], [aria-hidden="true"]'))
  if (blockingSurface || target?.closest('video[controls]')) return false

  const key = event.key.toLowerCase()
  let callback: (() => void) | undefined
  let repeat = false
  // Explicit compatible Mac aliases, not blanket capture of Cmd/Ctrl keys.
  if (event.metaKey && !event.altKey && !event.shiftKey &&
    ((!event.ctrlKey && key === 'enter') || (event.ctrlKey && key === 'f'))) {
    callback = actions.onFullscreen
  } else if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && key === 'j') {
    callback = actions.onJumpToTime
  } else {
    if (event.metaKey || event.ctrlKey || event.altKey) return false
    if (target?.closest('[role="slider"]') &&
      ['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end'].includes(key)) return false
    if (target?.closest('button, a[href], [role="button"]') && (key === ' ' || key === 'enter')) return false
    if (key === ' ' || key === 'enter' || key === 'k') callback = actions.onTogglePlay
    else if (event.shiftKey && (event.code === 'Comma' || key === '<' || key === '《')) {
      if (actions.onAdjustPlaybackRate) callback = () => actions.onAdjustPlaybackRate!(-1)
      repeat = true
    } else if (event.shiftKey && (event.code === 'Period' || key === '>' || key === '》')) {
      if (actions.onAdjustPlaybackRate) callback = () => actions.onAdjustPlaybackRate!(1)
      repeat = true
    } else if ((event.shiftKey && key === 'arrowleft') ||
      (!event.shiftKey && (event.code === 'BracketLeft' || key === '[' || key === '【'))) {
      callback = actions.onPrevSegment; repeat = true
    } else if ((event.shiftKey && key === 'arrowright') ||
      (!event.shiftKey && (event.code === 'BracketRight' || key === ']' || key === '】'))) {
      callback = actions.onNextSegment; repeat = true
    } else if (!event.shiftKey && (event.code === 'Comma' || key === ',' || key === '，' || key === 'arrowleft')) {
      if (actions.stepBeat) callback = () => actions.stepBeat!(-1, 'preserve')
      repeat = true
    } else if (!event.shiftKey && (event.code === 'Period' || key === '.' || key === '。' || key === 'arrowright')) {
      if (actions.stepBeat) callback = () => actions.stepBeat!(1, 'preserve')
      repeat = true
    } else if (event.code === 'Minus' || event.code === 'NumpadSubtract' || key === '-') {
      if (actions.onAdjustPlaybackRate) callback = () => actions.onAdjustPlaybackRate!(-1)
      repeat = true
    } else if (event.code === 'Equal' || event.code === 'NumpadAdd' || key === '=' || key === '+') {
      if (actions.onAdjustPlaybackRate) callback = () => actions.onAdjustPlaybackRate!(1)
      repeat = true
    } else if (event.code === 'Digit0' || event.code === 'Numpad0' || key === '0') callback = actions.onResetPlaybackRate
    else if (key === 'r') callback = actions.onToggleLoop
    else if (key === 'm') callback = event.shiftKey ? actions.onToggleBeatMirror : actions.onToggleMirror
    else if (key === 'c') callback = event.shiftKey ? actions.onToggleMetronome : actions.onToggleVoice
    else if (key === 'd') callback = actions.onToggleLearned
    else if (key === 'a') callback = actions.onSetA
    else if (key === 'b') callback = actions.onSetB
    else if (key === 'x') callback = actions.onClearAB
    else if (key === 'f') callback = actions.onFullscreen
    else if (key === 'escape') callback = actions.onExitFullscreen
    else if (key === '?') callback = actions.onShowShortcuts
    else {
      const digit = !event.shiftKey && event.code.match(/^(?:Digit|Numpad)([1-6])$/)
      if (digit && actions.onSelectLoopMode) {
        const modes: LoopMode[] = ['current', 'front', 'back', 'single', 'multi', 'ab']
        callback = () => actions.onSelectLoopMode!(modes[Number(digit[1]) - 1])
      }
    }
  }
  if (!callback) return false
  event.preventDefault()
  actions.beforeAction?.()
  if (!event.repeat || repeat) callback()
  return true
}
