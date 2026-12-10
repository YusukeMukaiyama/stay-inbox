import { betaEnabled, runtimeScope } from './beta-mailbox'
import { db } from './db'
import { liveScopeKey, type LiveScope } from './live-review'
import { notificationMonth, tenantLineMonthStopped } from './notification-settings'
import { pushStalled } from './push-health'
import type { Connection, ManagedEnv } from './types'
import type { StatusDto } from './ui-contracts'

type MailboxIntake = Exclude<StatusDto['intake'], 'partial'>
type Budget = NonNullable<StatusDto['usage']>

export async function scopeUsage(env: ManagedEnv, key: string): Promise<Budget> {
  const rows = await db(env)
    .prepare('SELECT metric,value FROM live_review_budgets WHERE scope_hash=?')
    .bind(key)
    .all<{ metric: keyof Budget; value: number }>()
  const usage = { reads: 0, jev: 0, line: 0 }
  for (const row of rows.results) usage[row.metric] = row.value
  return usage
}

export function mailboxIntakeState(
  c: Connection,
  now: number,
  scope: LiveScope | null,
  usage: Budget | null,
): MailboxIntake {
  if (c.status === 'reconnect_required') return 'gmail_reconnect'
  if (!scope) return 'not_started'
  if (scope.before * 1000 <= now) return 'ended'
  if (scope.after * 1000 > now) return 'scheduled'
  if (scope.beta.paused) return 'paused'
  if (usage && usage.reads >= scope.maxMessages) return 'read_limit'
  if (pushStalled(c, now)) return 'watch_stalled'
  return 'active'
}

const stopPriority: MailboxIntake[] = [
  'gmail_reconnect',
  'watch_stalled',
  'read_limit',
  'paused',
  'scheduled',
  'ended',
  'not_started',
  'unavailable',
]

export async function tenantIntakeState(env: ManagedEnv, tenant: string, now: number) {
  const cs = await db(env)
    .prepare("SELECT * FROM connections WHERE tenant_id=? AND status<>'disconnected' ORDER BY created_at,id")
    .bind(tenant)
    .all<Connection>()
  const beta = betaEnabled(env)
  const standard = !beta && !!env.PUBSUB_TOPIC
  const rows = await Promise.all(
    cs.results.map(async c => {
      const scope = beta ? await runtimeScope(env, c) : null
      const usage = scope ? await scopeUsage(env, await liveScopeKey(scope)) : null
      const intake =
        !beta && c.status !== 'reconnect_required'
          ? standard
            ? pushStalled(c, now)
              ? 'watch_stalled'
              : 'active'
            : 'unavailable'
          : mailboxIntakeState(c, now, scope, usage)
      return { intake, scope, usage }
    }),
  )
  const active = rows.filter(r => r.intake === 'active')
  const stopped = stopPriority.map(reason => rows.find(r => r.intake === reason)).find(r => r !== undefined)
  const intake: StatusDto['intake'] = active.length
    ? active.length === rows.length
      ? 'active'
      : 'partial'
    : (stopped?.intake ?? 'not_started')
  const scopes = active.flatMap(r => (r.scope ? [r.scope] : []))
  const scopedRows = active.length ? active : stopped ? [stopped] : []
  const usage = { reads: 0, jev: 0, line: 0 },
    limits = { reads: 0, jev: 0, line: 0 }
  for (const { scope, usage: used } of scopedRows) {
    if (!scope || !used) continue
    usage.reads += used.reads
    usage.jev += used.jev
    usage.line += used.line
    limits.reads += scope.maxMessages
    limits.jev += scope.maxJevCalls
    limits.line += scope.maxNotifications
  }
  const gmail: StatusDto['gmail'] = rows.some(r => r.intake === 'gmail_reconnect')
    ? 'reconnect_required'
    : rows.some(r => r.intake === 'watch_stalled')
      ? 'stalled'
      : rows.length
        ? 'ok'
        : 'not_connected'
  return {
    intake,
    gmail,
    mailboxCounts: { active: active.length, total: rows.length },
    startedAt: scopes.length
      ? Math.min(...scopes.map(s => s.after)) * 1000
      : stopped?.scope
        ? stopped.scope.after * 1000
        : null,
    endsAt: scopes.length
      ? Math.min(...scopes.map(s => s.before)) * 1000
      : stopped?.scope
        ? stopped.scope.before * 1000
        : null,
    usage: limits.reads ? usage : null,
    limits: limits.reads ? limits : null,
    canReceiveMail: active.length > 0,
    canJudge: standard || active.some(r => r.scope && r.usage && r.usage.jev < r.scope.maxJevCalls),
  }
}

export async function intakeLineStatus(env: ManagedEnv, tenant: string, receiving: boolean, now: number) {
  const [routing, monthStopped] = await Promise.all([
    db(env)
      .prepare(
        `SELECT s.enabled,
        EXISTS(SELECT 1 FROM tenant_line_accounts a WHERE a.tenant_id=s.tenant_id) AS hasAccount,
        COUNT(r.id) AS recipients,
        COALESCE(MAX(r.line_enabled=1 AND r.line_cipher IS NOT NULL),0) AS linked
      FROM notification_settings s
      LEFT JOIN notification_recipients r ON r.tenant_id=s.tenant_id AND r.deleted_at IS NULL
      WHERE s.tenant_id=? GROUP BY s.tenant_id,s.enabled`,
      )
      .bind(tenant)
      .first<{ enabled: number; hasAccount: number; recipients: number; linked: number }>(),
    tenantLineMonthStopped(env, tenant, notificationMonth(now)),
  ])
  const line: StatusDto['line'] =
    env.LINE_NOTIFICATIONS_ENABLED !== 'true' || !routing?.hasAccount
      ? 'service_paused'
      : !routing.enabled || !receiving
        ? 'stopped'
        : !routing.linked
          ? 'not_linked'
          : monthStopped
            ? 'limit_reached'
            : 'active'
  return {
    line,
    notificationRouting: routing
      ? { enabled: !!routing.enabled, recipients: routing.recipients, emailOnly: monthStopped }
      : undefined,
  }
}
