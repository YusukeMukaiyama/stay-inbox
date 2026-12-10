import { z } from 'zod'
import { requireSetupConfirmation } from './assisted-setup'
import { db, auditStatement, quota } from './db'
import { open } from './crypto'
import type { LiveScope } from './live-review'
import { fail, ManagedError, type Auth, type Connection, type ManagedEnv } from './types'
import { requireAllowedHash } from './access'
import type { BetaMailboxDto } from './ui-contracts'

export interface MailboxSettings {
  tenant_id: string
  connection_id: string
  revision: number
  enabled: number
  run_id: string | null
  started_at: number | null
  ends_at: number | null
  budget_ends_at: number | null
  max_reads: number | null
  max_jev: number | null
  max_line: number | null
  line_cipher: string | null
  line_hash: string | null
  paired_at: number | null
  pair_code_hash: string | null
  pair_expires_at: number | null
  candidate_cipher: string | null
}
const LEGACY_MAILBOX_LINE_LIMIT = 320

export const BetaOperation = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('increase_reads'),
      expectedRevision: z.number().int().nonnegative(),
      maxMessages: z.number().int().min(1).max(2000),
      consent: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal('extend'),
      expectedRevision: z.number().int().nonnegative(),
      days: z.number().int().min(1).max(30),
      consent: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal('start'),
      expectedRevision: z.number().int().nonnegative(),
      days: z.number().int().min(1).max(30),
      maxMessages: z.number().int().min(1).max(2000),
      maxJevCalls: z.number().int().min(1).max(2000),
      // Accepted for older clients and retained in the legacy configuration fields.
      maxNotifications: z.number().int().min(1).max(1500).default(LEGACY_MAILBOX_LINE_LIMIT),
      consent: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.enum(['pause', 'resume', 'pair', 'confirm_pair', 'unlink']),
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
])
export type BetaOperation = z.infer<typeof BetaOperation>
export function betaEnabled(env: ManagedEnv): boolean {
  if (env.BETA_ENABLED === undefined || env.BETA_ENABLED === 'false') return false
  if (
    env.BETA_ENABLED !== 'true' ||
    env.ACCESS_MODE !== 'private' ||
    env.DELIVERY_MODE !== 'draft_only' ||
    env.GMAIL_ACCESS_MODE !== 'readonly' ||
    env.SEND_ENABLED !== 'false' ||
    env.AUTO_SEND_ENABLED !== 'false' ||
    env.EXCEPTION_DRAFTS_ENABLED !== 'false' ||
    env.SEMANTIC_FAQ_ENABLED !== 'true'
  )
    fail('beta_configuration_invalid', 503)
  return true
}
export const mailboxSettings = (env: ManagedEnv, c: Pick<Connection, 'tenant_id' | 'id'>) =>
  db(env)
    .prepare('SELECT * FROM mailbox_settings WHERE tenant_id=? AND connection_id=?')
    .bind(c.tenant_id, c.id)
    .first<MailboxSettings>()
// Threshold for overdue display and operator email reminders. Unanswered LINE reminders are disabled.
export const BETA_REMINDER_AFTER_MINUTES = 120
// A stable run budget survives pause/resume, reconnection and LINE relinking.
// Only a new, explicitly consented period after expiry creates a new budget.
export async function runtimeScope(env: ManagedEnv, c: Connection): Promise<LiveScope | null> {
  if (!betaEnabled(env)) return null
  const s = await mailboxSettings(env, c)
  if (!s?.run_id || s.started_at === null || s.ends_at === null || !s.max_reads || !s.max_jev) return null
  return {
    tenantId: c.tenant_id,
    connectionId: c.id,
    emailHash: c.email_hash,
    labelId: 'INBOX',
    after: s.started_at,
    before: s.ends_at,
    budgetBefore: s.budget_ends_at ?? s.ends_at,
    maxMessages: s.max_reads,
    maxJevCalls: s.max_jev,
    maxNotifications: s.max_line ?? LEGACY_MAILBOX_LINE_LIMIT,
    countLineRetries: true,
    reminderAfterMinutes: BETA_REMINDER_AFTER_MINUTES,
    maxRemindersPerItem: 1,
    beta: { runId: s.run_id, paused: !s.enabled },
  }
}
export async function betaMailboxStatus(env: ManagedEnv, c: Connection): Promise<BetaMailboxDto> {
  const s = await mailboxSettings(env, c),
    now = Date.now()
  const [linked, account] = await Promise.all([
    db(env)
      .prepare(
        'SELECT 1 FROM notification_recipients WHERE tenant_id=? AND line_enabled=1 AND line_cipher IS NOT NULL AND deleted_at IS NULL',
      )
      .bind(c.tenant_id)
      .first(),
    db(env).prepare('SELECT 1 FROM tenant_line_accounts WHERE tenant_id=?').bind(c.tenant_id).first(),
  ])
  return {
    managedNotifications: true,
    connectionId: c.id,
    revision: s?.revision ?? 0,
    enabled: !!s?.enabled,
    active: !!s?.enabled && s.ends_at !== null && s.ends_at * 1000 > now,
    startedAt: s?.started_at ? s.started_at * 1000 : null,
    endsAt: s?.ends_at ? s.ends_at * 1000 : null,
    limits: { reads: s?.max_reads ?? 100, jev: s?.max_jev ?? 400, line: s?.max_line ?? LEGACY_MAILBOX_LINE_LIMIT },
    lineLinked: !!linked,
    pairPending: false,
    pairReceived: false,
    lineAvailable: env.LINE_NOTIFICATIONS_ENABLED === 'true' && !!account,
    pairingAvailable: false,
  }
}
// Starting and resuming intake both require a usable Gmail grant, a configured
// service and at least one draft-only property with current confirmed facts and FAQ.
async function requireIntakeReady(env: ManagedEnv, c: Connection): Promise<void> {
  if (!['active', 'degraded'].includes(c.status) || !c.token_cipher) fail('gmail_reconnect_required', 409)
  if (
    !(await db(env)
      .prepare(
        `SELECT 1 FROM properties p WHERE p.tenant_id=? AND p.mode='draft_only' AND p.external_listing_id IS NOT NULL AND p.facts_confirmed=1
   AND EXISTS(SELECT 1 FROM property_versions v WHERE v.tenant_id=p.tenant_id AND v.property_id=p.id AND v.revision=p.facts_revision)
   AND EXISTS(SELECT 1 FROM faq_versions f WHERE f.tenant_id=p.tenant_id AND f.property_id=p.id AND f.revision=p.faq_revision)`,
      )
      .bind(c.tenant_id)
      .first())
  )
    fail('beta_property_required', 409)
  if (!env.PUBSUB_TOPIC || !env.TYPESAFE_API_KEY) fail('beta_service_unavailable', 503)
}
// Caller must hold the connection coordinator mutex and reauthorize the owner.
export async function configureBetaMailbox(env: ManagedEnv, auth: Auth, c: Connection, raw: unknown): Promise<void> {
  if (!betaEnabled(env)) fail('beta_not_enabled', 409)
  const input = BetaOperation.parse(raw),
    now = Date.now(),
    s = await mailboxSettings(env, c)
  if (input.action === 'pair' || input.action === 'confirm_pair' || input.action === 'unlink')
    fail('notification_use_recipient_settings', 409)
  if ((s?.revision ?? 0) !== input.expectedRevision) fail('version_conflict', 409)
  let columns = '',
    values: (string | number | null)[] = []
  if (input.action === 'start') {
    await requireSetupConfirmation(env, auth)
    await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
    if (s?.ends_at && s.ends_at * 1000 > now) fail('beta_period_exists', 409)
    await requireIntakeReady(env, c)
    if (!(await quota(env, c.tenant_id, 'beta_starts', 2))) fail('rate_limited', 429)
    const after = Math.floor(now / 1000)
    columns = 'enabled=1,run_id=?,started_at=?,ends_at=?,budget_ends_at=?,max_reads=?,max_jev=?,max_line=?'
    values = [
      crypto.randomUUID(),
      after,
      after + input.days * 86400,
      after + input.days * 86400,
      input.maxMessages,
      input.maxJevCalls,
      input.maxNotifications,
    ]
  } else if (input.action === 'increase_reads') {
    await requireSetupConfirmation(env, auth)
    await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
    await requireIntakeReady(env, c)
    if (!s?.run_id || !s.ends_at || s.ends_at * 1000 <= now) fail('beta_period_expired', 409)
    if (!s.max_reads || input.maxMessages <= s.max_reads) fail('beta_reads_not_increased', 409)
    columns = 'max_reads=?'
    values = [input.maxMessages]
  } else if (input.action === 'extend') {
    await requireSetupConfirmation(env, auth)
    await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
    await requireIntakeReady(env, c)
    if (!s?.run_id || !s.ends_at || !s.started_at || s.ends_at * 1000 <= now) fail('beta_period_expired', 409)
    const until = s.ends_at + input.days * 86400
    if (until - s.started_at > 30 * 86400) fail('beta_extension_limit', 409)
    columns = 'budget_ends_at=COALESCE(budget_ends_at,ends_at),ends_at=?'
    values = [until]
  } else if (input.action === 'pause') {
    columns = 'enabled=0'
  } else if (input.action === 'resume') {
    await requireSetupConfirmation(env, auth)
    await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
    if (!s?.run_id || !s.ends_at || s.ends_at * 1000 <= now) fail('beta_period_expired', 409)
    await requireIntakeReady(env, c)
    columns = 'enabled=1'
  }
  // DO serialization and immutable expected revision cover all owner mutations.
  await db(env)
    .prepare('INSERT INTO mailbox_settings(tenant_id,connection_id) VALUES(?,?) ON CONFLICT DO NOTHING')
    .bind(c.tenant_id, c.id)
    .run()
  const statements = [
    db(env)
      .prepare(
        `UPDATE mailbox_settings SET ${columns},revision=revision+1 WHERE tenant_id=? AND connection_id=? AND revision=?`,
      )
      .bind(...values, c.tenant_id, c.id, input.expectedRevision),
    auditStatement(env, {
      tenantId: c.tenant_id,
      connectionId: c.id,
      event: 'beta_' + input.action,
      actorId: auth.userId,
      result: input.action === 'start' ? 'draft_only' : 'settings',
      decision:
        input.action === 'start'
          ? {
              days: input.days,
              maxMessages: input.maxMessages,
              maxJevCalls: input.maxJevCalls,
              maxNotifications: input.maxNotifications,
              consent: true,
            }
          : input.action === 'increase_reads'
            ? {
                previousMaxMessages: s?.max_reads,
                maxMessages: input.maxMessages,
                consent: true,
                budgetsPreserved: true,
              }
            : input.action === 'extend'
              ? { days: input.days, consent: true, budgetsPreserved: true }
              : undefined,
    }),
  ]
  if (input.action === 'pause' || input.action === 'start')
    for (const table of ['line_outbox', 'line_followups'] as const)
      statements.push(
        db(env)
          .prepare(
            `UPDATE ${table} SET state='cancelled',payload_cipher=NULL WHERE tenant_id=? AND connection_id=? AND state='pending'`,
          )
          .bind(c.tenant_id, c.id),
      )
  const changed = await db(env).batch(statements)
  if (changed[0].meta.changes !== 1) fail('version_conflict', 409)
  if (input.action === 'start' || input.action === 'resume' || (input.action === 'increase_reads' && s?.enabled))
    await env.JOBS.send({ connectionId: c.id, kind: 'catchup' })
}

// Operator-enabled continuation of an owner-started intake (BETA_AUTO_EXTEND_ENABLED=true).
// Within 30 days of its start, a run is extended in place: the run, its budgets and the
// history identity stay as they are, exactly like an owner's extension. A run that has
// reached 30 days ends as usual; afterwards a new run with the same caps and length starts
// at the old end, so the recovery scan of the new run covers mail that arrived in between.
// Paused runs, windows of two days or less (chosen short on purpose) and runs that ended more
// than a day ago (the hourly catch-up normally renews within the hour) are left to the owner.
// Caller must hold the connection coordinator mutex.
export const AUTO_EXTEND_DAYS = 7
export const AUTO_EXTEND_LEAD_SECONDS = 86400
export const AUTO_RENEW_GRACE_SECONDS = 86400
export const SHORT_WINDOW_SECONDS = 2 * 86400
const RUN_LIMIT_SECONDS = 30 * 86400
export function autoExtendEnabled(env: ManagedEnv): boolean {
  return env.BETA_AUTO_EXTEND_ENABLED === 'true' && betaEnabled(env)
}
export type AutoRenewal =
  | { kind: 'extended'; connectionId: string; endsAt: number; previousEndsAt: number }
  | { kind: 'renewed'; connectionId: string; endsAt: number; previousEndsAt: number }
  | { kind: 'blocked'; connectionId: string; previousEndsAt: number; code: string }
export async function autoRenewBetaMailbox(
  env: ManagedEnv,
  c: Connection,
  now = Date.now(),
): Promise<AutoRenewal | null> {
  if (!autoExtendEnabled(env)) return null
  const s = await mailboxSettings(env, c)
  if (!s?.enabled || !s.run_id || s.started_at === null || s.ends_at === null || !s.max_reads || !s.max_jev) return null
  const at = Math.floor(now / 1000)
  if (s.ends_at - s.started_at <= SHORT_WINDOW_SECONDS) return null
  if (s.ends_at - at > AUTO_EXTEND_LEAD_SECONDS || at - s.ends_at > AUTO_RENEW_GRACE_SECONDS) return null
  const extendTo = Math.min(s.started_at + RUN_LIMIT_SECONDS, s.ends_at + AUTO_EXTEND_DAYS * 86400)
  const extend = extendTo > s.ends_at && extendTo > at
  // A run at its 30-day limit is renewed only once it has ended, so its last day is never cut short.
  if (!extend && at < s.ends_at) return null
  if (!(await db(env).prepare("SELECT 1 FROM tenants WHERE id=? AND status='active'").bind(c.tenant_id).first()))
    return null
  try {
    await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
    await requireIntakeReady(env, c)
  } catch (error) {
    if (error instanceof ManagedError)
      return { kind: 'blocked', connectionId: c.id, previousEndsAt: s.ends_at * 1000, code: error.code }
    throw error
  }
  const length = Math.min(RUN_LIMIT_SECONDS, Math.max(86400, s.ends_at - s.started_at))
  const renewTo = Math.max(s.ends_at + length, at + 3600)
  const statements = [
    extend
      ? db(env)
          .prepare(
            'UPDATE mailbox_settings SET budget_ends_at=COALESCE(budget_ends_at,ends_at),ends_at=?,revision=revision+1 WHERE tenant_id=? AND connection_id=? AND revision=? AND run_id=? AND enabled=1',
          )
          .bind(extendTo, c.tenant_id, c.id, s.revision, s.run_id)
      : db(env)
          .prepare(
            'UPDATE mailbox_settings SET run_id=?,started_at=?,ends_at=?,budget_ends_at=?,revision=revision+1 WHERE tenant_id=? AND connection_id=? AND revision=? AND run_id=? AND enabled=1',
          )
          .bind(crypto.randomUUID(), s.ends_at, renewTo, renewTo, c.tenant_id, c.id, s.revision, s.run_id),
    auditStatement(env, {
      tenantId: c.tenant_id,
      connectionId: c.id,
      event: extend ? 'beta_auto_extend' : 'beta_auto_renew',
      actorId: 'system:auto_extend',
      result: extend ? 'settings' : 'draft_only',
      decision: extend
        ? { days: (extendTo - s.ends_at) / 86400, budgetsPreserved: true, operatorSetting: true }
        : {
            days: (renewTo - s.ends_at) / 86400,
            maxMessages: s.max_reads,
            maxJevCalls: s.max_jev,
            maxNotifications: s.max_line ?? LEGACY_MAILBOX_LINE_LIMIT,
            budgetsPreserved: false,
            operatorSetting: true,
          },
    }),
  ]
  // Like an owner's new start: the old run's pending legacy LINE rows are cancelled and cleared.
  if (!extend)
    for (const table of ['line_outbox', 'line_followups'] as const)
      statements.push(
        db(env)
          .prepare(
            `UPDATE ${table} SET state='cancelled',payload_cipher=NULL WHERE tenant_id=? AND connection_id=? AND state='pending'`,
          )
          .bind(c.tenant_id, c.id),
      )
  const changed = await db(env).batch(statements)
  if (changed[0].meta.changes !== 1) return null
  return {
    kind: extend ? 'extended' : 'renewed',
    connectionId: c.id,
    endsAt: (extend ? extendTo : renewTo) * 1000,
    previousEndsAt: s.ends_at * 1000,
  }
}
const jst = (ms: number) =>
  new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(ms)
// The mailbox is named by a masked address; the operator opens the app for the full details.
export async function intakeMailboxLabel(env: ManagedEnv, c: Connection): Promise<string> {
  try {
    const [local, domain] = z
      .email()
      .parse(await open(env, `email:${c.tenant_id}:${c.id}`, c.email_cipher))
      .split('@')
    return local.slice(0, 1) + '***@' + domain
  } catch {
    return 'Gmail'
  }
}
const BLOCKED_REASONS: Record<string, string> = {
  gmail_reconnect_required: 'Gmailの再接続が必要です',
  beta_property_required: '物件の事実・FAQ・Airbnbの物件IDの確認が必要です',
  beta_service_unavailable: 'サービスの設定が不足しています',
}
// Fixed wording only: no guest text, inquiry or provider data.
export function autoRenewalNotice(r: AutoRenewal, label: string): { key: string; reason: string; text: string } {
  if (r.kind === 'extended')
    return {
      key: `intake_auto_extend:${r.connectionId}:${r.endsAt}`,
      reason: 'intake_auto_extend',
      text: `受付期間（${label}）を${jst(r.endsAt)}まで自動で延長しました。上限と使用数は今の期間のままです。`,
    }
  if (r.kind === 'renewed')
    return {
      key: `intake_auto_renew:${r.connectionId}:${r.endsAt}`,
      reason: 'intake_auto_renew',
      text: `受付期間（${label}）が開始から30日に達したため、同じ上限で新しい期間を自動で始めました（${jst(r.endsAt)}まで）。本文取得・AI判定・LINEの使用数は0から数え直します。`,
    }
  return {
    key: `intake_auto_blocked:${r.connectionId}:${r.previousEndsAt}:${r.code}`,
    reason: 'intake_auto_blocked',
    text: `受付期間（${label}、${jst(r.previousEndsAt)}まで）を自動で延長できませんでした。${BLOCKED_REASONS[r.code] ?? '受付状況を確認してください'}。アプリの「受付状況」で確認してください。`,
  }
}
export function intakeEndingNotice(
  c: Pick<Connection, 'id'>,
  window: { startedAt: number; endsAt: number },
  label: string,
): { key: string; reason: string; text: string } {
  // An owner extension adds whole days and may not pass 30 days from the start.
  const extendable = window.endsAt - window.startedAt <= (RUN_LIMIT_SECONDS - 86400) * 1000
  return {
    key: `intake_ending:${c.id}:${window.endsAt}`,
    reason: 'intake_ending',
    text: `受付期間（${label}）は${jst(window.endsAt)}に終わります。続ける場合は、${
      extendable
        ? 'アプリの「受付状況」から延長してください（開始から合計30日まで）'
        : '終了後にアプリの「受付状況」から新しい期間を開始してください'
    }。`,
  }
}
