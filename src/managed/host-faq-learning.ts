import { audit, auditStatement, db, quota } from './db'
import { open, seal, inboxAad } from './crypto'
import { airbnbConversation } from './host-reply-matching'
import { faqAnswerHistory, faqNoticeAad, HOST_FAQ_LEARNING_REPLY_WINDOW_MS } from './host-faq-evidence'
import { assessStoredFaq, faqLearningEntry, saveFaqAssessment, withFaqLearning } from './host-faq-learning-store'
import { failureKind } from './jev'
import {
  HOST_FAQ_LEARNING_ACTOR,
  HOST_FAQ_LEARNING_LEASE_MS,
  hostFaqJobDeadline,
  hostFaqLearningEnabled,
  nextHostFaqAttempt,
} from './host-faq-learning-jobs'
import { ContentSchema, type Inbox, type ManagedEnv, type Connection, type Property } from './types'

export const HOST_FAQ_LEARNING_DAILY = 40

interface Notice {
  id: string
  tenant_id: string
  connection_id: string
  conversation_hash: string | null
  sent_at: number | null
  received_at: number
  expires_at: number
  active: number
  due_at: number | null
  job_expires_at: number | null
  source_key: string | null
  context_key: string | null
}

// Only natural host notices and their durable work may run this path.
export async function learnStoredHostReply(
  env: ManagedEnv,
  c: Connection,
  messageId: string,
  fetchFn: typeof fetch,
  window: { after: number; before: number },
  retryOnly = false,
) {
  if (!hostFaqLearningEnabled(env)) return
  const now = Date.now()
  const d = db(env)
  const notice = await d
    .prepare(
      `SELECT h.id,h.tenant_id,h.connection_id,h.conversation_hash,h.sent_at,h.received_at,h.expires_at,
        c.status='active' AND t.status='active' AS active,
        j.due_at,j.expires_at AS job_expires_at,j.source_key,j.context_key
       FROM airbnb_message_links h JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
       JOIN tenants t ON t.id=h.tenant_id LEFT JOIN host_faq_learning_jobs j ON j.notice_id=h.id
       WHERE h.tenant_id=? AND h.connection_id=? AND h.message_id=? AND h.speaker='host'`,
    )
    .bind(c.tenant_id, c.id, messageId)
    .first<Notice>()
  if (!notice || (retryOnly && (notice.due_at === null || notice.due_at > now))) return
  const trigger = retryOnly ? 'retry' : 'intake'
  const skip = async (stage: string, reason: string, item?: Inbox) => {
    await d.batch([
      d.prepare('DELETE FROM host_faq_learning_jobs WHERE notice_id=?').bind(notice.id),
      auditStatement(env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        ...(item ? { inboxId: item.id, propertyId: item.property_id } : {}),
        actorId: HOST_FAQ_LEARNING_ACTOR,
        event: 'host_faq_learning_result',
        result: 'skipped',
        decision: { source: 'natural', trigger, stage, reason },
      }),
    ])
  }
  if (!notice.active) return skip('intake', 'host_connection_inactive')
  if (notice.expires_at <= now || (notice.job_expires_at !== null && notice.job_expires_at <= now))
    return skip('intake', 'retry_window_expired')
  if (
    now < window.after * 1000 ||
    now >= window.before * 1000 ||
    notice.received_at < window.after * 1000 ||
    notice.received_at >= window.before * 1000
  )
    return skip('intake', 'outside_intake_window')
  if (!notice.conversation_hash || !notice.sent_at) return skip('conversation', 'host_notice_unverified')
  // Skip only messages already confirmed to contain no request. A later real or
  // unclassified guest message remains a boundary; do not attach its reply to an older question.
  const guest = await d
    .prepare(
      `SELECT g.inbox_id,g.sent_at FROM airbnb_message_links g
      LEFT JOIN inbox i ON i.tenant_id=g.tenant_id AND i.id=g.inbox_id
      WHERE g.tenant_id=? AND g.conversation_hash=? AND g.speaker='guest' AND g.sent_at<? AND g.expires_at>?
        AND i.reason IS NOT 'no_request_detected'
      ORDER BY g.sent_at DESC,g.id DESC LIMIT 1`,
    )
    .bind(c.tenant_id, notice.conversation_hash, notice.sent_at, now)
    .first<{ inbox_id: string | null; sent_at: number }>()
  if (!guest) return skip('conversation', 'guest_message_missing')
  if (!guest.inbox_id) return skip('conversation', 'guest_inquiry_unmatched')
  if (notice.sent_at - guest.sent_at > HOST_FAQ_LEARNING_REPLY_WINDOW_MS)
    return skip('conversation', 'reply_after_learning_window')
  const item = await d
    .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=?')
    .bind(c.tenant_id, guest.inbox_id)
    .first<Inbox>()
  if (!item) return skip('inquiry', 'inquiry_unavailable')
  if (item.expires_at <= now || !item.content_cipher) return skip('inquiry', 'inquiry_expired', item)
  if (!item.property_id) return skip('inquiry', 'property_unassigned', item)
  if (item.urgent || !['review', 'draft_only', 'closed'].includes(item.status))
    return skip('inquiry', 'inquiry_status_ineligible', item)
  if (item.reason === 'no_request_detected') return skip('inquiry', 'no_request_detected', item)
  const parsed = await open(env, inboxAad(item), item.content_cipher)
    .then(value => ContentSchema.safeParse(value))
    .catch(() => null)
  if (!parsed?.success) return skip('inquiry', 'inquiry_source_unreadable', item)
  const content = parsed.data
  // Skip only a question the existing FAQ already answered in full. An unclear or absent intake check (for example
  // the judging service was unavailable) kept 28 questions with standing answers out of learning (2026-11-05〜28);
  // the assessment below compares every candidate with every FAQ, so a covered answer still becomes no FAQ.
  if (content.faqResolution?.kind === 'faq') return skip('inquiry', 'already_answered_by_faq', item)
  const p = await d
    .prepare('SELECT * FROM properties WHERE tenant_id=? AND id=?')
    .bind(c.tenant_id, item.property_id)
    .first<Property>()
  if (!p || p.mode !== 'draft_only' || !p.facts_confirmed) return skip('property', 'property_not_eligible', item)
  if (p.facts_revision !== item.facts_revision) return skip('property', 'facts_changed', item)
  if (p.external_listing_id !== content.listingId || (await airbnbConversation(content)) !== notice.conversation_hash)
    return skip('conversation', 'conversation_mismatch', item)
  const history = await faqAnswerHistory(env, item, notice.conversation_hash, guest.sent_at)
  if (!history) return skip('conversation', 'reply_history_unconfirmed', item)
  if (history.latest.id !== notice.id) return skip('conversation', 'host_reply_superseded', item)
  const h = history.latest
  const { entry, previous: old } = await faqLearningEntry(item, content, p, history)
  if (
    retryOnly &&
    notice.source_key !== null &&
    (!old || entry.sourceKey !== notice.source_key || entry.contextKey !== notice.context_key)
  )
    return skip('retry', 'source_or_version_changed', item)
  if (
    retryOnly &&
    old?.state === 'processing' &&
    old.attempts >= 3 &&
    old.startedAt + HOST_FAQ_LEARNING_LEASE_MS <= now
  )
    return skip('retry', 'attempt_limit_reached', item)
  if (
    old &&
    (old.state === 'learned' ||
      (old.state === 'deferred' && (old.reason !== 'regression_failed' || old.startedAt + 3600000 > now)) ||
      old.attempts >= 3 ||
      (old.state === 'processing' && old.startedAt + HOST_FAQ_LEARNING_LEASE_MS > now))
  ) {
    if (old.state !== 'processing' || old.attempts >= 3)
      await d.prepare('DELETE FROM host_faq_learning_jobs WHERE notice_id=?').bind(notice.id).run()
    return
  }
  const deadline = hostFaqJobDeadline(
    now,
    window.before,
    item.expires_at,
    notice.expires_at,
    notice.job_expires_at ?? Infinity,
  )
  const claimed = await seal(env, faqNoticeAad(h), withFaqLearning(history.content, entry))
  const [claim] = await d.batch([
    d
      .prepare('UPDATE airbnb_message_links SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=?')
      .bind(claimed, c.tenant_id, h.id, h.content_cipher),
    d
      .prepare(
        `INSERT INTO host_faq_learning_jobs(notice_id,due_at,expires_at,source_key,context_key)
       SELECT ?,?,?,?,? WHERE changes()=1
       ON CONFLICT(notice_id) DO UPDATE SET due_at=excluded.due_at,expires_at=excluded.expires_at,
         source_key=excluded.source_key,context_key=excluded.context_key`,
      )
      .bind(h.id, now + HOST_FAQ_LEARNING_LEASE_MS, deadline, entry.sourceKey, entry.contextKey),
  ])
  if (claim.meta.changes !== 1) return

  let reason = 'source_or_version_changed'
  try {
    const admitted = await quota(env, c.tenant_id, 'host_faq_learning', HOST_FAQ_LEARNING_DAILY)
    const assessment = admitted
      ? await assessStoredFaq(env, p, content, history, entry, fetchFn)
      : { done: { ...entry, state: 'failed' as const, reason: 'host_faq_learning_quota' }, additions: [] }
    const retryAt =
      assessment.done.state === 'failed'
        ? nextHostFaqAttempt(assessment.done.reason, entry.attempts, deadline, Date.now())
        : null
    if (
      await saveFaqAssessment(env, p, item, history, assessment, HOST_FAQ_LEARNING_ACTOR, {
        claimed,
        deadline,
        retryAt,
        trigger,
      })
    )
      return
  } catch (error) {
    reason = failureKind(error)
  }
  const done = { ...entry, state: 'failed' as const, reason }
  const finished = await seal(env, faqNoticeAad(h), withFaqLearning(history.content, done))
  const [saved] = await d.batch([
    d
      .prepare('UPDATE airbnb_message_links SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=?')
      .bind(finished, c.tenant_id, h.id, claimed),
    d.prepare('DELETE FROM host_faq_learning_jobs WHERE notice_id=? AND changes()=1').bind(h.id),
  ])
  if (saved.meta.changes === 1)
    await audit(env, {
      tenantId: c.tenant_id,
      propertyId: p.id,
      inboxId: item.id,
      connectionId: h.connection_id,
      actorId: HOST_FAQ_LEARNING_ACTOR,
      event: 'host_faq_learning_result',
      result: 'failed',
      decision: { source: 'natural', trigger, stage: 'save', reason: done.reason, contextKey: entry.contextKey },
    })
}
