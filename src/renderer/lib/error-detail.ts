/** Readable reason text for a thrown value, for toast descriptions and warn logs. */
export function errorDetail(err: unknown): string {
  if (err instanceof Error) {
    const message = err.message.trim()
    return message || err.name || 'Unknown error'
  }
  if (typeof err === 'string') {
    const trimmed = err.trim()
    return trimmed || 'Unknown error'
  }
  if (err && typeof err === 'object') {
    const message = (err as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message.trim()
    try {
      const json = JSON.stringify(err)
      if (json && json !== '{}' && json !== 'null') return json
    } catch {
      // Fall through to String() below.
    }
  }
  return err == null ? 'Unknown error' : String(err)
}
