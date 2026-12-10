import { connection, db } from './db'
import { liveScopeKey, requireLiveConnection } from './live-review'
import { mailboxIntakeState, scopeUsage } from './mailbox-intake-state'
import { betaEnabled, runtimeScope } from './beta-mailbox'
import type { Connection, ManagedEnv } from './types'
import type { LiveReviewDto } from './ui-contracts'

// Shared read-only snapshot; authorization remains with each owner API.
export async function liveReviewStatus(
  env: ManagedEnv,
  tenantId: string,
  selected?: Connection,
): Promise<LiveReviewDto> {
  const beta = betaEnabled(env)
  if (beta && !selected) {
    const cs = await db(env)
      .prepare("SELECT * FROM connections WHERE tenant_id=? AND status<>'disconnected' ORDER BY created_at,id")
      .bind(tenantId)
      .all<Connection>()
    const rows = await Promise.all(
      cs.results.map(async c => ({ ...(await liveReviewStatus(env, tenantId, c)), connectionId: c.id })),
    )
    const sum = (key: 'limits' | 'usage') => ({
      reads: rows.reduce((n, r) => n + r[key].reads, 0),
      jev: rows.reduce((n, r) => n + r[key].jev, 0),
      line: rows.reduce((n, r) => n + r[key].line, 0),
    })
    const counts = (key: 'notifications' | 'followUps' | 'emailNotifications' | 'emailFollowUps') => ({
      pending: rows.reduce((n, r) => n + r[key].pending, 0),
      accepted: rows.reduce((n, r) => n + r[key].accepted, 0),
      failed: rows.reduce((n, r) => n + r[key].failed, 0),
    })
    return {
      enabled: rows.some(r => r.enabled),
      active: rows.some(r => r.active),
      lineEnabled: rows.some(r => r.lineEnabled),
      after: null,
      before: null,
      lineCountsRetries: true,
      limits: sum('limits'),
      usage: sum('usage'),
      notifications: counts('notifications'),
      followUps: counts('followUps'),
      emailNotifications: counts('emailNotifications'),
      emailFollowUps: counts('emailFollowUps'),
      unassignedNotifications: rows.reduce((n, r) => n + r.unassignedNotifications, 0),
      lineFallbackToEmail: rows.reduce((n, r) => n + r.lineFallbackToEmail, 0),
      lineCancelledBeforeAttempt: rows.reduce((n, r) => n + r.lineCancelledBeforeAttempt, 0),
      mailboxes: rows,
    }
  }
  const scope = selected ? await runtimeScope(env, selected) : null
  const result: LiveReviewDto = {
    enabled: false,
    active: false,
    lineEnabled: false,
    after: null,
    before: null,
    limits: { reads: 0, jev: 0, line: 0 },
    usage: { reads: 0, jev: 0, line: 0 },
    notifications: { pending: 0, accepted: 0, failed: 0 },
    followUps: { pending: 0, accepted: 0, failed: 0 },
    emailNotifications: { pending: 0, accepted: 0, failed: 0 },
    emailFollowUps: { pending: 0, accepted: 0, failed: 0 },
    unassignedNotifications: 0,
    lineFallbackToEmail: 0,
    lineCancelledBeforeAttempt: 0,
    quotaNotice: null,
  }
  if (!scope || scope.tenantId !== tenantId) return result
  const c = await connection(env, scope.connectionId, tenantId)
  requireLiveConnection(scope, c)
  result.enabled = true
  result.lineEnabled =
    env.LINE_NOTIFICATIONS_ENABLED === 'true' &&
    !!(await db(env)
      .prepare(
        `SELECT 1 FROM notification_settings s
    JOIN tenant_line_accounts a ON a.tenant_id=s.tenant_id JOIN notification_recipients r ON r.tenant_id=s.tenant_id
    WHERE s.tenant_id=? AND s.enabled=1 AND r.line_enabled=1 AND r.line_cipher IS NOT NULL AND r.deleted_at IS NULL`,
      )
      .bind(tenantId)
      .first())
  result.after = scope.after * 1000
  result.before = scope.before * 1000
  result.lineCountsRetries = scope.countLineRetries === true
  result.limits = { reads: scope.maxMessages, jev: scope.maxJevCalls, line: scope.maxNotifications }
  const key = await liveScopeKey(scope)
  result.usage = await scopeUsage(env, key)
  const counts = await db(env)
    .prepare(
      `SELECT state,COUNT(*) AS n,SUM(attempts=0) AS unattempted FROM line_outbox
      WHERE tenant_id=? AND connection_id=? AND scope_hash=? GROUP BY state`,
    )
    .bind(tenantId, c.id, key)
    .all<{ state: string; n: number; unattempted: number }>()
  for (const row of counts.results) {
    if (row.state === 'cancelled') result.lineCancelledBeforeAttempt += row.unattempted
    else if (row.state === 'pending' || row.state === 'accepted') result.notifications[row.state] = row.n
    else result.notifications.failed += row.n
  }
  const routed = await db(env)
    .prepare(
      `SELECT b.channel,b.state,d.kind,COUNT(*) AS n,
        SUM(b.channel='line' AND b.state='cancelled' AND b.attempts=0) AS unattempted,
        SUM(b.channel='email' AND b.state='accepted' AND b.line_fallback=1) AS fallback
      FROM notification_deliveries d
      JOIN notification_events e ON e.id=d.event_id
      JOIN inbox i ON i.tenant_id=e.tenant_id AND i.id=e.id
      LEFT JOIN notification_batches b ON b.tenant_id=e.tenant_id AND b.id=d.batch_id
      WHERE e.tenant_id=? AND i.connection_id=?
        AND (d.kind<>'reminder' OR d.batch_id IS NOT NULL OR NOT EXISTS(
          SELECT 1 FROM notification_reminder_stops s WHERE s.event_id=e.id))
      GROUP BY b.channel,b.state,d.kind`,
    )
    .bind(tenantId, c.id)
    .all<{
      channel: 'email' | 'line' | null
      state: 'pending' | 'accepted' | 'failed' | 'cancelled' | null
      kind: string
      n: number
      unattempted: number | null
      fallback: number | null
    }>()
  for (const row of routed.results) {
    if (row.channel === null || row.state === null) {
      result.unassignedNotifications += row.n
      continue
    }
    result.lineCancelledBeforeAttempt += row.unattempted ?? 0
    result.lineFallbackToEmail += row.fallback ?? 0
    if (row.state === 'cancelled') continue
    const group =
      row.channel === 'email'
        ? row.kind === 'reminder'
          ? result.emailFollowUps
          : result.emailNotifications
        : row.kind === 'reminder'
          ? result.followUps
          : result.notifications
    group[row.state] += row.n
  }
  // A cancelled follow-up was no longer needed (answered or recovered), not a failure.
  const followUps = await db(env)
    .prepare(
      "SELECT state,COUNT(*) AS n FROM line_followups WHERE tenant_id=? AND connection_id=? AND scope_hash=? AND kind<>'quota_limit' AND state<>'cancelled' GROUP BY state",
    )
    .bind(tenantId, c.id, key)
    .all<{ state: string; n: number }>()
  for (const row of followUps.results) {
    if (row.state === 'pending' || row.state === 'accepted') result.followUps[row.state] = row.n
    else result.followUps.failed += row.n
  }
  const notice = await db(env)
    .prepare(
      "SELECT state FROM line_followups WHERE tenant_id=? AND connection_id=? AND scope_hash=? AND kind='quota_limit'",
    )
    .bind(tenantId, c.id, key)
    .first<{ state: string }>()
  if (notice) result.quotaNotice = notice.state === 'pending' || notice.state === 'accepted' ? notice.state : 'failed'
  result.active = mailboxIntakeState(c, Date.now(), scope, result.usage) === 'active'
  return result
}
