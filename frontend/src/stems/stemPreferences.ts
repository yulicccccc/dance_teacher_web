import { STEM_NAMES, type StemEnabledMap } from '../audio/stemMix'

export const STEM_MIX_STORAGE_KEY = 'dance-teacher:stem-mix:v1'
export const allStemsEnabled = (): StemEnabledMap => ({ vocals: true, drums: true, bass: true, other: true })

export function readStemPreference(identity: string): StemEnabledMap {
  try {
    const value = JSON.parse(localStorage.getItem(STEM_MIX_STORAGE_KEY) ?? '{}')[identity]
    if (value && STEM_NAMES.every(name => typeof value[name] === 'boolean')) {
      return Object.fromEntries(STEM_NAMES.map(name => [name, value[name]])) as StemEnabledMap
    }
  } catch { /* private storage is optional */ }
  return allStemsEnabled()
}
export function saveStemPreference(identity: string, enabled: StemEnabledMap): void {
  try {
    let previous: unknown = {}
    try { previous = JSON.parse(localStorage.getItem(STEM_MIX_STORAGE_KEY) ?? '{}') } catch { /* recover damaged optional preferences */ }
    const base = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
    localStorage.setItem(STEM_MIX_STORAGE_KEY, JSON.stringify({ ...base, [identity]: enabled }))
  } catch { /* music selection still works without persistence */ }
}
