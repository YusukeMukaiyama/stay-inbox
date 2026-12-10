import {
  airbnbConversation as conversation,
  storedHostReplyCandidate,
  checkedHostHistory,
  sentWithinReplyHour,
} from './host-reply-matching'
import { hostCoverageKey, originalParts, coverageStatus, verifiedReasons } from './question-analysis'
import { HOST_COVERAGE_VERSION } from './question-analysis-schema'
import { db, inbox, property } from './db'
import { hash, open, seal, inboxAad } from './crypto'
import { headerValues, type GmailMessage } from './gmail'
import { hostNotificationText, structuredViews } from './notification-structure'
import { replyEvidence } from './reply-evidence'
import { deterministicBlock } from './safety'
import { requireAllowedHash } from './access'
import { sharedWorkPendingSql } from './shared-work'
import { CHECKOUT_LAUNDRY_REVIEW } from './guest-line-policy'
import { HOST_FAQ_LEARNING_LEASE_MS, hostFaqJobDeadline, hostFaqLearningEnabled } from './host-faq-learning-jobs'
import {
  ContentSchema,
  draftOnlyGuarded,
  fail,
  ManagedError,
  type ManagedEnv,
  type Connection,
  type Content,
  type Inbox,
} from './types'

export const HOST_REPLY_CLOSED = 'host_reply_confirmed'
export const HOST_COVERAGE_CLOSED = 'host_reply_coverage_confirmed'
interface Link {
  id: string
  tenant_id: string
  connection_id: string
  message_id: string
  inbox_id: string | null
  conversation_hash: string | null
  listing_id: string | null
  speaker: 'host' | 'guest' | 'unknown'
  sent_at: number | null
  received_at: number
  content_cipher: string | null
  expires_at: number
}
const aad = (r: Pick<Link, 'tenant_id' | 'connection_id' | 'id'>) =>
  `airbnb-message:${r.tenant_id}:${r.connection_id}:${r.id}`
const sameText = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim()

export function providerMessageTime(metadata: GmailMessage) {
  const values = headerValues(metadata, 'date'),
    received = Number(metadata.internalDate)
  const date = values.length === 1 ? Date.parse(values[0]) : NaN
  // A missing, future or stale provider timestamp is a barrier, never a guessed reply order.
  return Number.isFinite(date) && date <= received && received - date <= 7 * 86400000 ? date : null
}
export async function hostNoticeAlreadySaved(env: ManagedEnv, c: Connection, messageId: string) {
  return db(env)
    .prepare(
      "SELECT conversation_hash FROM airbnb_message_links WHERE tenant_id=? AND connection_id=? AND message_id=? AND speaker='host'",
    )
    .bind(c.tenant_id, c.id, messageId)
    .first<{ conversation_hash: string | null }>()
}
export async function guestMessageLink(
  env: ManagedEnv,
  c: Connection,
  item: Inbox,
  content: Content,
  metadata: GmailMessage,
) {
  const key = await conversation(content)
  if (!key) return null
  const views = structuredViews(content.body, content.structure)
  return db(env)
    .prepare(
      `INSERT INTO airbnb_message_links(id,tenant_id,connection_id,message_id,inbox_id,conversation_hash,listing_id,speaker,sent_at,received_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,connection_id,message_id) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(),
      c.tenant_id,
      c.id,
      metadata.id,
      item.id,
      key,
      content.listingId!,
      views.verified && views.automationReady ? 'guest' : 'unknown',
      providerMessageTime(metadata),
      Number(metadata.internalDate),
      item.expires_at,
    )
}
export async function saveHostNotice(
  env: ManagedEnv,
  c: Connection,
  content: Content,
  metadata: GmailMessage,
  learningWindow?: { after: number; before: number },
) {
  if (!hostNotificationText(content)) fail('host_notice_invalid')
  const id = crypto.randomUUID(),
    key = await conversation(content),
    now = Date.now()
  const d = db(env)
  const expires = now + 30 * 86400000
  const received = Number(metadata.internalDate)
  const insert = d
    .prepare(
      `INSERT INTO airbnb_message_links(id,tenant_id,connection_id,message_id,conversation_hash,listing_id,speaker,sent_at,received_at,content_cipher,expires_at)
    VALUES(?,?,?,?,?,?,'host',?,?,?,?) ON CONFLICT(tenant_id,connection_id,message_id) DO NOTHING`,
    )
    .bind(
      id,
      c.tenant_id,
      c.id,
      metadata.id,
      key,
      content.listingId ?? null,
      providerMessageTime(metadata),
      received,
      await seal(env, aad({ tenant_id: c.tenant_id, connection_id: c.id, id }), content),
      expires,
    )
  const seed =
    learningWindow &&
    hostFaqLearningEnabled(env) &&
    received >= learningWindow.after * 1000 &&
    received < learningWindow.before * 1000 &&
    now >= learningWindow.after * 1000 &&
    now < learningWindow.before * 1000
  if (seed)
    await d.batch([
      insert,
      d
        .prepare(
          `INSERT INTO host_faq_learning_jobs(notice_id,due_at,expires_at)
           SELECT ?,?,? WHERE changes()=1`,
        )
        .bind(id, now + HOST_FAQ_LEARNING_LEASE_MS, hostFaqJobDeadline(now, learningWindow.before, expires)),
    ])
  else await insert.run()
  if (key) await reconcileHostReply(env, c.tenant_id, key)
}
export async function reconcileInboxHostReply(env: ManagedEnv, item: Inbox) {
  const link = await db(env)
    .prepare('SELECT conversation_hash FROM airbnb_message_links WHERE tenant_id=? AND inbox_id=?')
    .bind(item.tenant_id, item.id)
    .first<{ conversation_hash: string | null }>()
  if (link?.conversation_hash) await reconcileHostReply(env, item.tenant_id, link.conversation_hash)
}
// A LINE alarm can run after the coverage assessment is saved and before the
// mailbox finishes reconciliation. Reuse that proof at delivery time.
export async function reconcileAnsweredLineInquiry(env: ManagedEnv, item: Inbox): Promise<boolean> {
  if (
    item.urgent ||
    item.reason === CHECKOUT_LAUNDRY_REVIEW ||
    !item.property_id ||
    !item.content_cipher ||
    !draftOnlyGuarded(env) ||
    env.KEY_ROTATION_ENABLED === 'true'
  )
    return false
  try {
    const at = Date.now()
    const link = await db(env)
      .prepare(
        `SELECT g.conversation_hash FROM airbnb_message_links g
        WHERE g.tenant_id=? AND g.inbox_id=? AND g.speaker='guest' AND g.sent_at IS NOT NULL AND g.expires_at>?
        AND EXISTS(SELECT 1 FROM airbnb_message_links h WHERE h.tenant_id=g.tenant_id
          AND h.conversation_hash=g.conversation_hash AND h.speaker='host' AND h.sent_at>g.sent_at AND h.sent_at<=?
          AND h.received_at<=? AND h.expires_at>?)
        ORDER BY g.sent_at DESC,g.id DESC LIMIT 1`,
      )
      .bind(item.tenant_id, item.id, at, at, at, at)
      .first<{ conversation_hash: string }>()
    if (!link) return false
    await reconcileHostReply(env, item.tenant_id, link.conversation_hash, item.id)
    const current = await inbox(env, item.tenant_id, item.id)
    return current.status === 'closed' || current.status === 'sent'
  } catch {
    // Delivery remains available when optional reconciliation cannot prove closure.
    console.warn(JSON.stringify({ event: 'line_host_reply_reconciliation_unavailable' }))
    return false
  }
}
// Reconcile stored replies and keep the guest inquiry that followed a reply separate.
export async function reconcileHostReply(env: ManagedEnv, tenantId: string, key: string, expectedInboxId?: string) {
  if (!draftOnlyGuarded(env) || env.KEY_ROTATION_ENABLED === 'true') return
  const now = Date.now()
  const active = await db(env).prepare("SELECT 1 FROM tenants WHERE id=? AND status='active'").bind(tenantId).first()
  if (!active) return
  const host = await db(env)
    .prepare(
      `SELECT * FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=? AND speaker='host'
    AND expires_at>? ORDER BY COALESCE(sent_at,received_at) DESC,id DESC LIMIT 1`,
    )
    .bind(tenantId, key, now)
    .first<Link>()
  if (!host?.sent_at || !host.content_cipher || host.sent_at > now || host.received_at > now) return
  const guest = await db(env)
    .prepare(
      `SELECT * FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=? AND speaker!='host'
    AND expires_at>? AND COALESCE(sent_at,received_at)<=? ORDER BY COALESCE(sent_at,received_at) DESC,id DESC LIMIT 1`,
    )
    .bind(tenantId, key, now, host.sent_at)
    .first<Link>()
  if (
    !guest?.inbox_id ||
    (expectedInboxId !== undefined && guest.inbox_id !== expectedInboxId) ||
    guest.speaker !== 'guest' ||
    !guest.sent_at ||
    host.sent_at <= guest.sent_at
  )
    return
  // Equal-time arrivals cannot be ordered confidently, including distinct guest copies.
  const ties = await db(env)
    .prepare(
      `SELECT COUNT(*) AS n,COUNT(CASE WHEN COALESCE(sent_at,received_at)<=? THEN 1 END) AS through_reply
      FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=?
    AND speaker!='host' AND COALESCE(sent_at,received_at)>=? AND expires_at>?`,
    )
    .bind(host.sent_at, tenantId, key, guest.sent_at, now)
    .first<{ n: number; through_reply: number }>()
  if (ties?.through_reply !== 1) return
  const item = await inbox(env, tenantId, guest.inbox_id)
  if (
    !['review', 'draft_only'].includes(item.status) ||
    item.reason === 'no_request_detected' ||
    item.reason === CHECKOUT_LAUNDRY_REVIEW ||
    item.urgent ||
    !item.content_cipher ||
    !item.property_id ||
    item.expires_at <= now
  )
    return
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  const reply = ContentSchema.parse(await open(env, aad(host), host.content_cipher))
  const hostText = hostNotificationText(reply),
    views = structuredViews(content.body, content.structure)
  const peers = await db(env)
    .prepare(
      `SELECT * FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=? AND speaker='host'
    AND sent_at=? AND expires_at>? LIMIT 4`,
    )
    .bind(tenantId, key, host.sent_at, now)
    .all<Link>()
  if (peers.results.length > 3) return
  for (const peer of peers.results) {
    if (!peer.content_cipher) return
    const other = ContentSchema.parse(await open(env, aad(peer), peer.content_cipher))
    const text = hostNotificationText(other)
    if (!text || !hostText || sameText(text) !== sameText(hostText)) return
  }
  if (
    !hostText ||
    (await conversation(reply)) !== key ||
    (await conversation(content)) !== key ||
    !views.verified ||
    !views.automationReady ||
    deterministicBlock(views.tripwireText)
  )
    return
  const exact =
    item.status === 'draft_only' &&
    content.draftSource === 'template' &&
    !content.pendingReply &&
    content.faqResolution?.kind !== 'partial' &&
    !!content.draft.trim() &&
    sameText(content.draft) === sameText(hostText)
  const withinHour = sentWithinReplyHour(guest.received_at, host.sent_at)
  let timelyReply = withinHour && exact
  let history: Awaited<ReturnType<typeof checkedHostHistory>> = null
  if (!exact) {
    history = await checkedHostHistory(env, tenantId, key, guest.sent_at)
    if (!history?.complete || history.latest.id !== host.id || history.latest.content_cipher !== host.content_cipher)
      return
    const context = await hostCoverageKey(views, history.replies)
    // The original request and every reply in the assessment must still match.
    const source = await hash(item.content_cipher)
    const matches = (x: { inboxId: string; sourceKey: string; contextKey: string }) =>
      x.inboxId === item.id && x.sourceKey === source && x.contextKey === context
    const entry = history.content.hostMatches?.find(matches)
    const a = entry?.assessment
    if (
      !a ||
      a.version !== HOST_COVERAGE_VERSION ||
      a.contextKey !== context ||
      a.partCount !== originalParts(views).length
    )
      return
    const statuses = originalParts(views).map((_, i) => coverageStatus(a, i))
    timelyReply =
      withinHour &&
      (history.content.relatedHostReplies?.find(matches)?.related ??
        (history.replies.length === 1 && statuses.includes('answered')))
    if (!timelyReply) {
      if (
        item.reason === 'wifi_service_issue' ||
        !statuses.includes('answered') ||
        statuses.some(x => x !== 'answered' && x !== 'context')
      )
        return
      const reasons = await verifiedReasons(item, content)
      const ordinary =
        reasons &&
        statuses.every((x, i) => {
          const reason = reasons.answers['reason_' + i]
          return (
            reason &&
            (x === 'context' ? reason.choice === 'context' : ['faq_missing', 'covered'].includes(reason.choice)) &&
            reason.confidence >= 0.95 &&
            (reason.probabilities[reason.choice] ?? 0) >= 0.95
          )
        })
      const supported =
        item.status === 'draft_only' && content.faqResolution?.kind === 'faq' && content.replySupport
          ? await replyEvidence(env, item, content)
          : null
      if (!ordinary && (reasons || !(supported?.current && !supported.edited && !supported.reviewQuestions.length)))
        return
      if (content.pendingReply) return
    }
  }
  if (!timelyReply && ties.n !== 1) return
  const closedReason = exact || timelyReply ? HOST_REPLY_CLOSED : HOST_COVERAGE_CLOSED
  const p = await property(env, tenantId, item.property_id)
  if (
    p.mode !== 'draft_only' ||
    !p.facts_confirmed ||
    p.external_listing_id !== guest.listing_id ||
    p.config_revision !== item.config_revision ||
    p.facts_revision !== item.facts_revision ||
    p.faq_revision !== item.faq_revision
  )
    return
  if (exact && content.replySupport) {
    const evidence = await replyEvidence(env, item, content)
    if (!evidence?.current || evidence.edited || evidence.reviewQuestions.length) return
  }
  // Both connections must still belong to admitted mailboxes in this tenant.
  const connectionIds = [
    ...new Set([item.connection_id, host.connection_id, ...(history?.sources.map(s => s.connectionId) ?? [])]),
  ]
  const connections = await db(env)
    .prepare(
      `SELECT id,email_hash FROM connections WHERE tenant_id=? AND id IN (${connectionIds.map(() => '?').join(',')}) AND status IN ('active','degraded')`,
    )
    .bind(tenantId, ...connectionIds)
    .all<{ id: string; email_hash: string }>()
  if (connections.results.length !== connectionIds.length) return
  for (const c of connections.results) {
    try {
      await requireAllowedHash(env, c.email_hash, false, tenantId)
    } catch (error) {
      if (error instanceof ManagedError && error.status === 403) return
      throw error
    }
  }
  const auditId = crypto.randomUUID()
  // Status, ciphertext and latest-message predicates are tested again atomically.
  // The audit exists only for the winning UPDATE; a concurrent edit/arrival stays open.
  await db(env).batch([
    db(env)
      .prepare(
        `UPDATE inbox SET status='closed',reason=? WHERE tenant_id=? AND id=? AND status=? AND urgent=0 AND content_cipher=? AND expires_at>?
      AND NOT ${sharedWorkPendingSql()}
      AND NOT EXISTS(SELECT 1 FROM airbnb_message_links l WHERE l.tenant_id=? AND l.conversation_hash=? AND l.speaker!='host'
        AND l.id<>? AND l.expires_at>? AND COALESCE(l.sent_at,l.received_at)>=?
        AND (?=0 OR COALESCE(l.sent_at,l.received_at)<=?))
      AND EXISTS(SELECT 1 FROM properties p WHERE p.tenant_id=inbox.tenant_id AND p.id=inbox.property_id AND p.mode='draft_only' AND p.facts_confirmed=1
        AND p.config_revision=inbox.config_revision AND p.facts_revision=inbox.facts_revision AND p.faq_revision=inbox.faq_revision)
      AND EXISTS(SELECT 1 FROM airbnb_message_links h JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
        WHERE h.tenant_id=inbox.tenant_id AND h.id=? AND h.content_cipher=? AND h.expires_at>? AND c.status IN ('active','degraded'))
      AND EXISTS(SELECT 1 FROM connections c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=inbox.tenant_id AND c.id=inbox.connection_id
        AND c.status IN ('active','degraded') AND t.status='active')
      AND (?=0 OR ((SELECT COUNT(*) FROM airbnb_message_links h JOIN connections hc ON hc.tenant_id=h.tenant_id AND hc.id=h.connection_id WHERE h.tenant_id=? AND h.conversation_hash=? AND h.speaker='host' AND h.sent_at>? AND h.sent_at<=? AND h.received_at<=? AND h.expires_at>? AND hc.status='active')=?
        AND NOT EXISTS(SELECT 1 FROM json_each(?) source WHERE NOT EXISTS(SELECT 1 FROM airbnb_message_links h JOIN connections hc ON hc.tenant_id=h.tenant_id AND hc.id=h.connection_id WHERE h.tenant_id=? AND h.id=json_extract(source.value,'$.id') AND h.content_cipher=json_extract(source.value,'$.cipher') AND h.sent_at=json_extract(source.value,'$.sentAt') AND h.received_at=json_extract(source.value,'$.receivedAt') AND h.expires_at=json_extract(source.value,'$.expiresAt') AND h.expires_at>? AND hc.status='active'))))`,
      )
      .bind(
        closedReason,
        tenantId,
        item.id,
        item.status,
        item.content_cipher,
        now,
        tenantId,
        key,
        guest.id,
        now,
        guest.sent_at,
        +timelyReply,
        host.sent_at,
        host.id,
        host.content_cipher,
        now,
        exact ? 0 : 1,
        tenantId,
        key,
        guest.sent_at,
        now,
        now,
        now,
        history?.sources.length ?? 0,
        JSON.stringify(history?.sources ?? []),
        tenantId,
        now,
      ),
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,created_at,decision_json)
      SELECT ?,tenant_id,connection_id,id,'host_reply_detected','system:host-notice',?,?,? FROM inbox
      WHERE tenant_id=? AND id=? AND status='closed' AND reason=? AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.tenant_id=? AND a.inbox_id=? AND a.event='host_reply_detected')`,
      )
      .bind(
        auditId,
        closedReason,
        now,
        timelyReply ? JSON.stringify({ replyWithinHour: true }) : null,
        tenantId,
        item.id,
        closedReason,
        tenantId,
        item.id,
      ),
    db(env)
      .prepare(
        `INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,handled_at)
      SELECT i.tenant_id,i.connection_id,i.id,? FROM inbox i WHERE i.tenant_id=? AND i.id=? AND EXISTS(SELECT 1 FROM audit_events a WHERE a.id=?)
      ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET handled_at=excluded.handled_at`,
      )
      .bind(host.sent_at, tenantId, item.id, auditId),
    db(env)
      .prepare(
        `UPDATE line_outbox SET state='cancelled',payload_cipher=NULL WHERE tenant_id=? AND inbox_id=? AND state='pending'
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=?)`,
      )
      .bind(tenantId, item.id, auditId),
    db(env)
      .prepare(
        `UPDATE line_followups SET state='cancelled',payload_cipher=NULL WHERE tenant_id=? AND inbox_id=? AND state='pending'
      AND EXISTS(SELECT 1 FROM audit_events WHERE id=?)`,
      )
      .bind(tenantId, item.id, auditId),
  ])
}

export const hostReplyCandidate = storedHostReplyCandidate
