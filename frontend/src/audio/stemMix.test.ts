import { describe, expect, it } from 'vitest'
import { DEFAULT_STEM_ENABLED, getStemGains } from './stemMix'

describe('stem checkbox and Focus gains', () => {
  it('supports arbitrary stem combinations and all-muted music silence', () => {
    expect(getStemGains({ vocals: false, drums: true, bass: true, other: false }, null))
      .toEqual({ vocals: 0, drums: 1, bass: 1, other: 0 })
    expect(getStemGains({ vocals: false, drums: false, bass: false, other: false }, null))
      .toEqual({ vocals: 0, drums: 0, bass: 0, other: 0 })
  })

  it('Focus preserves context rather than Soloing, and never edits the stored mask', () => {
    const enabled = { vocals: true, drums: true, bass: false, other: true }
    expect(getStemGains(enabled, 'drums')).toEqual({ vocals: 0.3, drums: 1, bass: 0, other: 0.3 })
    expect(getStemGains(enabled, null)).toEqual({ vocals: 1, drums: 1, bass: 0, other: 1 })
    expect(enabled).toEqual({ vocals: true, drums: true, bass: false, other: true })
  })

  it('can temporarily Focus a disabled stem without changing its prior selection', () => {
    const enabled = { ...DEFAULT_STEM_ENABLED, vocals: false }
    expect(getStemGains(enabled, 'vocals')).toEqual({ vocals: 1, drums: 0.3, bass: 0.3, other: 0.3 })
    expect(getStemGains(enabled, null).vocals).toBe(0)
  })
})
