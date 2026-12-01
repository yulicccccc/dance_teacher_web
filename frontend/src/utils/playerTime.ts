/** Parse an explicit media position, never a date or a negative offset. */
export function parsePlayerTime(input: string): number | null {
  const value = input.trim()
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(value)) {
    return null
  }
  const parts = value.split(':').map(Number)
  if (parts.length > 1 && parts[parts.length - 1] >= 60) return null
  if (parts.length === 3 && parts[1] >= 60) return null
  const seconds = parts.reduce((total, part) => total * 60 + part, 0)
  return Number.isFinite(seconds) ? seconds : null
}

/** Millisecond precision also keeps the jump dialog useful for close action study. */
export function formatPlayerTime(seconds: number): string {
  const milliseconds = Math.round(Math.max(0, Number.isFinite(seconds) ? seconds : 0) * 1000)
  const minutes = Math.floor(milliseconds / 60000)
  const remainder = milliseconds % 60000
  return `${minutes}:${(remainder / 1000).toFixed(3).padStart(6, '0')}`
}
