import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  allStemsEnabled,
  readStemPreference,
  saveStemPreference,
  STEM_MIX_STORAGE_KEY,
} from './stemPreferences'

describe('lesson/cache-specific Stem checkbox persistence', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('returns independent all-enabled defaults for an unknown lesson', () => {
    const one = readStemPreference('one:cache')
    one.vocals = false
    expect(readStemPreference('one:cache')).toEqual(allStemsEnabled())
    expect(allStemsEnabled()).not.toBe(allStemsEnabled())
  })

  it('keeps different lessons and different immutable caches isolated', () => {
    const drums = { vocals: false, drums: true, bass: false, other: false }
    const accompaniment = { vocals: false, drums: true, bass: true, other: true }
    saveStemPreference('song-a:hash-a', drums)
    saveStemPreference('song-b:hash-b', accompaniment)
    expect(readStemPreference('song-a:hash-a')).toEqual(drums)
    expect(readStemPreference('song-b:hash-b')).toEqual(accompaniment)
    expect(readStemPreference('song-a:hash-new')).toEqual(allStemsEnabled())
  })

  it('persists all-muted without falling back to Original or default selections', () => {
    const silence = { vocals: false, drums: false, bass: false, other: false }
    saveStemPreference('song:hash', silence)
    expect(readStemPreference('song:hash')).toEqual(silence)
  })

  it.each([
    'not JSON', 'null', '[]', '42',
    JSON.stringify({ song: { vocals: true, drums: true, bass: true } }),
    JSON.stringify({ song: { vocals: 1, drums: true, bass: true, other: true } }),
    JSON.stringify({ song: { vocals: true, drums: 'false', bass: true, other: true } }),
    JSON.stringify({ song: { vocals: true, drums: true, bass: null, other: true } }),
  ])('safely defaults for corrupt or incomplete persisted data: %s', (stored) => {
    localStorage.setItem(STEM_MIX_STORAGE_KEY, stored)
    expect(readStemPreference('song')).toEqual(allStemsEnabled())
  })

  it('reads only the four booleans and does not expose extra stored fields', () => {
    localStorage.setItem(STEM_MIX_STORAGE_KEY, JSON.stringify({
      song: { vocals: false, drums: true, bass: false, other: true, focused: 'drums', source: 'separated', foreign: 123 },
    }))
    expect(readStemPreference('song')).toEqual({ vocals: false, drums: true, bass: false, other: true })
    expect(Object.keys(readStemPreference('song'))).toEqual(['vocals', 'drums', 'bass', 'other'])
  })

  it('updates one selection without deleting another or modifying unrelated storage', () => {
    localStorage.setItem('dance-teacher:camera-device:v1', 'phone-camera')
    const first = { vocals: true, drums: false, bass: false, other: true }
    const second = { vocals: false, drums: true, bass: false, other: false }
    saveStemPreference('first', first)
    saveStemPreference('second', second)
    saveStemPreference('first', { ...first, bass: true })
    expect(readStemPreference('second')).toEqual(second)
    expect(readStemPreference('first')).toEqual({ ...first, bass: true })
    expect(localStorage.getItem('dance-teacher:camera-device:v1')).toBe('phone-camera')
    first.drums = true
    expect(readStemPreference('first').drums).toBe(false)
  })

  it('recovers non-object storage containers before saving a new choice', () => {
    const choice = { vocals: false, drums: true, bass: false, other: true }
    for (const container of ['null', '[]', '42']) {
      localStorage.setItem(STEM_MIX_STORAGE_KEY, container)
      saveStemPreference('song', choice)
      expect(readStemPreference('song')).toEqual(choice)
    }
  })

  it('repairs malformed JSON on the next save instead of permanently losing persistence', () => {
    localStorage.setItem(STEM_MIX_STORAGE_KEY, '{broken')
    const choice = { vocals: false, drums: true, bass: true, other: false }
    saveStemPreference('song:cache', choice)
    expect(readStemPreference('song:cache')).toEqual(choice)
    expect(JSON.parse(localStorage.getItem(STEM_MIX_STORAGE_KEY)!)).toEqual({ 'song:cache': choice })
  })

  it('degrades gracefully when browser storage is unavailable or full', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    expect(readStemPreference('song')).toEqual(allStemsEnabled())
    expect(() => saveStemPreference('song', allStemsEnabled())).not.toThrow()
    vi.restoreAllMocks()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => saveStemPreference('song', allStemsEnabled())).not.toThrow()
    expect(readStemPreference('song')).toEqual(allStemsEnabled())
  })
})
