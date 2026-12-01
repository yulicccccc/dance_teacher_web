import { describe, expect, it } from 'vitest'
import { formatPlayerTime, parsePlayerTime } from '../src/utils/playerTime'

describe('player jump time', () => {
  it.each([
    ['0', 0], ['83.4', 83.4], [' 01:23.400 ', 83.4], ['1:2.5', 62.5],
    ['01:02:03.456', 3723.456], ['123:59.999', 7439.999],
  ])('parses %s as seconds', (input, expected) => {
    expect(parsePlayerTime(input)).toBeCloseTo(expected, 8)
  })

  it.each(['', ' ', '-1', '+1', 'NaN', 'Infinity', '1e3', '1:60', '1:60:00',
    '1:2:60', '1:2:3:4', '1::3', '1:02foo', '.5', '1.', '1 : 02', '9'.repeat(400)])(
    'rejects malformed position %j', (input) => expect(parsePlayerTime(input)).toBeNull(),
  )

  it.each([[0, '0:00.000'], [83.4, '1:23.400'], [59.9999, '1:00.000'],
    [3723.456, '62:03.456'], [-5, '0:00.000'], [Number.NaN, '0:00.000']])(
    'formats %s without truncating milliseconds', (input, expected) => {
      expect(formatPlayerTime(input)).toBe(expected)
    },
  )
})
