import { withTimeout } from '../http'
import {
  lineReportAttemptStatements,
  lineReportResultStatements,
  flushLineReports,
  hasInquiryReportFor,
} from './line-delivery-reports'
import { CHECKOUT_LAUNDRY_REVIEW, questionsOnlyLine, type GuestLineNeed } from './guest-line-policy'
import { allowsHostLine, conversationLimitHeld, suppressLineInquiry } from './notification-policy'
import { z } from 'zod'
import { db, inbox, connection, auditStatement } from './db'
import {
  hash,
  openParsed,
  seal,
  inboxAad,
  StoredCipherFormatError,
  StoredRecordFormatError,
  KeyringUnavailableError,
} from './crypto'
import { hostNotificationText, structuredViews } from './notification-structure'
import { hostReplyCandidate, reconcileAnsweredLineInquiry } from './host-replies'
import {
  AUTO_EXTEND_LEAD_SECONDS,
  SHORT_WINDOW_SECONDS,
  autoExtendEnabled,
  betaEnabled,
  intakeEndingNotice,
  intakeMailboxLabel,
  runtimeScope,
} from './beta-mailbox'
import { liveScopeKey, type LiveScope } from './live-review'
import { prepareInquiryNotification } from './line-notifications'
import { recordLineRouteResult } from './notification-line-routes'
import { classifyLineResponse } from './line-transport'
import {
  FlexNotification,
  cardTexts,
  withArrivalNote,
  sameNotificationReply,
  sameInquiryContent,
} from './line-presentation'
import { notifiedStatement } from './response-metrics'
import { observePipeline } from './pipeline-observation'
import { lineProviderMonthlyUsage } from './intake-status'
import { pushStalled } from './push-health'
import { liveQuotaUsage } from './quota-notice'
import {
  emailReady,
  recipientProfile,
  notificationSettings,
  tenantLineAccount,
  notificationMonth,
  recipientLineAad,
  LineUser,
  type RecipientRow,
} from './notification-settings'
import {
  fail,
  rpcOutcome,
  ManagedError,
  ContentSchema,
  type ManagedEnv,
  type Connection,
  type Content,
  type Inbox,
} from './types'

const Message = z.union([
  FlexNotification,
  z.object({ type: z.literal('text'), text: z.string().min(1).max(5000) }).strict(),
])
const PreparationNotice = z
  .object({
    inboxId: z.uuid(),
    sourceHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    cause: z.enum([
      'ai_service',
      'ai_timeout',
      'ai_limit',
      'ai_daily_limit',
      'processing_limit',
      'reply_length',
      'truncated',
      'structure',
      'property',
      'judgment',
      'intent_review',
      'display',
    ]),
  })
  .strict()

function deterministicStoredPayloadError(error: unknown): boolean {
  return (
    error instanceof StoredCipherFormatError ||
    error instanceof StoredRecordFormatError ||
    (error instanceof ManagedError && error.code === 'invalid_cipher')
  )
}
function recoverableStoredPayloadError(error: unknown): boolean {
  return (
    error instanceof KeyringUnavailableError ||
    (error instanceof ManagedError &&
      ['keyring_not_configured', 'key_unavailable', 'invalid_key'].includes(error.code)) ||
    (error instanceof DOMException && error.name === 'OperationError')
  )
}
async function availableDestination<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (error) {
    if (deterministicStoredPayloadError(error) || recoverableStoredPayloadError(error)) return null
    throw error
  }
}
type PreparationNotice = z.infer<typeof PreparationNotice>
const BatchPayload = z
  .object({
    to: z.string(),
    messages: z.array(Message).min(1).max(5),
    text: z.string().max(110000),
    // Encrypted internal association; never part of the LINE API request.
    messageInboxIds: z.array(z.uuid()).min(1).max(5).optional(),
  })
  .strict()
  .refine(
    p =>
      !p.messageInboxIds ||
      (p.messageInboxIds.length === p.messages.length && new Set(p.messageInboxIds).size === p.messageInboxIds.length),
  )
interface EventRow {
  id: string
  tenant_id: string
  source_hash: string
  payload_cipher: string | null
  not_before: number
  urgent: number
  created_at: number
  expires_at: number
}
interface BatchRow {
  id: string
  tenant_id: string
  recipient_id: string
  channel: 'line' | 'email'
  account_key: string | null
  route_hash: string
  reason: string
  dedupe: string | null
  payload_cipher: string | null
  state: string
  attempts: number
  reserved_month: string | null
  first_attempt_at: number | null
  next_attempt_at: number
  created_at: number
  expires_at: number
}
const eventAad = (tenant: string, id: string) => `notification-event:${tenant}:${id}`
const batchAad = (tenant: string, id: string) => `notification-batch:${tenant}:${id}`
export const notificationCoordinator = (env: ManagedEnv, tenant: string) =>
  env.MAILBOX.getByName(`notifications:${tenant}`, { locationHint: 'apac-ne' })

export async function requestNotificationWake(env: ManagedEnv, tenant: string): Promise<void> {
  if (env.KEY_ROTATION_ENABLED === 'true') return
  try {
    if (!env.LINE_AUDIT_EMAIL && !(await notificationSettings(env, tenant))?.enabled) return
    rpcOutcome(await notificationCoordinator(env, tenant).scheduleNotifications(tenant))
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'notification_wake_failed',
        code: error instanceof ManagedError ? error.code : 'operation_failed',
      }),
    )
  }
}

// Recover saved work if a mailbox stopped between its D1 commit and its wake request.
// Page by tenant independently of the Gmail cursor and of Gmail job availability.
export async function recoverNotificationWakes(env: ManagedEnv): Promise<void> {
  const routed = betaEnabled(env)
  const reports = !!env.LINE_AUDIT_EMAIL
  if (env.KEY_ROTATION_ENABLED === 'true' || (!routed && !reports)) return
  const cursor = await db(env)
    .prepare("SELECT cursor FROM scheduler_state WHERE id='notifications'")
    .first<string>('cursor')
  const page = (after: string) =>
    db(env)
      .prepare(
        `SELECT s.tenant_id FROM notification_settings s JOIN tenants t ON t.id=s.tenant_id AND t.status='active'
          WHERE ? AND s.enabled=1 AND s.tenant_id>?
        UNION
        SELECT r.tenant_id FROM line_delivery_reports r WHERE ? AND r.tenant_id>?
          AND r.payload_cipher IS NOT NULL AND r.mail_state IN ('pending','sending') AND r.next_attempt_at<=?
        ORDER BY tenant_id LIMIT 101`,
      )
      .bind(+routed, after, +reports, after, Date.now())
      .all<{ tenant_id: string }>()
  let rows = await page(cursor ?? '')
  if (!rows.results.length && cursor) rows = await page('')
  for (const row of rows.results.slice(0, 100)) await requestNotificationWake(env, row.tenant_id)
  await db(env)
    .prepare(
      "INSERT INTO scheduler_state(id,cursor) VALUES('notifications',?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor",
    )
    .bind(rows.results.length > 100 ? rows.results[99].tenant_id : '')
    .run()
}
const appLink = (env: ManagedEnv, id?: string) =>
  env.APP_ORIGIN + (id ? '/?inbox=' + encodeURIComponent(id) : '/?view=status')

function inquiryIdFromAppLink(env: ManagedEnv, text: string) {
  for (const match of text.matchAll(/https?:\/\/[^\s]+/g)) {
    try {
      const url = new URL(match[0])
      const id = url.searchParams.get('inbox')
      if (url.origin === new URL(env.APP_ORIGIN).origin && url.pathname === '/' && z.uuid().safeParse(id).success)
        return id
    } catch {
      /* No source authority from an invalid link. */
    }
  }
  return null
}
// Included in the same D1 transaction as the inquiry. A replay cannot create another delivery.
export async function notificationStatements(
  env: ManagedEnv,
  c: Connection,
  item: Inbox,
  content: Content,
  intakeNeed?: GuestLineNeed,
): Promise<D1PreparedStatement[]> {
  if (hostNotificationText(content) || suppressLineInquiry(item) || conversationLimitHeld(item)) return []
  const settings = await notificationSettings(env, c.tenant_id)
  if (!settings?.enabled) return []
  const account = await availableDestination(() => tenantLineAccount(env, c.tenant_id))
  const prepared = await prepareInquiryNotification(
    { ...env, LINE_CHANNEL_SECRET: account?.channelSecret },
    item,
    content,
    intakeNeed,
  )
  if (prepared.decision === 'ignore') return []
  const card = prepared.card
  const text = [...cardTexts(card.contents.header), ...cardTexts(card.contents.body), appLink(env, item.id)].join('\n')
  const currentBatch = await db(env)
    .prepare(
      `SELECT MIN(e.not_before) AS due FROM notification_events e
    WHERE e.tenant_id=? AND e.urgent=0 AND e.not_before>? AND EXISTS(
    SELECT 1 FROM notification_deliveries d WHERE d.event_id=e.id AND d.batch_id IS NULL AND d.kind='inquiry')`,
    )
    .bind(c.tenant_id, Date.now())
    .first<{ due: number | null }>()
  const due = item.urgent ? Date.now() : (currentBatch?.due ?? Date.now() + 60000)
  const scope = await runtimeScope(env, c)
  const createdAt = Date.now()
  const hostLine = allowsHostLine(prepared.decision)
  return [
    db(env)
      .prepare(
        `INSERT INTO notification_events(id,tenant_id,source_hash,payload_cipher,not_before,urgent,created_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        item.id,
        c.tenant_id,
        await hash(item.content_cipher!),
        await seal(env, eventAad(c.tenant_id, item.id), { card, text }),
        due,
        item.urgent,
        createdAt,
        Math.min(item.expires_at, scope ? scope.before * 1000 : createdAt),
      ),
    ...(hostLine
      ? [
          db(env)
            .prepare(
              `INSERT INTO notification_line_routes(inbox_id,recipient_id,tenant_id,planned_at)
              SELECT ?,id,tenant_id,? FROM notification_recipients
              WHERE tenant_id=? AND line_enabled=1 AND deleted_at IS NULL AND changes()=1
              ON CONFLICT DO NOTHING`,
            )
            .bind(item.id, createdAt, c.tenant_id),
        ]
      : []),
    db(env)
      .prepare(
        `INSERT INTO notification_deliveries(event_id,recipient_id) SELECT ?,id FROM notification_recipients
      WHERE tenant_id=? AND deleted_at IS NULL AND (email_enabled=1 OR line_enabled=1) AND (?=0 OR line_enabled=0 OR (?=1 AND operator=1 AND email_enabled=1)) AND (?=0 OR (operator=1 AND email_enabled=1)) ON CONFLICT DO NOTHING`,
      )
      .bind(item.id, c.tenant_id, +!hostLine, +(prepared.decision === 'operator'), +(prepared.decision === 'operator')),
  ]
}
async function eventScope(env: ManagedEnv, tenant: string, item: Inbox): Promise<LiveScope | null> {
  const sources = await db(env)
    .prepare(
      `SELECT c.id FROM connections c WHERE c.tenant_id=? AND c.status<>'disconnected'
    AND (c.id=? OR EXISTS(SELECT 1 FROM inquiry_sources s WHERE s.tenant_id=c.tenant_id AND s.connection_id=c.id AND s.inbox_id=?))
    ORDER BY c.id=? DESC,c.id`,
    )
    .bind(tenant, item.connection_id, item.id, item.connection_id)
    .all<{ id: string }>()
  for (const row of sources.results) {
    const scope = await runtimeScope(env, await connection(env, row.id, tenant))
    if (scope && !scope.beta.paused && scope.after * 1000 <= Date.now() && scope.before * 1000 > Date.now())
      return scope
  }
  return null
}
type CheckedEvent =
  | { stopReason: string }
  | {
      item: Inbox
      scope: LiveScope
      prepared: Awaited<ReturnType<typeof prepareInquiryNotification>>
      unconfirmedLayout: boolean
      receivedAtMs: number
      propertyRevisionChanged: boolean
    }

async function usableEvent(env: ManagedEnv, event: EventRow, reminder: boolean): Promise<CheckedEvent> {
  if (!event.payload_cipher) return { stopReason: 'payload_unavailable' }
  if (event.expires_at <= Date.now()) return { stopReason: 'notification_expired' }
  const item = await inbox(env, event.tenant_id, event.id)
  if (['closed', 'sent'].includes(item.status)) return { stopReason: 'inquiry_already_handled' }
  if (!item.content_cipher) return { stopReason: 'inquiry_content_unavailable' }
  if (suppressLineInquiry(item)) return { stopReason: 'no_request_detected' }
  if (await reconcileAnsweredLineInquiry(env, item)) return { stopReason: 'inquiry_already_handled' }
  if (reminder && (await hostReplyCandidate(env, item))) {
    await operatorAlert(
      env,
      item.tenant_id,
      'host-reply:' + item.id,
      'host_reply_check',
      'ホストの返信を検知しました。この質問への回答が済んでいるか確認し、対応済みならアプリで記録してください。通常の催促は保留しています。\n' +
        appLink(env, item.id),
    )
    return { stopReason: 'host_reply_check' }
  }
  const content = await openParsed(env, inboxAad(item), item.content_cipher, ContentSchema)
  if (hostNotificationText(content)) return { stopReason: 'host_notice' }
  if (!reminder) {
    const contentHash = await hash(item.content_cipher)
    if (contentHash !== event.source_hash) {
      // Review can atomically update the inquiry and hash after the event list was read.
      const current = await db(env)
        .prepare(
          `SELECT 1 FROM notification_events e JOIN inbox i ON i.tenant_id=e.tenant_id AND i.id=e.id
          WHERE e.tenant_id=? AND e.id=? AND e.source_hash=? AND i.content_cipher=?`,
        )
        .bind(event.tenant_id, event.id, contentHash, item.content_cipher)
        .first()
      if (!current) return { stopReason: 'inquiry_content_changed' }
    }
  }
  const scope = await eventScope(env, event.tenant_id, item)
  if (!scope) return { stopReason: 'intake_inactive' }
  let propertyRevisionChanged = false
  if (item.property_id) {
    const p = await db(env)
      .prepare('SELECT config_revision,facts_revision,faq_revision FROM properties WHERE tenant_id=? AND id=?')
      .bind(event.tenant_id, item.property_id)
      .first<{ config_revision: number; facts_revision: number; faq_revision: number }>()
    if (!p) return { stopReason: 'property_version_changed' }
    propertyRevisionChanged =
      p.config_revision !== item.config_revision ||
      p.facts_revision !== item.facts_revision ||
      p.faq_revision !== item.faq_revision
    if (reminder && propertyRevisionChanged) return { stopReason: 'property_version_changed' }
  }
  const prepared = await prepareInquiryNotification(env, item, content, undefined, propertyRevisionChanged)
  if (prepared.decision === 'ignore') return { stopReason: 'notification_not_needed' }
  if (reminder && prepared.decision === 'operator') return { stopReason: 'reply_not_ready' }
  return {
    item,
    scope,
    prepared,
    unconfirmedLayout: !structuredViews(content.body, content.structure).verified,
    receivedAtMs: content.internalDate,
    propertyRevisionChanged,
  }
}
// An inquiry whose speaker could not be confirmed and that only one of several connected mailboxes received may be
// the other host's own reply, which Airbnb sends to the other host alone. A guest's message reaches every host.
// The inquiry is still delivered; the note only helps the reader. Urgent inquiries are never held for the check.
async function receivedByOneMailboxOnly(env: ManagedEnv, tenant: string, item: Inbox): Promise<boolean> {
  if (item.urgent) return false
  const now = Math.floor(Date.now() / 1000)
  const row = await db(env)
    .prepare(
      `SELECT (SELECT COUNT(DISTINCT connection_id) FROM inquiry_sources WHERE tenant_id=? AND inbox_id=?) AS received,
      (SELECT COUNT(*) FROM connections c JOIN mailbox_settings s ON s.tenant_id=c.tenant_id AND s.connection_id=c.id
        WHERE c.tenant_id=? AND c.status='active' AND s.enabled=1 AND s.started_at<=? AND s.ends_at>?) AS active`,
    )
    .bind(tenant, item.id, tenant, now, now)
    .first<{ received: number; active: number }>()
  return !!row && row.active >= 2 && Math.max(row.received, 1) < row.active
}
async function planReminders(env: ManagedEnv, tenant: string) {
  // One email reminder per inquiry and operator, only after an initial notification was accepted.
  await db(env)
    .prepare(
      `INSERT INTO notification_deliveries(event_id,recipient_id,kind)
    SELECT e.id,r.id,'reminder' FROM notification_events e JOIN inbox i ON i.id=e.id
    JOIN notification_recipients r ON r.tenant_id=e.tenant_id AND r.operator=1 AND r.email_enabled=1 AND r.deleted_at IS NULL
    WHERE e.tenant_id=? AND e.expires_at>? AND i.status IN ('review','draft_only')
    AND NOT EXISTS(SELECT 1 FROM notification_reminder_stops s WHERE s.event_id=e.id)
    AND NOT (i.reason='no_request_detected' AND i.urgent=0) AND EXISTS(
    SELECT 1 FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
    WHERE d.event_id=e.id AND d.kind='inquiry' AND b.state='accepted' AND b.first_attempt_at<=?) ON CONFLICT DO NOTHING`,
    )
    .bind(tenant, Date.now(), Date.now() - 120 * 60000)
    .run()
}
function preparationCause(item: Inbox): PreparationNotice['cause'] {
  if (item.reason === 'message_truncated') return 'truncated'
  if (item.reason === 'semantic_reply_limit') return 'reply_length'
  if (['ai_message_call_limit', 'semantic_catalog_limit', 'semantic_coverage_limit'].includes(item.reason))
    return 'processing_limit'
  if (['jev_unavailable', 'ai_quota_exhausted'].includes(item.reason)) {
    try {
      const failure: unknown = JSON.parse(item.decision_json ?? '{}').jevFailure
      if (typeof failure === 'string') {
        if (failure === 'jev_api_failed:timeout') return 'ai_timeout'
        if (failure.startsWith('jev_api_failed:')) return 'ai_service'
        if (['jev_input_limit', 'jev_response_limit'].includes(failure)) return 'processing_limit'
        if (failure.startsWith('ai_quota_exhausted:daily_')) return 'ai_daily_limit'
        if (/^semantic_(?:context|language)/.test(failure)) return 'structure'
      }
    } catch {
      /* A missing diagnostic never turns a failed judgment into FAQ shortage. */
    }
    return item.reason === 'ai_quota_exhausted' ? 'ai_limit' : 'judgment'
  }
  if (item.reason === 'live_review_jev_limit') return 'ai_limit'
  if (!item.property_id || /^(?:property_|facts_|template_values_missing)/.test(item.reason)) return 'property'
  if (/^(?:mail_|message_|legacy_|live_mail_)/.test(item.reason)) return 'structure'
  return 'judgment'
}
function isIntentReview(env: ManagedEnv, item: Inbox, cause?: PreparationNotice['cause']) {
  return (
    (cause === 'judgment' || cause === 'intent_review') &&
    item.reason === 'semantic_faq_unclear' &&
    questionsOnlyLine(env)
  )
}
function intentReviewDue(item: Inbox, receivedAt: number) {
  const received =
    Number.isFinite(receivedAt) && receivedAt > 0 ? Math.min(receivedAt, item.created_at) : item.created_at
  return received + 3600000
}
async function preparationAlert(env: ManagedEnv, item: Inbox, receivedAt: number, cause = preparationCause(item)) {
  if (!item.content_cipher || suppressLineInquiry(item)) return
  const waitForReply = !item.urgent && isIntentReview(env, item, cause)
  const description: Record<PreparationNotice['cause'], string> = {
    ai_service: '返信案の判定サービスに接続できませんでした。',
    ai_timeout: '返信案の判定サービスから時間内に応答がありませんでした。',
    ai_limit: '返信案の判定に使える受付枠を確認してください。',
    ai_daily_limit: '返信案の判定が1日の利用枠に達しました。',
    processing_limit: 'この問い合わせの返信案の判定が処理上限に達しました。',
    reply_length: '返信案が保存できる長さを超えました。質問とFAQを確認してください。',
    truncated: 'メールの本文を全て確認できませんでした。Airbnbの原文を確認してください。',
    structure: '通知の形式や本文を確認する必要があります。',
    property: '返信に必要な物件情報を確認してください。',
    judgment: '返信案の根拠や、回答できる範囲の確認が必要です。',
    intent_review: 'ゲストへの対応が必要か確認してください。',
    display: '通知に表示する返信案の確認が必要です。',
  }
  await operatorAlert(
    env,
    item.tenant_id,
    'reply:' + item.id,
    'reply_unavailable',
    description[cause] + '\n対応: 問い合わせを開いて内容を確認してください。\n' + appLink(env, item.id),
    {
      inboxId: item.id,
      sourceHash: await hash(item.content_cipher),
      cause: waitForReply ? 'intent_review' : cause,
      notBefore: waitForReply ? intentReviewDue(item, receivedAt) : undefined,
    },
  )
}
// One email per operator and key: planning the same key again sends nothing. Returns how many
// emails were newly planned, so a caller can skip a flush when nothing is new.
export async function operatorAlert(
  env: ManagedEnv,
  tenant: string,
  key: string,
  reason: string,
  text: string,
  preparation?: PreparationNotice & { notBefore?: number },
) {
  const rows = await db(env)
    .prepare(
      'SELECT * FROM notification_recipients WHERE tenant_id=? AND operator=1 AND email_enabled=1 AND deleted_at IS NULL',
    )
    .bind(tenant)
    .all<RecipientRow>()
  let planned = 0
  for (const recipient of rows.results) {
    const profile = await availableDestination(() => recipientProfile(env, recipient))
    if (!profile || !emailReady(env, profile.email)) continue
    // The durable LINE report already includes the source chat and result for this operator.
    // Do not send the same recipient a second, content-free preparation email for that case.
    // Other operators and installations without a retained report keep their existing alert.
    if (
      preparation &&
      env.LINE_AUDIT_EMAIL?.toLowerCase() === profile.email!.toLowerCase() &&
      (await hasInquiryReportFor(env, tenant, preparation.inboxId, profile.email!))
    )
      continue
    // A rolling hour covers nearby failures across a clock-hour boundary. The INSERT guard is atomic;
    // a second coordinator cannot reserve another alert while the first is still pending or retrying.
    const prefix = preparation
      ? `preparation:v1:${preparation.cause}:${await hash(JSON.stringify([tenant, recipient.id]))}:`
      : null
    // One inquiry waiting for a host reply must not prevent another from being queued.
    const scope = prefix && preparation?.cause === 'intent_review' ? prefix + preparation.inboxId + ':' : prefix
    // Only source identifiers and a ciphertext digest enter this key. Keep the encrypted payload shape readable
    // by the previous Worker during rollout/rollback; source metadata never appears in the email body.
    const dedupe = prefix
      ? prefix + preparation!.inboxId + ':' + preparation!.sourceHash + ':' + crypto.randomUUID()
      : await hash(JSON.stringify([tenant, key, recipient.id]))
    if (!prefix && (await db(env).prepare('SELECT 1 FROM notification_batches WHERE dedupe=?').bind(dedupe).first()))
      continue
    const id = crypto.randomUUID()
    const payload = {
      to: profile.email!,
      messages: [{ type: 'text' as const, text }],
      text: preparation ? text : text + '\n' + appLink(env),
    }
    const inserted = await db(env)
      .prepare(
        `INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,route_hash,reason,dedupe,payload_cipher,created_at,expires_at,next_attempt_at)
      SELECT ?,?,?,'email',?,?,?,?,?,?,? WHERE ? IS NULL OR NOT EXISTS(
        SELECT 1 FROM notification_batches WHERE tenant_id=? AND recipient_id=? AND reason='reply_unavailable'
        AND dedupe>=? AND dedupe<? AND ((state='pending' AND expires_at>?) OR
          (state IN ('accepted','failed') AND attempts>0 AND MAX(created_at,COALESCE(first_attempt_at,0),next_attempt_at)>?)))
        ON CONFLICT(dedupe) DO NOTHING`,
      )
      .bind(
        id,
        tenant,
        recipient.id,
        await hash(profile.email!),
        reason,
        dedupe,
        await seal(env, batchAad(tenant, id), payload),
        Date.now(),
        Date.now() + 86400000,
        preparation?.notBefore ?? 0,
        scope,
        tenant,
        recipient.id,
        scope ?? '',
        scope ? scope + '\uffff' : '',
        Date.now(),
        Date.now() - 3600000,
      )
      .run()
    planned += inserted.meta.changes
  }
  return planned
}
const LINE_QUOTA_RECHECK_INTERVAL_MS = 30000
const LINE_QUOTA_RECHECK_WINDOW_MS = 90000
type MonthlyLineBlocker =
  | 'line_service_disabled'
  | 'line_account_unavailable'
  | 'line_account_unreadable'
  | 'line_route_unavailable'
  | 'line_quota_check_failed'
  | 'line_quota_limit_unknown'
  | 'line_monthly_limit_reached'
  | 'line_monthly_capacity_insufficient'
  | 'line_monthly_stopped'
  | 'line_quota_state_unavailable'
type MonthlyLineQuota = { blockedBy: MonthlyLineBlocker | null; month: string; limit: number }
type LineSkipReason =
  MonthlyLineBlocker | 'line_recipient_unlinked' | 'intake_inactive' | 'line_quota_reservation_failed'
type LineSkipOutcome = 'recipient_email_selected' | 'recipient_email_unavailable' | 'line_retry_stopped'

function lineSkipStatements(
  env: ManagedEnv,
  tenant: string,
  recipientId: string,
  inboxIds: string[],
  reason: LineSkipReason,
  outcome: LineSkipOutcome,
) {
  return inboxIds.length
    ? [
        recordLineRouteResult(env, tenant, recipientId, inboxIds, reason),
        ...inboxIds.map(inboxId =>
          auditStatement(env, {
            tenantId: tenant,
            inboxId,
            actorId: 'system:notifications',
            event: 'notification_line_skipped',
            result: reason,
            decision: { recipientId, outcome },
          }),
        ),
      ]
    : []
}

async function monthlyState(
  env: ManagedEnv,
  tenant: string,
  account: NonNullable<Awaited<ReturnType<typeof tenantLineAccount>>>,
): Promise<MonthlyLineQuota> {
  const month = notificationMonth()
  if (env.LINE_NOTIFICATIONS_ENABLED !== 'true') return { blockedBy: 'line_service_disabled', month, limit: 180 }
  const usage = await lineProviderMonthlyUsage(account.accessToken)
  if (!usage || usage.limit === null) {
    const known = usage
      ? null
      : await db(env)
          .prepare('SELECT stopped FROM notification_months WHERE account_key=? AND month=?')
          .bind(account.account_key, month)
          .first<{ stopped: number }>()
    const blockedBy = usage
      ? 'line_quota_limit_unknown'
      : known?.stopped
        ? 'line_monthly_stopped'
        : 'line_quota_check_failed'
    return { blockedBy, month, limit: 180 }
  }
  const limit = Math.min(180, Math.floor(usage.limit * 0.9))
  // The local high-water mark includes reservations before HTTP, even after crashes and uncertain results.
  await db(env)
    .prepare(
      `INSERT INTO notification_months(account_key,month,used,stopped) VALUES(?,?,?,?)
    ON CONFLICT(account_key,month) DO UPDATE SET used=MAX(used,excluded.used),stopped=MAX(stopped,excluded.stopped)`,
    )
    .bind(account.account_key, month, usage.used, +(usage.used >= limit))
    .run()
  const state = await db(env)
    .prepare('SELECT used,stopped FROM notification_months WHERE account_key=? AND month=?')
    .bind(account.account_key, month)
    .first<{ used: number; stopped: number }>()
  if (state?.stopped)
    await operatorAlert(
      env,
      tenant,
      'monthly:' + month,
      'quota',
      '今月のLINE通知を停止し、登録したメールへの通知に切り替えました。翌月は有効な受付期間の新着からLINEへ戻ります。',
    )
  if (!state) return { blockedBy: 'line_quota_state_unavailable', month, limit }
  const blockedBy = state.used >= limit ? 'line_monthly_limit_reached' : state.stopped ? 'line_monthly_stopped' : null
  return { blockedBy, month, limit }
}
// Mail the system could not read is held without any LINE card (reason mail_context_ambiguous). A change in the
// Airbnb mail format held 14 of 18 mails on 2026-11-04, and only the next morning's audit showed it. Only the
// stored reason of the last hour's mail is counted; no content is opened. The hosts still get Airbnb's own
// notification, so only the operator is told.
const UNREADABLE_WINDOW_MS = 3600000
const UNREADABLE_MIN = 2
async function unreadableMail(env: ManagedEnv, c: Connection) {
  const row = await db(env)
    .prepare(
      `SELECT COUNT(*) AS total,COALESCE(SUM(reason='mail_context_ambiguous'),0) AS held FROM inbox
      WHERE tenant_id=? AND connection_id=? AND created_at>? AND created_at<=?`,
    )
    .bind(c.tenant_id, c.id, Date.now() - UNREADABLE_WINDOW_MS, Date.now())
    .first<{ total: number; held: number }>()
  return row && row.held >= UNREADABLE_MIN && row.held * 2 >= row.total ? row : null
}
async function planHealthAlerts(env: ManagedEnv, tenant: string) {
  const connections = await db(env)
    .prepare(
      `SELECT c.* FROM connections c JOIN mailbox_settings s ON s.tenant_id=c.tenant_id AND s.connection_id=c.id
    WHERE c.tenant_id=? AND c.status<>'disconnected' AND s.enabled=1 AND s.ends_at>? ORDER BY c.id LIMIT 20`,
    )
    .bind(tenant, Date.now() / 1000)
    .all<Connection>()
  for (const c of connections.results) {
    const scope = await runtimeScope(env, c)
    if (!scope || scope.after * 1000 > Date.now()) continue
    // Without automatic continuation, the operator hears once that the window is about to end.
    // A window of two days or less was chosen short on purpose and gets no advance notice.
    if (
      !autoExtendEnabled(env) &&
      scope.before - scope.after > SHORT_WINDOW_SECONDS &&
      scope.before * 1000 - Date.now() <= AUTO_EXTEND_LEAD_SECONDS * 1000
    ) {
      const notice = intakeEndingNotice(
        c,
        { startedAt: scope.after * 1000, endsAt: scope.before * 1000 },
        await intakeMailboxLabel(env, c),
      )
      await operatorAlert(env, tenant, notice.key, notice.reason, notice.text)
    }
    const usage = await liveQuotaUsage(env, scope)
    const kind =
      c.status === 'reconnect_required'
        ? 'gmail_reconnect'
        : usage.reads >= scope.maxMessages
          ? 'read_limit'
          : pushStalled(c, Date.now())
            ? 'sync_stalled'
            : null
    const alerts: { kind: string; text: string }[] = []
    if (kind)
      alerts.push({
        kind,
        text:
          kind === 'gmail_reconnect'
            ? 'Gmailの再接続が必要です。Gmail接続の画面で確認してください。'
            : kind === 'read_limit'
              ? '受付期間のメール本文取得上限に達しました。以降はGmailとAirbnbでも直接確認してください。'
              : 'Gmailの新着監視の更新が止まっています。受付状況とGmail接続を確認してください。',
      })
    if (usage.reads < scope.maxMessages && usage.reads * 5 >= scope.maxMessages * 4)
      alerts.push({
        kind: 'read_limit_approaching',
        text: `メール本文取得は${usage.reads}回／上限${scope.maxMessages}回です。上限に達すると新着の取り込みが止まります。受付状況を確認してください。`,
      })
    // Independent of the checks above: a connection can be reading mail and still not understand it.
    const unreadable = await unreadableMail(env, c)
    if (unreadable)
      alerts.push({
        kind: 'mail_unreadable',
        text:
          `Airbnbのメールを読み取れず、通知を見送ったものが直近1時間で${unreadable.held}件（受信${unreadable.total}件中）あります。` +
          'メールの形式が変わった可能性があります。アプリの「確認が必要」で原文を開き、ゲストの質問が含まれていないか確認してください。\n' +
          env.APP_ORIGIN +
          '/?filter=review',
      })
    for (const alert of alerts)
      await operatorAlert(
        env,
        tenant,
        `health:${await liveScopeKey(scope)}:${alert.kind}:${alert.kind === 'read_limit_approaching' ? scope.maxMessages : new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)}`,
        alert.kind,
        alert.text,
      )
  }
}
async function createBatches(
  env: ManagedEnv,
  tenant: string,
  monthly: MonthlyLineQuota,
  account: Awaited<ReturnType<typeof tenantLineAccount>>,
  eligibleAt: number,
) {
  const recipients = await db(env)
    .prepare('SELECT * FROM notification_recipients WHERE tenant_id=? AND deleted_at IS NULL ORDER BY id')
    .bind(tenant)
    .all<RecipientRow>()
  let made = 0
  let heldReminder = false
  // Reuse preparation only within batch construction. sendBatch always reloads before external I/O.
  const checked = new Map<string, ReturnType<typeof usableEvent>>()
  for (const recipient of recipients.results)
    for (const kind of ['inquiry', 'reminder'] as const) {
      if (made >= 20) return { made, heldReminder }
      const events = await db(env)
        .prepare(
          `SELECT e.* FROM notification_deliveries d INDEXED BY notification_deliveries_unbatched_recipient
      CROSS JOIN notification_events e ON e.id=d.event_id
      WHERE e.tenant_id=? AND d.recipient_id=? AND d.kind=? AND d.batch_id IS NULL AND e.not_before<=?
       AND (d.kind<>'reminder' OR NOT EXISTS(SELECT 1 FROM notification_reminder_stops s WHERE s.event_id=e.id))
       AND (?=0 OR e.urgent<>0 OR e.not_before<=? OR e.expires_at<=? OR NOT EXISTS(
         SELECT 1 FROM notification_deliveries l JOIN notification_recipients r ON r.id=l.recipient_id
         LEFT JOIN notification_batches b ON b.id=l.batch_id
         WHERE l.event_id=e.id AND l.kind='inquiry' AND r.tenant_id=e.tenant_id
           AND r.deleted_at IS NULL AND r.line_enabled=1 AND r.line_cipher IS NOT NULL
           AND (l.batch_id IS NULL OR (b.channel='line' AND b.state='pending' AND b.attempts=0))
       ))
      ORDER BY e.urgent DESC,e.not_before,e.id LIMIT 5`,
        )
        .bind(
          tenant,
          recipient.id,
          kind,
          eligibleAt,
          +(
            monthly.blockedBy === 'line_quota_check_failed' &&
            kind === 'inquiry' &&
            Boolean(recipient.line_enabled || recipient.operator)
          ),
          eligibleAt - LINE_QUOTA_RECHECK_WINDOW_MS,
          eligibleAt + LINE_QUOTA_RECHECK_INTERVAL_MS,
        )
        .all<EventRow>()
      if (!events.results.length) continue
      const valid: {
        event: EventRow
        scope: LiveScope
        item: Inbox
        unconfirmed: boolean
        prepared: Awaited<ReturnType<typeof prepareInquiryNotification>>
      }[] = []
      for (const event of events.results) {
        const key = kind + ':' + event.id
        let usable: CheckedEvent
        try {
          if (!checked.has(key)) checked.set(key, usableEvent(env, event, kind === 'reminder'))
          usable = await checked.get(key)!
        } catch (error) {
          if (recoverableStoredPayloadError(error)) {
            await db(env)
              .prepare('UPDATE notification_events SET not_before=MAX(not_before,?) WHERE tenant_id=? AND id=?')
              .bind(Date.now() + 60000, tenant, event.id)
              .run()
            continue
          }
          if (!deterministicStoredPayloadError(error)) throw error
          await db(env).batch([
            db(env)
              .prepare(
                'DELETE FROM notification_deliveries WHERE event_id=? AND recipient_id=? AND kind=? AND batch_id IS NULL',
              )
              .bind(event.id, recipient.id, kind),
            auditStatement(env, {
              tenantId: tenant,
              inboxId: event.id,
              actorId: 'system:notifications',
              event: 'notification_delivery_result',
              result: 'stored_source_invalid',
              decision: { kind },
            }),
          ])
          continue
        }
        if (!('stopReason' in usable) && usable.prepared.decision === 'operator') {
          await preparationAlert(env, usable.item, usable.receivedAtMs)
        }
        if (
          !('stopReason' in usable) &&
          usable.prepared.decision !== 'operator' &&
          !(recipient.line_enabled && !allowsHostLine(usable.prepared.decision))
        )
          valid.push({
            event,
            scope: usable.scope,
            item: usable.item,
            unconfirmed: usable.unconfirmedLayout,
            prepared: usable.prepared,
          })
        else {
          const reason = 'stopReason' in usable ? usable.stopReason : 'reply_not_ready'
          const hostAlreadyReplied = kind === 'reminder' && reason === 'host_reply_check'
          await db(env).batch([
            ...(hostAlreadyReplied
              ? [
                  db(env)
                    .prepare(
                      'INSERT INTO notification_reminder_stops(reason,tenant_id,event_id) VALUES(?,?,?) ON CONFLICT(event_id) DO NOTHING',
                    )
                    .bind(reason, tenant, event.id),
                ]
              : []),
            db(env)
              .prepare(
                'DELETE FROM notification_deliveries WHERE event_id=? AND recipient_id=? AND kind=? AND batch_id IS NULL',
              )
              .bind(event.id, recipient.id, kind),
            auditStatement(env, {
              tenantId: tenant,
              inboxId: event.id,
              actorId: 'system:notifications',
              event: 'notification_delivery_result',
              result: reason,
              decision: { kind },
            }),
          ])
          heldReminder ||= hostAlreadyReplied
        }
      }
      if (!valid.length) continue
      const profile = await availableDestination(() => recipientProfile(env, recipient))
      if (!profile) continue
      const lineInquiry = kind === 'inquiry' && !!recipient.line_enabled
      const blockedBy = lineInquiry ? (recipient.line_cipher ? monthly.blockedBy : 'line_recipient_unlinked') : null
      const channel = lineInquiry && account && blockedBy === null ? 'line' : 'email'
      const inquiryIds = valid.map(({ event }) => event.id)
      if (
        (channel === 'line' && !recipient.line_enabled) ||
        (channel === 'email' && !recipient.email_enabled && !recipient.line_enabled)
      )
        continue
      if (channel === 'email' && !emailReady(env, profile.email)) {
        // A LINE recipient without a verified address has no email fallback of their own. The operator receives the
        // same inquiry by email, so drop this recipient's delivery instead of holding it for a later LINE push.
        if (lineInquiry && blockedBy) {
          await db(env).batch([
            ...valid.map(({ event }) =>
              db(env)
                .prepare(
                  'DELETE FROM notification_deliveries WHERE event_id=? AND recipient_id=? AND kind=? AND batch_id IS NULL',
                )
                .bind(event.id, recipient.id, kind),
            ),
            auditStatement(env, {
              tenantId: tenant,
              actorId: 'system:notifications',
              event: 'notification_delivery_result',
              result: 'line_unavailable_operator_email',
              decision: { channel: 'line', items: valid.length },
            }),
            ...lineSkipStatements(env, tenant, recipient.id, inquiryIds, blockedBy, 'recipient_email_unavailable'),
          ])
        }
        continue
      }
      const to =
        channel === 'line'
          ? await availableDestination(() =>
              openParsed(env, recipientLineAad(tenant, recipient.id), recipient.line_cipher!, LineUser),
            )
          : profile.email!
      if (!to) continue
      const payloads = await Promise.all(
        valid.map(async ({ event, item, unconfirmed, prepared }) => {
          if (kind !== 'inquiry')
            return {
              card: null,
              text:
                '【未対応の問い合わせ】アプリの一覧で確認し、対応後に「対応済みにする」を押してください。\n' +
                appLink(env, event.id),
            }
          const cardNow = prepared.card
          const stored = {
            card: cardNow,
            text: [
              ...cardTexts(cardNow.contents.header),
              ...cardTexts(cardNow.contents.body),
              appLink(env, event.id),
            ].join('\n'),
          }
          if (!unconfirmed || !(await receivedByOneMailboxOnly(env, tenant, item))) return stored
          const card = withArrivalNote(stored.card)
          return {
            card,
            text: [...cardTexts(card.contents.header), ...cardTexts(card.contents.body), appLink(env, event.id)].join(
              '\n',
            ),
          }
        }),
      )
      const messages = payloads.map(p => p.card ?? { type: 'text' as const, text: p.text })
      const payload = BatchPayload.parse({
        to,
        messages,
        text: payloads.map(p => p.text).join('\n\n────\n\n'),
        messageInboxIds: inquiryIds,
      })
      const id = crypto.randomUUID()
      await db(env).batch([
        db(env)
          .prepare(
            `INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,account_key,route_hash,reason,payload_cipher,created_at,expires_at,line_fallback)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            id,
            tenant,
            recipient.id,
            channel,
            channel === 'line' ? account!.account_key : null,
            await hash(channel === 'line' ? JSON.stringify([account!.account_key, to]) : to),
            kind,
            await seal(env, batchAad(tenant, id), payload),
            Date.now(),
            Math.min(...valid.map(v => v.scope.before * 1000), Date.now() + 23 * 3600000),
            +(channel === 'email' && kind === 'inquiry' && !!recipient.line_enabled && !!recipient.line_cipher),
          ),
        ...valid.map(({ event }) =>
          db(env)
            .prepare(
              'UPDATE notification_deliveries SET batch_id=? WHERE event_id=? AND recipient_id=? AND kind=? AND batch_id IS NULL',
            )
            .bind(id, event.id, recipient.id, kind),
        ),
        ...(blockedBy
          ? lineSkipStatements(env, tenant, recipient.id, inquiryIds, blockedBy, 'recipient_email_selected')
          : []),
      ])
      made++
    }
  return { made, heldReminder }
}
async function reserveMonthlyLine(env: ManagedEnv, batch: BatchRow, month: string, limit: number): Promise<boolean> {
  // A retry reuses the same LINE request key and the existing reservation for this month.
  if (batch.reserved_month === month) return true
  const database = db(env)
  const [reserved] = await database.batch([
    database
      .prepare('UPDATE notification_months SET used=used+1 WHERE account_key=? AND month=? AND stopped=0 AND used<?')
      .bind(batch.account_key, month, limit),
    database
      .prepare('UPDATE notification_batches SET reserved_month=? WHERE id=? AND tenant_id=? AND changes()>0')
      .bind(month, batch.id, batch.tenant_id),
  ])
  return reserved.meta.changes > 0
}
async function sendBatch(
  env: ManagedEnv,
  batch: BatchRow,
  monthly: MonthlyLineQuota,
  account: Awaited<ReturnType<typeof tenantLineAccount>>,
): Promise<void> {
  let requestId: string | null = null
  const postpone = (at: number) =>
    db(env)
      .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
      .bind(at, batch.id, batch.tenant_id)
      .run()
  const items = await db(env)
    .prepare('SELECT event_id,kind FROM notification_deliveries WHERE batch_id=?')
    .bind(batch.id)
    .all<{ event_id: string; kind: string }>()
  const lineSkip = (reason: LineSkipReason, outcome: LineSkipOutcome) =>
    lineSkipStatements(
      env,
      batch.tenant_id,
      batch.recipient_id,
      items.results.filter(item => item.kind === 'inquiry').map(item => item.event_id),
      reason,
      outcome,
    )
  const terminal = async (
    state: 'accepted' | 'cancelled' | 'failed',
    reason: string,
    options: { retry?: string[]; inboxId?: string; lineSkip?: D1PreparedStatement[] } = {},
  ) => {
    const settledLineInquiries =
      batch.channel === 'line'
        ? items.results
            .filter(item => item.kind === 'inquiry' && !options.retry?.includes(item.event_id))
            .map(item => item.event_id)
        : []
    await db(env).batch([
      db(env)
        .prepare(
          `UPDATE notification_batches SET state=?,payload_cipher=NULL,
          next_attempt_at=CASE WHEN reason='reply_unavailable' AND ?=1 THEN ? ELSE next_attempt_at END WHERE id=? AND tenant_id=?`,
        )
        .bind(state, +['provider_accepted', 'provider_failed'].includes(reason), Date.now(), batch.id, batch.tenant_id),
      ...(settledLineInquiries.length
        ? [
            recordLineRouteResult(
              env,
              batch.tenant_id,
              batch.recipient_id,
              settledLineInquiries,
              state === 'accepted' ? null : reason,
            ),
          ]
        : []),
      ...(batch.channel === 'line'
        ? await lineReportResultStatements(
            env,
            batch.tenant_id,
            'routed',
            batch.id,
            state === 'accepted' ? 'accepted' : 'failed',
            reason,
            requestId,
          )
        : []),
      ...(options.retry ?? []).map(id =>
        db(env)
          .prepare('UPDATE notification_deliveries SET batch_id=NULL WHERE batch_id=? AND event_id=?')
          .bind(batch.id, id),
      ),
      auditStatement(env, {
        tenantId: batch.tenant_id,
        inboxId: options.inboxId,
        actorId: 'system:notifications',
        event: 'notification_delivery_result',
        result: reason,
        decision: { channel: batch.channel, items: items.results.length },
      }),
      ...(options.lineSkip ?? []),
      ...(state === 'accepted' && batch.reason === 'inquiry'
        ? items.results.map(item => notifiedStatement(env, batch.tenant_id, item.event_id, Date.now()))
        : []),
    ])
  }
  const cancelAndPreserveOtherWork = async (reason: string, blocked: string[]) => {
    const retry: string[] = []
    // An altered email gets a new identity. An attempted LINE payload may already have arrived: never split
    // or rewrite that retry. Rebuilding an unattempted LINE batch cannot duplicate an external acceptance.
    if (batch.channel === 'email' || batch.attempts === 0)
      for (const item of items.results) {
        if (blocked.includes(item.event_id)) continue
        const event = await db(env)
          .prepare('SELECT * FROM notification_events WHERE tenant_id=? AND id=?')
          .bind(batch.tenant_id, item.event_id)
          .first<EventRow>()
        let usable: CheckedEvent | null
        try {
          usable = event && (await usableEvent(env, event, item.kind === 'reminder'))
        } catch (error) {
          if (recoverableStoredPayloadError(error)) {
            retry.push(item.event_id)
            continue
          }
          if (!deterministicStoredPayloadError(error)) throw error
          // Keep the blocked item attached until the batch is terminal so a crash cannot bypass revalidation.
          continue
        }
        if (
          usable &&
          !('stopReason' in usable) &&
          usable.prepared.decision !== 'operator' &&
          usable.prepared.decision !== 'ignore' &&
          (batch.channel === 'email' || allowsHostLine(usable.prepared.decision))
        )
          retry.push(item.event_id)
      }
    await terminal('cancelled', reason, { retry, inboxId: blocked.length === 1 ? blocked[0] : undefined })
  }
  if (
    questionsOnlyLine(env) &&
    batch.channel === 'line' &&
    (batch.reason !== 'inquiry' || items.results.some(i => i.kind !== 'inquiry'))
  )
    return terminal('cancelled', 'questions_only_line')
  // Unanswered reminders are never sent to LINE, including batches made before this policy.
  if (batch.channel === 'line' && (batch.reason === 'reminder' || items.results.some(i => i.kind === 'reminder')))
    return terminal('cancelled', 'reminder_disabled')
  if (!batch.payload_cipher || batch.expires_at <= Date.now() || batch.attempts >= 3)
    return terminal('failed', 'expired_or_exhausted')
  const recipient = await db(env)
    .prepare('SELECT * FROM notification_recipients WHERE tenant_id=? AND id=? AND deleted_at IS NULL')
    .bind(batch.tenant_id, batch.recipient_id)
    .first<RecipientRow>()
  if (!recipient) return terminal('cancelled', 'recipient_removed')
  let profile: Awaited<ReturnType<typeof recipientProfile>>
  try {
    profile = await recipientProfile(env, recipient)
  } catch (error) {
    if (recoverableStoredPayloadError(error)) {
      await db(env)
        .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
        .bind(Date.now() + 60000, batch.id, batch.tenant_id)
        .run()
      return
    }
    if (deterministicStoredPayloadError(error)) return terminal('cancelled', 'recipient_profile_invalid')
    throw error
  }
  let payload: z.infer<typeof BatchPayload>
  try {
    payload = await openParsed(env, batchAad(batch.tenant_id, batch.id), batch.payload_cipher, BatchPayload)
  } catch (error) {
    if (recoverableStoredPayloadError(error)) {
      await db(env)
        .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
        .bind(Date.now() + 60000, batch.id, batch.tenant_id)
        .run()
      return
    }
    if (!deterministicStoredPayloadError(error)) throw error
    return terminal('failed', 'stored_payload_invalid', {
      retry: batch.attempts === 0 ? items.results.map(item => item.event_id) : [],
    })
  }
  const operatorBackup =
    batch.channel === 'email' && batch.reason === 'inquiry' && recipient.operator === 1 && !recipient.line_enabled
  if (batch.reason === 'host_reply_check') {
    const source = inquiryIdFromAppLink(env, payload.text)
    if (source) {
      const current = await db(env)
        .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=?')
        .bind(batch.tenant_id, source)
        .first<Inbox>()
      if (!current || ['closed', 'sent'].includes(current.status) || (await reconcileAnsweredLineInquiry(env, current)))
        return terminal('cancelled', 'inquiry_already_handled', { inboxId: source })
    }
  }
  // A provider-accepted host LINE covers the ordinary operator copy. Keep fallback for every other inquiry.
  if (operatorBackup) {
    const covered = await db(env)
      .prepare(
        `SELECT DISTINCT target.event_id FROM notification_deliveries target
        JOIN notification_deliveries sent ON sent.event_id=target.event_id AND sent.kind='inquiry'
        JOIN notification_batches line ON line.id=sent.batch_id AND line.tenant_id=?
        WHERE target.batch_id=? AND line.channel='line' AND line.state='accepted'`,
      )
      .bind(batch.tenant_id, batch.id)
      .all<{ event_id: string }>()
    if (covered.results.length)
      return cancelAndPreserveOtherWork(
        'covered_by_host_line',
        covered.results.map(row => row.event_id),
      )
    if (monthly.blockedBy === 'line_quota_check_failed' && batch.attempts === 0) {
      const until = await db(env)
        .prepare(
          `SELECT MIN(line.next_attempt_at) AS due FROM notification_deliveries target
           JOIN notification_deliveries l ON l.event_id=target.event_id AND l.kind='inquiry'
           JOIN notification_batches line ON line.id=l.batch_id AND line.tenant_id=?
           WHERE target.batch_id=? AND line.channel='line' AND line.state='pending'
             AND line.attempts=0 AND line.next_attempt_at>?
             AND NOT EXISTS(SELECT 1 FROM notification_deliveries u JOIN notification_events e ON e.id=u.event_id
               WHERE u.batch_id=target.batch_id AND e.urgent<>0)`,
        )
        .bind(batch.tenant_id, batch.id, Date.now())
        .first<number>('due')
      if (until !== null && until < batch.expires_at) {
        await postpone(until)
        return
      }
    }
  }
  let attentionReviewText: string | undefined
  if (batch.reason === 'reply_unavailable') {
    const parts = batch.dedupe?.split(':') ?? []
    const metadata = PreparationNotice.safeParse({ cause: parts[2], inboxId: parts[4], sourceHash: parts[5] })
    const preparation =
      parts.length === 7 && parts[0] === 'preparation' && parts[1] === 'v1' && metadata.success ? metadata.data : null
    if (preparation) {
      const prefix = `preparation:v1:${preparation.cause}:${await hash(JSON.stringify([batch.tenant_id, batch.recipient_id]))}:`
      const recent = await db(env)
        .prepare(
          `SELECT 1 FROM notification_batches WHERE tenant_id=? AND recipient_id=?
        AND id<>? AND reason='reply_unavailable' AND dedupe>=? AND dedupe<?
        AND state IN ('accepted','failed') AND attempts>0
        AND MAX(created_at,COALESCE(first_attempt_at,0),next_attempt_at)>? LIMIT 1`,
        )
        .bind(batch.tenant_id, batch.recipient_id, batch.id, prefix, prefix + '\uffff', Date.now() - 3600000)
        .first()
      if (recent) return terminal('cancelled', 'preparation_group_recently_notified')
    }
    const source = preparation?.inboxId ?? inquiryIdFromAppLink(env, payload.text)
    const current = source
      ? await db(env)
          .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=?')
          .bind(batch.tenant_id, source)
          .first<Inbox>()
      : null
    if (
      !current?.content_cipher ||
      ['closed', 'sent'].includes(current.status) ||
      current.expires_at <= Date.now() ||
      suppressLineInquiry(current) ||
      (preparation && (await hash(current.content_cipher)) !== preparation.sourceHash)
    )
      return terminal('cancelled', 'preparation_source_changed')
    let currentContent: Content
    try {
      currentContent = await openParsed(env, inboxAad(current), current.content_cipher, ContentSchema)
    } catch (error) {
      if (recoverableStoredPayloadError(error)) {
        await db(env)
          .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
          .bind(Date.now() + 60000, batch.id, batch.tenant_id)
          .run()
        return
      }
      if (!deterministicStoredPayloadError(error)) throw error
      return cancelAndPreserveOtherWork('stored_source_invalid', [current.id])
    }
    if (hostNotificationText(currentContent)) return terminal('cancelled', 'preparation_source_changed')
    const intentReview = isIntentReview(env, current, preparation?.cause)
    if (intentReview && !current.urgent) {
      const due = intentReviewDue(current, currentContent.internalDate)
      if (Date.now() < due) {
        await postpone(due)
        return
      }
      if (await reconcileAnsweredLineInquiry(env, current))
        return terminal('cancelled', 'inquiry_already_handled', { inboxId: current.id })
    }
    if (current.reason === CHECKOUT_LAUNDRY_REVIEW)
      attentionReviewText =
        '退室後、洗濯機の上に物を置いたという連絡があります。置かれた物と必要な対応を確認してください。\n' +
        appLink(env, current.id)
    else if (intentReview)
      attentionReviewText =
        'ゲストへの対応が必要か自動で判断できませんでした。\n問い合わせを開いて、連絡内容を確認してください。\n' +
        appLink(env, current.id)
    const presentationIssue =
      preparation?.cause === 'display' || payload.text.startsWith('通知本文の回答例を検証できなかったため')
    if (!presentationIssue && (await prepareInquiryNotification(env, current, currentContent)).decision !== 'operator')
      return terminal('cancelled', 'preparation_recovered')
  }
  const fallbackToEmail = async (reason: LineSkipReason): Promise<void> => {
    // No verified address of their own: the operator already receives this inquiry by email.
    if (!emailReady(env, profile.email))
      return terminal('cancelled', 'line_unavailable_operator_email', {
        lineSkip: lineSkip(reason, 'recipient_email_unavailable'),
      })
    const fallback = { ...payload, to: profile.email! }
    const cipher = await seal(env, batchAad(batch.tenant_id, batch.id), fallback)
    const routeHash = await hash(profile.email!)
    await db(env).batch([
      db(env)
        .prepare(
          "UPDATE notification_batches SET channel='email',account_key=NULL,route_hash=?,payload_cipher=?,line_fallback=1 WHERE id=?",
        )
        .bind(routeHash, cipher, batch.id),
      ...lineSkip(reason, 'recipient_email_selected'),
    ])
    return sendBatch(
      env,
      { ...batch, channel: 'email', account_key: null, route_hash: routeHash, payload_cipher: cipher },
      monthly,
      account,
    )
  }
  const scopes: LiveScope[] = []
  const lineReceipts: { item: Inbox; receivedAtMs: number }[] = []
  let quotaRecheckUntil = Math.min(batch.created_at + LINE_QUOTA_RECHECK_WINDOW_MS, batch.expires_at)
  for (const item of items.results) {
    const event = await db(env)
      .prepare('SELECT * FROM notification_events WHERE tenant_id=? AND id=?')
      .bind(batch.tenant_id, item.event_id)
      .first<EventRow>()
    let usable: CheckedEvent | null
    try {
      usable = event && (await usableEvent(env, event, item.kind === 'reminder'))
    } catch (error) {
      if (recoverableStoredPayloadError(error)) {
        await db(env)
          .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
          .bind(Date.now() + 60000, batch.id, batch.tenant_id)
          .run()
        return
      }
      if (!deterministicStoredPayloadError(error)) throw error
      return cancelAndPreserveOtherWork('stored_source_invalid', [item.event_id])
    }
    if (!usable) return cancelAndPreserveOtherWork('notification_source_missing', [item.event_id])
    if ('stopReason' in usable) return cancelAndPreserveOtherWork(usable.stopReason, [item.event_id])
    if (usable.prepared.decision === 'operator') {
      await preparationAlert(env, usable.item, usable.receivedAtMs)
      return cancelAndPreserveOtherWork('reply_not_ready', [item.event_id])
    }
    if ((batch.channel === 'line' || recipient.line_enabled) && !allowsHostLine(usable.prepared.decision))
      return cancelAndPreserveOtherWork('reply_not_ready', [item.event_id])
    if (
      item.kind === 'inquiry' &&
      (usable.propertyRevisionChanged ||
        (batch.channel === 'line' && (questionsOnlyLine(env) || usable.prepared.decision === 'answer')))
    ) {
      const shown = payload.messageInboxIds
        ? payload.messages[payload.messageInboxIds.indexOf(item.event_id)]
        : payload.messages.find(
            m =>
              m.type === 'flex' &&
              m.contents.footer.contents.some(
                p =>
                  p.type === 'button' &&
                  p.action.type === 'uri' &&
                  new URL(p.action.uri).searchParams.get('inbox') === item.event_id,
              ),
          )
      if (
        !shown ||
        shown.type !== 'flex' ||
        !(usable.propertyRevisionChanged || questionsOnlyLine(env)
          ? sameInquiryContent(shown, usable.prepared.card)
          : sameNotificationReply(shown, usable.prepared.card))
      ) {
        // Retire the stale immutable payload. An unattempted batch can be rebuilt
        // with all still eligible inquiries, including the one whose facts changed.
        if (usable.propertyRevisionChanged)
          return batch.attempts === 0
            ? cancelAndPreserveOtherWork('property_version_changed', [])
            : terminal('cancelled', 'property_version_changed')
        await preparationAlert(env, usable.item, usable.receivedAtMs, 'display')
        return cancelAndPreserveOtherWork('reply_panel_changed', [item.event_id])
      }
    }
    scopes.push(usable.scope)
    quotaRecheckUntil = usable.item.urgent ? 0 : Math.min(quotaRecheckUntil, usable.scope.before * 1000)
    if (batch.channel === 'line' && item.kind === 'inquiry')
      lineReceipts.push({ item: usable.item, receivedAtMs: usable.receivedAtMs })
  }
  if (batch.channel === 'line') {
    if (!account || account.account_key !== batch.account_key || !recipient.line_enabled || !recipient.line_cipher)
      return terminal('cancelled', 'line_route_changed')
    let user: string
    try {
      user = await openParsed(env, recipientLineAad(batch.tenant_id, recipient.id), recipient.line_cipher, LineUser)
    } catch (error) {
      if (recoverableStoredPayloadError(error)) {
        await db(env)
          .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
          .bind(Date.now() + 60000, batch.id, batch.tenant_id)
          .run()
        return
      }
      if (deterministicStoredPayloadError(error)) return terminal('cancelled', 'recipient_profile_invalid')
      throw error
    }
    if (payload.to !== user || (await hash(JSON.stringify([account.account_key, user]))) !== batch.route_hash)
      return terminal('cancelled', 'line_route_changed')
    const noLineBudget = (reason: LineSkipReason) =>
      batch.attempts === 0
        ? fallbackToEmail(reason)
        : terminal('failed', 'line_retry_budget_unavailable', { lineSkip: lineSkip(reason, 'line_retry_stopped') })
    const now = Date.now()
    // The previous attempt may have reached LINE. Never create a replacement for an attempted payload.
    if (monthly.blockedBy && (batch.attempts === 0 || batch.reserved_month !== monthly.month)) {
      if (
        monthly.blockedBy === 'line_quota_check_failed' &&
        batch.attempts === 0 &&
        quotaRecheckUntil > now + LINE_QUOTA_RECHECK_INTERVAL_MS
      ) {
        await postpone(now + LINE_QUOTA_RECHECK_INTERVAL_MS)
        return
      }
      return noLineBudget(monthly.blockedBy)
    }
    if (scopes.some(scope => scope.beta.paused || now < scope.after * 1000 || now >= scope.before * 1000))
      return noLineBudget('intake_inactive')
    if (!(await reserveMonthlyLine(env, batch, monthly.month, monthly.limit)))
      return noLineBudget('line_quota_reservation_failed')
  } else if (
    !emailReady(env, profile.email) ||
    payload.to !== profile.email ||
    (await hash(profile.email!)) !== batch.route_hash ||
    (!recipient.email_enabled && !recipient.line_enabled)
  )
    return terminal('cancelled', 'email_route_changed')
  // Persist attempts before external I/O. LINE always reuses this UUID and exact payload.
  await db(env).batch([
    db(env)
      .prepare(
        `UPDATE notification_batches SET attempts=attempts+1,first_attempt_at=COALESCE(first_attempt_at,?),
        next_attempt_at=CASE WHEN reason='reply_unavailable' THEN ? ELSE next_attempt_at END WHERE id=?`,
      )
      .bind(Date.now(), Date.now(), batch.id),
    ...(batch.channel === 'line'
      ? await lineReportAttemptStatements(
          env,
          batch.tenant_id,
          'routed',
          batch.id,
          items.results.map(i => i.event_id),
          payload.messages,
          payload.messageInboxIds,
        )
      : []),
  ])
  let accepted = false,
    rejected = false
  try {
    if (batch.channel === 'line') {
      // The timer stops once the response is handled, so it does not hold the Durable Object for 8 s.
      await withTimeout(8000, async signal => {
        const response = await fetch('https://api.line.me/v2/bot/message/push', {
          method: 'POST',
          redirect: 'manual',
          signal,
          headers: {
            authorization: 'Bearer ' + account!.accessToken,
            'content-type': 'application/json',
            'x-line-retry-key': batch.id,
          },
          body: JSON.stringify({ to: payload.to, messages: payload.messages }),
        })
        requestId = response.headers.get('x-line-accepted-request-id') ?? response.headers.get('x-line-request-id')
        const outcome = classifyLineResponse(response.status, response.headers.get('x-line-accepted-request-id'))
        accepted = outcome === 'accepted'
        rejected = outcome === 'rejected'
        await response.body?.cancel()
      })
    } else {
      if (!env.NOTIFICATION_EMAIL || !env.NOTIFICATION_EMAIL_FROM) fail('notification_email_not_ready', 503)
      await env.NOTIFICATION_EMAIL.send({
        from: env.NOTIFICATION_EMAIL_FROM,
        to: payload.to,
        subject:
          batch.reason === 'reply_unavailable'
            ? attentionReviewText
              ? 'Stay Inbox：ゲストへの対応が必要か確認してください'
              : 'Stay Inbox：返信案の準備を確認してください'
            : batch.reason === 'read_limit_approaching'
              ? 'Stay Inbox：メール取得上限が近づいています'
              : batch.reason === 'read_limit'
                ? 'Stay Inbox：メール取得上限に達しました'
                : batch.reason === 'mail_unreadable'
                  ? 'Stay Inbox：読み取れないメールがあります'
                  : batch.reason === 'host_reply_check'
                    ? 'Stay Inbox：ホスト返信の確認候補'
                    : batch.reason === 'inquiry'
                      ? operatorBackup
                        ? 'Stay Inbox：LINE受付未確認の問い合わせ ' + items.results.length + '件'
                        : 'Stay Inbox：問い合わせと返信案'
                      : 'Stay Inbox：受付と未対応のお知らせ',
        text: operatorBackup
          ? [
              'ホスト向けLINEの受付を確認できていない問い合わせがあります。',
              '対応: 問い合わせを開き、返信や対応が必要か確認してください。',
              ...items.results.map(({ event_id }, index) => index + 1 + '. ' + appLink(env, event_id)),
            ].join('\n')
          : batch.reason === 'reply_unavailable'
            ? (attentionReviewText ?? payload.text) + '\n未対応の一覧 ' + env.APP_ORIGIN + '/?filter=all'
            : payload.text,
        headers: { 'X-Stay-Inbox-Notification': batch.id },
      })
      accepted = true
    }
  } catch {
    /* Fixed states only: provider exceptions may contain addresses and credentials. */
  }
  if (accepted) {
    await terminal('accepted', 'provider_accepted')
    for (const { item, receivedAtMs } of lineReceipts)
      await observePipeline(
        'line_accepted',
        { id: item.connection_id, tenant_id: item.tenant_id },
        {
          messageId: item.message_id,
          receivedAtMs,
        },
      )
    return
  }
  if (rejected || batch.attempts + 1 >= 3) return terminal('failed', 'provider_failed')
  await db(env).batch([
    db(env)
      .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=?')
      .bind(Date.now() + 60000 * 2 ** batch.attempts, batch.id),
    ...(batch.channel === 'line'
      ? await lineReportResultStatements(
          env,
          batch.tenant_id,
          'routed',
          batch.id,
          'unknown',
          'transport_uncertain',
          requestId,
        )
      : []),
  ])
}
// Caller holds the tenant notification coordinator mutex, including across external I/O.
export async function flushTenantNotifications(env: ManagedEnv, tenant: string): Promise<number | null> {
  if (env.KEY_ROTATION_ENABLED === 'true') return null
  const reportsDue = await flushLineReports(env, tenant)
  const settings = await notificationSettings(env, tenant)
  if (
    !settings?.enabled ||
    !betaEnabled(env) ||
    !(await db(env).prepare("SELECT 1 FROM tenants WHERE id=? AND status='active'").bind(tenant).first())
  )
    return reportsDue
  await planReminders(env, tenant)
  await planHealthAlerts(env, tenant)
  let account: Awaited<ReturnType<typeof tenantLineAccount>> = null,
    lineAccountUnreadable = false
  try {
    account = await tenantLineAccount(env, tenant)
  } catch (error) {
    if (!deterministicStoredPayloadError(error) && !recoverableStoredPayloadError(error)) throw error
    lineAccountUnreadable = true
  }
  const eligibleAt = Date.now()
  const hasLine = await db(env)
    .prepare(
      `SELECT 1 FROM notification_recipients r WHERE r.tenant_id=? AND r.line_enabled=1
    AND r.line_cipher IS NOT NULL AND r.deleted_at IS NULL AND (EXISTS(SELECT 1 FROM notification_deliveries d
    JOIN notification_events e ON e.id=d.event_id WHERE d.recipient_id=r.id AND d.kind='inquiry' AND d.batch_id IS NULL AND e.not_before<=?)
    OR EXISTS(SELECT 1 FROM notification_batches b WHERE b.recipient_id=r.id AND b.channel='line' AND b.state='pending' AND b.next_attempt_at<=?)) LIMIT 1`,
    )
    .bind(tenant, eligibleAt, eligibleAt)
    .first()
  const monthly: MonthlyLineQuota =
    account && hasLine
      ? await monthlyState(env, tenant, account)
      : {
          blockedBy: account
            ? 'line_route_unavailable'
            : lineAccountUnreadable
              ? 'line_account_unreadable'
              : 'line_account_unavailable',
          month: notificationMonth(),
          limit: 180,
        }
  if (account && monthly.blockedBy === null) {
    const count = await db(env)
      .prepare(
        `SELECT COUNT(*) AS n FROM notification_recipients r WHERE r.tenant_id=? AND r.line_enabled=1
      AND r.line_cipher IS NOT NULL AND r.deleted_at IS NULL AND EXISTS(SELECT 1 FROM notification_deliveries d
      JOIN notification_events e ON e.id=d.event_id WHERE d.recipient_id=r.id AND d.kind='inquiry' AND d.batch_id IS NULL AND e.not_before<=?)`,
      )
      .bind(tenant, eligibleAt)
      .first<{ n: number }>()
    if (count?.n) {
      const ledger = await db(env)
        .prepare('SELECT used FROM notification_months WHERE account_key=? AND month=?')
        .bind(account.account_key, monthly.month)
        .first<{ used: number }>()
      if ((ledger?.used ?? 180) + count.n > monthly.limit) {
        await db(env)
          .prepare('UPDATE notification_months SET stopped=1 WHERE account_key=? AND month=?')
          .bind(account.account_key, monthly.month)
          .run()
        monthly.blockedBy = 'line_monthly_capacity_insufficient'
      }
    }
  }
  const { made, heldReminder } = await createBatches(env, tenant, monthly, account, eligibleAt)
  const batches = await db(env)
    .prepare(
      `SELECT * FROM notification_batches WHERE tenant_id=? AND state='pending' AND next_attempt_at<=?
      ORDER BY CASE WHEN channel='email' AND reason='inquiry' THEN 1 ELSE 0 END,created_at,id LIMIT 20`,
    )
    .bind(tenant, eligibleAt)
    .all<BatchRow>()
  for (const batch of batches.results) {
    try {
      if (!lineAccountUnreadable || batch.channel !== 'line') {
        await sendBatch(env, batch, monthly, account)
        continue
      }
    } catch (error) {
      if (!recoverableStoredPayloadError(error)) throw error
    }
    await db(env)
      .prepare('UPDATE notification_batches SET next_attempt_at=? WHERE id=? AND tenant_id=?')
      .bind(Date.now() + 60000, batch.id, tenant)
      .run()
  }
  if (account) {
    const ledger = await db(env)
      .prepare('SELECT used,stopped FROM notification_months WHERE account_key=? AND month=?')
      .bind(account.account_key, monthly.month)
      .first<{ used: number; stopped: number }>()
    if (ledger && (ledger.stopped || ledger.used >= monthly.limit)) {
      await db(env)
        .prepare('UPDATE notification_months SET stopped=1 WHERE account_key=? AND month=?')
        .bind(account.account_key, monthly.month)
        .run()
      await operatorAlert(
        env,
        tenant,
        'monthly:' + monthly.month,
        'quota',
        '今月のLINE通知を停止し、登録したメールへの通知に切り替えました。翌月の新着から自動でLINEへ戻ります。',
      )
    }
  }
  const next = await db(env)
    .prepare(
      `SELECT MIN(due) AS due, MIN(nextEligible) AS nextEligible FROM (
    SELECT MIN(e.not_before) AS due, MIN(CASE WHEN d.kind='inquiry' AND e.not_before>? THEN e.not_before END) AS nextEligible
      FROM notification_events e JOIN notification_deliveries d ON d.event_id=e.id
      WHERE e.tenant_id=? AND d.batch_id IS NULL AND e.expires_at>? AND e.payload_cipher IS NOT NULL
      AND (d.kind<>'reminder' OR NOT EXISTS(SELECT 1 FROM notification_reminder_stops s WHERE s.event_id=e.id))
    UNION ALL SELECT MIN(next_attempt_at),MIN(CASE WHEN next_attempt_at>? THEN next_attempt_at END)
      FROM notification_batches WHERE tenant_id=? AND state='pending'
    UNION ALL SELECT MIN(b.first_attempt_at+7200000),NULL FROM notification_batches b JOIN notification_deliveries d ON d.batch_id=b.id
      JOIN inbox i ON i.id=d.event_id JOIN notification_events e ON e.id=d.event_id
      WHERE b.tenant_id=? AND b.state='accepted' AND b.reason='inquiry' AND i.status IN ('review','draft_only')
      AND NOT EXISTS(SELECT 1 FROM notification_reminder_stops s WHERE s.event_id=e.id)
      AND b.first_attempt_at+7200000>? AND NOT EXISTS(SELECT 1 FROM notification_deliveries r WHERE r.event_id=d.event_id AND r.kind='reminder'))`,
    )
    .bind(eligibleAt, tenant, Date.now(), eligibleAt, tenant, tenant, Date.now())
    .first<{ due: number | null; nextEligible: number | null }>()
  const deliveryDue = next?.due ?? null
  const finalReportsDue = await flushLineReports(env, tenant)
  const due =
    deliveryDue === null
      ? finalReportsDue
      : finalReportsDue === null
        ? deliveryDue
        : Math.min(deliveryDue, finalReportsDue)
  // A new inquiry or retry can become due during this pass. Pick it up
  // on the next pass so it gets the same quota check as other eligible work.
  const now = Date.now()
  const nextEligible = next?.nextEligible ?? Infinity
  if (nextEligible <= now || due === null || due > now || made > 0 || heldReminder || batches.results.length > 0)
    return due
  // Back off blocked routes without postponing other deliveries or reports.
  const nextReport = finalReportsDue !== null && finalReportsDue > now ? finalReportsDue : Infinity
  return Math.min(
    now + (monthly.blockedBy === 'line_quota_check_failed' ? LINE_QUOTA_RECHECK_INTERVAL_MS : 300000),
    nextEligible,
    nextReport,
  )
}
