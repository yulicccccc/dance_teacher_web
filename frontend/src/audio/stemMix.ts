export const STEM_NAMES = ['vocals', 'drums', 'bass', 'other'] as const
export type StemName = (typeof STEM_NAMES)[number]
export type StemEnabledMap = Record<StemName, boolean>

export const DEFAULT_STEM_ENABLED: StemEnabledMap = {
  vocals: true,
  drums: true,
  bass: true,
  other: true,
}

// Focus is deliberately not Solo. Keep the enabled musical context faintly
// audible and leave the stored checkbox selection untouched.
export const FOCUS_CONTEXT_GAIN = 0.3

export function getStemGains(
  enabled: StemEnabledMap,
  focused: StemName | null,
): Record<StemName, number> {
  return Object.fromEntries(
    STEM_NAMES.map((name) => [
      name,
      name === focused ? 1 : enabled[name] ? (focused ? FOCUS_CONTEXT_GAIN : 1) : 0,
    ]),
  ) as Record<StemName, number>
}
