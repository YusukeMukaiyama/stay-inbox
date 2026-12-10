import { z } from 'zod'
import { db, inbox, auditStatement } from './db'
import { hash, inboxAad, open, seal } from './crypto'
import { ContentSchema, type Content, type Inbox, type ManagedEnv } from './types'
import { hostNotificationText, hostRepliedLastText, structuredViews } from './notification-structure'
import { emailReady } from './notification-settings'
import { FlexNotification } from './line-presentation'

import { guestLineNeed, questionsOnlyLine, type GuestLineNeed } from './guest-line-policy'
import { conversationLimitHeld } from './notification-policy'

const DAY = 86400000
const InquiryNeed = z.enum(['urgent', 'intent', 'host_context'])
const Payload = z.object({
  to: z.email(),
  guests: z
    .array(
      z.object({
        inboxId: z.string(),
        subject: z.string(),
        original: z.string(),
        translation: z.string(),
        verified: z.boolean(),
        learnedFaqUsed: z.boolean().optional(),
      }),
    )
    .max(5),
  messages: z.array(z.unknown()).max(5),
  inquiryNeed: InquiryNeed.optional(),
})
interface Report {
  id: string
  tenant_id: string
  source_kind: string
  source_id: string
  state: string
  reason: string
  provider_request_id: string | null
  payload_cipher: string | null
  revision: number
  mail_state: string
  mail_attempts: number
  next_attempt_at: number
  created_at: number
  updated_at: number
}
const aad = (tenant: string, id: string) => `line-report:${tenant}:${id}`
const enabled = (env: ManagedEnv) => !!env.LINE_AUDIT_EMAIL
const identity = (tenant: string, kind: string, id: string) =>
  hash(JSON.stringify(['line-report-v1', tenant, kind, id]))

// A timed-out inquiry record is provisional. Check each assigned LINE route,
// including routes whose recipient settings changed after the batch was made.
export const inquiryLineAccepted = `(EXISTS(
  SELECT 1 FROM notification_deliveries d
  JOIN notification_recipients n ON n.tenant_id=r.tenant_id AND n.id=d.recipient_id
  LEFT JOIN notification_batches b ON b.tenant_id=r.tenant_id AND b.id=d.batch_id AND b.recipient_id=d.recipient_id
  WHERE d.event_id=r.source_id AND d.kind='inquiry' AND (n.line_enabled=1 OR b.channel='line')
  GROUP BY d.event_id
  HAVING COUNT(*)=COUNT(CASE WHEN b.channel='line' AND b.state='accepted' THEN 1 END)
) OR EXISTS(
  SELECT 1 FROM line_outbox o WHERE o.tenant_id=r.tenant_id AND o.inbox_id=r.source_id AND o.state='accepted'
    AND NOT EXISTS(SELECT 1 FROM notification_settings s WHERE s.tenant_id=r.tenant_id)
))`

// Routed work can outlive the inquiry report's initial deadline, for example
// when a delivery alarm is delayed or LINE retries are scheduled.
export const inquiryLinePending = `(r.source_kind='inquiry' AND r.reason IN ('awaiting_line','line_not_sent') AND ? AND EXISTS(
  SELECT 1 FROM notification_deliveries d
  JOIN notification_events e ON e.id=d.event_id AND e.tenant_id=r.tenant_id
  JOIN tenants t ON t.id=e.tenant_id AND t.status='active'
  JOIN notification_settings s ON s.tenant_id=e.tenant_id AND s.enabled=1
  JOIN tenant_line_accounts a ON a.tenant_id=e.tenant_id
  JOIN notification_recipients n ON n.id=d.recipient_id AND n.tenant_id=e.tenant_id
    AND n.line_enabled=1 AND n.line_cipher IS NOT NULL AND n.deleted_at IS NULL
  LEFT JOIN notification_batches b ON b.id=d.batch_id AND b.tenant_id=e.tenant_id AND b.recipient_id=d.recipient_id
  WHERE d.event_id=r.source_id AND d.kind='inquiry' AND e.payload_cipher IS NOT NULL
    AND MIN(e.expires_at,COALESCE(b.expires_at,e.expires_at))>?
    AND (d.batch_id IS NULL OR (b.channel='line' AND b.state='pending' AND b.account_key=a.account_key
      AND b.payload_cipher IS NOT NULL))
))`

export function inquiryLinePendingParams(env: ManagedEnv, now: number) {
  const lineEnabled = env.LINE_NOTIFICATIONS_ENABLED === 'true'
  return [+(lineEnabled && env.BETA_ENABLED === 'true'), now] as const
}
function guest(item: Inbox, content: Content) {
  const v = structuredViews(content.body, content.structure)
  return {
    inboxId: item.id,
    subject: content.subject,
    original: v.verified ? v.guestText : content.body,
    translation: v.verified ? v.translationText : '',
    verified: v.verified && v.automationReady,
  }
}
async function statement(
  env: ManagedEnv,
  tenant: string,
  kind: string,
  source: string,
  items: { item: Inbox; content: Content; learnedFaqUsed?: boolean }[],
  messages: unknown[],
  state: string,
  inquiryNeed?: z.infer<typeof InquiryNeed>,
) {
  const id = await identity(tenant, kind, source),
    now = Date.now()
  const payload = Payload.parse({
    to: env.LINE_AUDIT_EMAIL,
    guests: items.map(i => ({ ...guest(i.item, i.content), learnedFaqUsed: i.learnedFaqUsed })),
    messages,
    inquiryNeed,
  })
  return db(env)
    .prepare(
      `INSERT INTO line_delivery_reports(id,tenant_id,source_kind,source_id,inbox_ids,connection_ids,state,reason,payload_cipher,next_attempt_at,created_at,updated_at,content_expires_at,retain_until)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,source_kind,source_id) DO NOTHING`,
    )
    .bind(
      id,
      tenant,
      kind,
      source,
      JSON.stringify(items.map(i => i.item.id)),
      JSON.stringify([...new Set(items.map(i => i.item.connection_id))]),
      state,
      state === 'waiting' ? 'awaiting_line' : 'transport_uncertain',
      await seal(env, aad(tenant, id), payload),
      now + 180000,
      now,
      now,
      Math.min(now + 30 * DAY, ...items.map(i => i.item.expires_at)),
      now + 180 * DAY,
    )
}

// Atomic with ingestion: an inquiry that never reaches a LINE outbox is still accounted for.
export async function inquiryLineReportStatements(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  intakeNeed?: GuestLineNeed,
): Promise<D1PreparedStatement[]> {
  const questionsOnly = questionsOnlyLine(env)
  if (
    !enabled(env) ||
    !content.authenticated ||
    (!questionsOnly && item.reason === 'no_request_detected') ||
    conversationLimitHeld(item) ||
    hostNotificationText(content) ||
    hostRepliedLastText(content) !== null
  )
    return []
  const v = structuredViews(content.body, content.structure)
  if (!v.guestText.trim() && !content.body.trim()) return []
  const need = questionsOnly ? (intakeNeed ?? (await guestLineNeed(env, item, content, v))) : undefined
  if (need === 'ignore' || need === 'unconfirmed') return []
  // Keep encrypted reports readable by the preceding version during a rollback.
  const reportNeed = need === 'direct_question' ? 'intent' : need
  return [await statement(env, item.tenant_id, 'inquiry', item.id, [{ item, content }], [], 'waiting', reportNeed)]
}

// A daily audit can read the decision made at intake even after the property or conversation changes.
export async function recordedInquiryNeed(env: ManagedEnv, tenant: string, row: Pick<Report, 'id' | 'payload_cipher'>) {
  if (!row.payload_cipher) return undefined
  try {
    return Payload.parse(await open(env, aad(tenant, row.id), row.payload_cipher)).inquiryNeed
  } catch {
    return undefined
  }
}

// Must commit BEFORE external LINE I/O. Contains exact message objects, never a channel token.
export async function lineReportAttemptStatements(
  env: ManagedEnv,
  tenant: string,
  kind: 'legacy' | 'routed',
  source: string,
  ids: string[],
  messages: unknown[],
  messageInboxIds?: string[],
): Promise<D1PreparedStatement[]> {
  if (!enabled(env)) return []
  const items = []
  for (const id of ids) {
    const item = await inbox(env, tenant, id)
    if (!item.content_cipher) throw Error('line_report_source_missing')
    const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
    const index = messageInboxIds ? messageInboxIds.indexOf(id) : ids.length === 1 && messages.length === 1 ? 0 : -1
    const card = FlexNotification.safeParse(messages[index])
    // Record provenance only for a complete reply with a copy button in this exact payload.
    const learnedFaqUsed =
      card.success &&
      item.status === 'draft_only' &&
      content.draftSource === 'template' &&
      content.draft === content.preparedDraft &&
      content.faqResolution?.kind === 'faq' &&
      card.data.contents.footer.contents.some(part => part.type === 'button' && part.action.type === 'clipboard')
        ? content.replySupport?.faqIds.some(id => /^(?:learned_[A-Za-z0-9_-]{43}|reviewed_[0-9a-f]{32})$/.test(id))
        : undefined
    items.push({ item, content, learnedFaqUsed })
  }
  return [await statement(env, tenant, kind, source, items, messages, 'attempted')]
}

// Commit together with the existing delivery result. An ambiguous result may later become accepted.
export async function lineReportResultStatements(
  env: ManagedEnv,
  tenant: string,
  kind: 'legacy' | 'routed',
  source: string,
  state: 'accepted' | 'failed' | 'unknown',
  reason: string,
  requestId: string | null = null,
): Promise<D1PreparedStatement[]> {
  if (!enabled(env)) return []
  return [
    db(env)
      .prepare(
        `UPDATE line_delivery_reports SET state=?,reason=?,provider_request_id=COALESCE(?,provider_request_id),
    mail_state=CASE WHEN state=? THEN mail_state
      WHEN ?='accepted' AND mail_message_id IS NULL THEN 'cancelled' ELSE 'pending' END,
    revision=revision+CASE WHEN state<>? THEN 1 ELSE 0 END,
    next_attempt_at=CASE WHEN state<>? THEN ? ELSE next_attempt_at END,updated_at=?
    WHERE tenant_id=? AND id=? AND (state<>'accepted' OR ?='accepted')`,
      )
      .bind(
        state,
        reason,
        requestId?.slice(0, 200) ?? null,
        state,
        state,
        state,
        state,
        Date.now(),
        Date.now(),
        tenant,
        await identity(tenant, kind, source),
        state,
      ),
  ]
}

// A global verified address is not authority to read every customer's guest messages.
export async function reportAudienceAllowed(env: ManagedEnv, tenant: string, email: string) {
  const recipient = await db(env)
    .prepare(
      `SELECT 1 FROM notification_recipients r JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=? AND t.status='active' AND r.email_hash=? AND r.operator=1 AND r.email_enabled=1 AND r.deleted_at IS NULL`,
    )
    .bind(tenant, await hash(email))
    .first()
  if (recipient) return true
  const members = await db(env)
    .prepare(
      `SELECT u.id,u.email_cipher FROM users u JOIN memberships m ON m.user_id=u.id JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=? AND t.status='active' AND m.role IN ('owner','reviewer')`,
    )
    .bind(tenant)
    .all<{ id: string; email_cipher: string }>()
  for (const u of members.results) {
    if (
      z
        .email()
        .parse(await open(env, `user:${u.id}`, u.email_cipher))
        .toLowerCase() === email.toLowerCase()
    )
      return true
  }
  return false
}

// Used only to avoid a second preparation email to the same authorized report recipient.
// Retained reports are never redirected after a notification address changes.
export async function hasInquiryReportFor(env: ManagedEnv, tenant: string, inboxId: string, email: string) {
  const row = await db(env)
    .prepare(
      "SELECT id,payload_cipher FROM line_delivery_reports WHERE tenant_id=? AND source_kind='inquiry' AND source_id=? AND payload_cipher IS NOT NULL AND content_expires_at>? AND mail_state<>'cancelled'",
    )
    .bind(tenant, inboxId, Date.now())
    .first<{ id: string; payload_cipher: string }>()
  if (!row) return false
  try {
    const payload = Payload.parse(await open(env, aad(tenant, row.id), row.payload_cipher))
    return payload.to.toLowerCase() === email.toLowerCase()
  } catch {
    return false
  }
}

function messageText(env: ManagedEnv, row: Report, payload: z.infer<typeof Payload>) {
  const outcome =
    row.state === 'accepted'
      ? 'LINEの受付を確認しました'
      : row.state === 'unknown'
        ? 'LINEの送信結果を確認できません'
        : 'ホストにLINEを送れませんでした'
  const action =
    row.state === 'accepted'
      ? '先にお知らせしたLINEは、その後LINE側で受け付けられました。'
      : row.state === 'unknown'
        ? 'LINEは届いている可能性があります。案件を開き、対応状況を確認してください。'
        : '案件を開き、ホストに連絡が必要か確認してください。'
  const links = payload.guests.map(
    (g, index) => index + 1 + '. ' + env.APP_ORIGIN + '/?inbox=' + encodeURIComponent(g.inboxId),
  )
  return {
    subject: 'Stay Inbox：' + outcome + '（' + links.length + '件）',
    text: [action, ...links].join('\n'),
  }
}

// Runs under the existing tenant notification DO mutex. Email failures never cause a LINE resend.
export async function flushLineReports(env: ManagedEnv, tenant: string): Promise<number | null> {
  if (!enabled(env) || env.KEY_ROTATION_ENABLED === 'true') return null
  const now = Date.now()
  const pendingParams = inquiryLinePendingParams(env, now)
  await db(env).batch([
    db(env)
      .prepare(
        `UPDATE line_delivery_reports SET mail_state='cancelled'
      WHERE tenant_id=? AND state='accepted' AND mail_message_id IS NULL AND mail_state IN ('pending','sending')`,
      )
      .bind(tenant),
    db(env)
      .prepare(
        `UPDATE line_delivery_reports AS r SET state='covered',
      reason=CASE WHEN state='failed' THEN 'covered_by_host_line' ELSE reason END,
      mail_state=CASE WHEN mail_state='sent' THEN 'sent' ELSE 'cancelled' END,updated_at=?
      WHERE tenant_id=? AND source_kind='inquiry' AND (
        (state='waiting' AND (
          EXISTS(SELECT 1 FROM line_delivery_reports d,json_each(d.inbox_ids) j WHERE d.tenant_id=r.tenant_id AND d.source_kind<>'inquiry' AND j.value=r.source_id)
          OR EXISTS(SELECT 1 FROM inbox i WHERE i.tenant_id=r.tenant_id AND i.id=r.source_id AND (i.status IN ('closed','sent') OR (i.reason='no_request_detected' AND i.urgent=0)))
        )) OR ((state='waiting' OR (state='failed' AND reason='line_not_sent')) AND ${inquiryLineAccepted})
      )`,
      )
      .bind(now, tenant),
    db(env)
      .prepare(
        `UPDATE line_delivery_reports AS r SET state='failed',reason='line_not_sent',updated_at=?
      WHERE tenant_id=? AND state='waiting' AND next_attempt_at<=? AND NOT ${inquiryLinePending}`,
      )
      .bind(now, tenant, now, ...pendingParams),
    db(env)
      .prepare(
        `UPDATE line_delivery_reports SET state='unknown',reason='result_not_recorded',updated_at=? WHERE tenant_id=? AND state='attempted' AND next_attempt_at<=?`,
      )
      .bind(now, tenant, now),
    db(env)
      .prepare(
        `UPDATE line_delivery_reports AS r SET mail_state='cancelled'
      WHERE tenant_id=? AND state IN ('failed','unknown') AND mail_state='pending'
      AND json_array_length(inbox_ids)>0 AND NOT EXISTS(
        SELECT 1 FROM json_each(r.inbox_ids) i WHERE NOT EXISTS(
          SELECT 1 FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
          WHERE d.event_id=i.value AND d.kind='inquiry' AND b.tenant_id=r.tenant_id AND b.channel='email'
          AND b.state='accepted' AND b.route_hash=?))`,
      )
      .bind(tenant, await hash(env.LINE_AUDIT_EMAIL!)),
  ])
  const rows = await db(env)
    .prepare(
      `SELECT r.* FROM line_delivery_reports r WHERE tenant_id=? AND payload_cipher IS NOT NULL AND content_expires_at>?
    AND state IN ('accepted','failed','unknown') AND mail_state IN ('pending','sending') AND next_attempt_at<=?
    AND NOT ${inquiryLinePending} ORDER BY created_at,id LIMIT 20`,
    )
    .bind(tenant, now, now, ...pendingParams)
    .all<Report>()
  for (const row of rows.results) {
    const claimed = await db(env)
      .prepare(
        `UPDATE line_delivery_reports SET mail_state='sending',mail_attempts=mail_attempts+1,next_attempt_at=?
      WHERE tenant_id=? AND id=? AND revision=? AND mail_state IN ('pending','sending') AND next_attempt_at<=?`,
      )
      .bind(now + 120000, tenant, row.id, row.revision, now)
      .run()
    if (claimed.meta.changes !== 1) continue
    try {
      const payload = Payload.parse(await open(env, aad(tenant, row.id), row.payload_cipher!))
      if (payload.to !== env.LINE_AUDIT_EMAIL || !emailReady(env, payload.to)) throw Error('report_email_not_ready')
      if (!(await reportAudienceAllowed(env, tenant, payload.to))) {
        await db(env).batch([
          db(env)
            .prepare(
              "UPDATE line_delivery_reports SET mail_state='cancelled' WHERE tenant_id=? AND id=? AND revision=?",
            )
            .bind(tenant, row.id, row.revision),
          auditStatement(env, {
            tenantId: tenant,
            actorId: 'system:line-report',
            event: 'line_report_email',
            result: 'recipient_not_authorized',
            decision: { reportId: row.id },
          }),
        ])
        continue
      }

      const message = messageText(env, row, payload)
      const result = await env.NOTIFICATION_EMAIL!.send({
        from: env.NOTIFICATION_EMAIL_FROM!,
        to: payload.to,
        ...message,
        html:
          '<pre>' + message.text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!) + '</pre>',
        headers: { 'X-Stay-Inbox-Line-Report': row.id + ':' + row.revision },
      })
      await db(env).batch([
        db(env)
          .prepare(
            `UPDATE line_delivery_reports SET mail_state='sent',mail_message_id=? WHERE tenant_id=? AND id=? AND revision=?`,
          )
          .bind(result.messageId, tenant, row.id, row.revision),
        auditStatement(env, {
          tenantId: tenant,
          actorId: 'system:line-report',
          event: 'line_report_email',
          result: 'provider_accepted',
          decision: { reportId: row.id, revision: row.revision },
        }),
      ])
    } catch {
      await db(env)
        .prepare(
          `UPDATE line_delivery_reports SET mail_state='pending',next_attempt_at=? WHERE tenant_id=? AND id=? AND revision=?`,
        )
        .bind(Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(row.mail_attempts, 6)), tenant, row.id, row.revision)
        .run()
      console.warn(JSON.stringify({ event: 'line_report_email_pending', reportId: row.id }))
    }
  }
  const next = await db(env)
    .prepare(
      `SELECT MIN(CASE WHEN ${inquiryLinePending} THEN MAX(next_attempt_at,?) ELSE next_attempt_at END) AS due
    FROM line_delivery_reports r WHERE tenant_id=? AND payload_cipher IS NOT NULL AND content_expires_at>?
    AND mail_state IN ('pending','sending') AND state<>'covered'`,
    )
    .bind(...pendingParams, now + 60000, tenant, now)
    .first<{ due: number | null }>()
  return next?.due ?? null
}
