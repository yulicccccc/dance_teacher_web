// Beat counts and section navigation must remain distinct on long lessons.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import BeatOverlay from '../src/components/BeatOverlay'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
function setup(opts: { mirror?: boolean; onDotClick?: (i: number) => void; total?: number; currentSegment?: number; beatIndex?: number; pulse?: boolean }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  roots.push(root)
  act(() => {
    root.render(
      <BeatOverlay
        beatIndex={opts.beatIndex ?? 3}
        pulse={opts.pulse ?? false}
        total={opts.total ?? 8}
        currentSegment={opts.currentSegment}
        mirror={opts.mirror}
        onDotClick={opts.onDotClick}
      />,
    )
  })
  return { container, root }
}

describe('BeatOverlay', () => {
  afterEach(() => {
    act(() => {
      for (const root of roots.splice(0)) root.unmount()
    })
    document.body.innerHTML = ''
  })

  it('renders eight passive beat dots without requiring section navigation', () => {
    const { container } = setup({})
    const dots = container.querySelectorAll('[data-beat-dot]')
    expect(dots.length).toBe(8)
    expect(container.querySelector('[data-testid="section-navigation"]')).toBeNull()
    act(() => {
      ;(dots[2] as HTMLElement).click()
    })
  })

  it('keeps count and beat dots unmirrored when mirror is false', () => {
    const { container } = setup({ mirror: false })
    expect((container.querySelector('[data-testid="beat-count-mirror"]') as HTMLElement).style.transform).toBe('none')
    expect((container.querySelector('[data-testid="beat-dots"]') as HTMLElement).style.transform).toBe('none')
  })

  it('mirrors only the count and eight-beat row, not the wide navigation layout', () => {
    const { container } = setup({ mirror: true, total: 71, onDotClick: vi.fn() })
    const box = container.firstChild as HTMLElement
    expect(box.style.transform).toBe('')
    expect((container.querySelector('[data-testid="beat-count-mirror"]') as HTMLElement).style.transform).toBe('scaleX(-1)')
    expect((container.querySelector('[data-testid="beat-dots"]') as HTMLElement).style.transform).toBe('scaleX(-1)')
    expect((container.querySelector('[data-testid="section-navigation"]') as HTMLElement).style.transform).toBe('')
  })

  it('calls onDotClick with the original zero-based section index', () => {
    const onDotClick = vi.fn()
    const { container } = setup({ onDotClick })
    const dots = container.querySelectorAll('.rounded-full')
    act(() => {
      ;(dots[0] as HTMLElement).click()
    })
    act(() => {
      ;(dots[5] as HTMLElement).click()
    })
    expect(onDotClick).toHaveBeenCalledTimes(2)
    expect(onDotClick).toHaveBeenNthCalledWith(1, 0)
    expect(onDotClick).toHaveBeenNthCalledWith(2, 5)
  })

  it('clickable sections keep pointer-events auto while the overlay stays none', () => {
    const onDotClick = vi.fn()
    const { container } = setup({ onDotClick })
    const dots = container.querySelectorAll('.rounded-full')
    const dot = dots[3] as HTMLElement
    expect(getComputedStyle(dot).pointerEvents).toBe('auto')
  })

  it('anchors a bounded counter at the top right even with 71 sections', () => {
    const { container } = setup({ total: 71, mirror: true, currentSegment: 19, onDotClick: vi.fn() })
    const box = container.firstChild as HTMLElement
    expect(box.classList.contains('top-0')).toBe(true)
    expect(box.classList.contains('right-0')).toBe(true)
    expect(box.classList.contains('left-0')).toBe(false)
    expect(box.classList.contains('items-end')).toBe(true)
    expect(box.style.maxWidth).toBe('100%')
    expect(box.style.boxSizing).toBe('border-box')
    const nav = container.querySelector('[data-testid="section-navigation"]') as HTMLElement
    expect(nav.style.width).toBe('100%')
    expect(nav.style.maxWidth).toBe('100%')
    expect(nav.style.overflowX).toBe('auto')
    expect(container.querySelector('[data-testid="beat-count"]')?.textContent).toBe('3')
  })

  it('highlights beat 8 independently from selected section 19', () => {
    const { container } = setup({ total: 71, beatIndex: 8, currentSegment: 19, onDotClick: vi.fn() })
    const beats = container.querySelectorAll('[data-beat-dot]')
    expect(beats.length).toBe(8)
    expect([...beats].filter(dot => dot.getAttribute('data-active') === 'true')).toEqual([beats[7]])
    const sections = container.querySelectorAll('[data-testid="section-navigation"] button')
    expect(sections.length).toBe(71)
    expect([...sections].filter(dot => dot.getAttribute('aria-current') === 'true')).toEqual([sections[18]])
    expect(container.textContent).toContain('19/71')
  })

  it('keeps first and last of all 71 section jumps available without beat-dot navigation', () => {
    const onDotClick = vi.fn()
    const { container } = setup({ total: 71, onDotClick })
    const sections = container.querySelectorAll('[data-testid="section-navigation"] button')
    act(() => {
      ;(sections[0] as HTMLElement).click()
      ;(sections[70] as HTMLElement).click()
      ;(container.querySelector('[data-beat-dot="3"]') as HTMLElement).click()
    })
    expect(onDotClick.mock.calls).toEqual([[0], [70]])
    expect((sections[70] as HTMLElement).getAttribute('aria-label')).toBe('跳到第 71 小节')
    expect(getComputedStyle(sections[70]).flexShrink).toBe('0')
  })

  it('does not bubble section clicks or double-clicks into video gestures', () => {
    const onDotClick = vi.fn()
    const { container } = setup({ total: 71, onDotClick })
    const click = vi.fn()
    const doubleClick = vi.fn()
    // Observe outside React's delegated root, as an actual video ancestor is.
    const ancestor = document.createElement('div')
    container.before(ancestor)
    ancestor.append(container)
    ancestor.addEventListener('click', click)
    ancestor.addEventListener('dblclick', doubleClick)
    const last = container.querySelector('[aria-label="跳到第 71 小节"]') as HTMLElement
    act(() => {
      last.click()
      last.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    expect(onDotClick).toHaveBeenCalledWith(70)
    expect(click).not.toHaveBeenCalled()
    expect(doubleClick).not.toHaveBeenCalled()
  })
})
