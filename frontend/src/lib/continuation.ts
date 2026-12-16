/** Return suggestions are local, infrequent, and shown only after a real absence. */
export function shouldSuggestContinuation(now: Date, lastSeen: number | null, lastShown: number | null): boolean {
  const hour = now.getHours()
  const windowOpen = (hour >= 7 && hour < 11) || (hour >= 12 && hour < 14) || (hour >= 18 && hour < 22)
  if (!windowOpen || lastSeen === null || !Number.isFinite(lastSeen) || now.getTime() - lastSeen < 30 * 60_000) return false
  if (lastShown !== null && (!Number.isFinite(lastShown) || lastShown > now.getTime() || new Date(lastShown).toDateString() === now.toDateString())) return false
  return true
}
