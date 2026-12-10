import type { Connection } from './types'

// A quiet inbox is healthy. Check the watch and known failures, not last mail time.
export const WATCH_RENEWAL_STALE_MS = 24 * 3600000
export const PUSH_STALE_SQL =
  "(status='degraded' OR (status='active' AND (watch_expires_at IS NULL OR watch_expires_at<=? OR watch_renewed_at IS NULL OR watch_renewed_at<?)))"
export function pushStalled(
  c: Pick<Connection, 'status' | 'watch_expires_at' | 'watch_renewed_at'>,
  now: number,
): boolean {
  return (
    c.status === 'degraded' ||
    (c.status === 'active' &&
      (c.watch_expires_at === null ||
        c.watch_expires_at <= now ||
        c.watch_renewed_at === null ||
        c.watch_renewed_at < now - WATCH_RENEWAL_STALE_MS))
  )
}
