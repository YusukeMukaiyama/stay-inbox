import { db } from './db'
import { checkedHostHistory } from './host-reply-matching'
import type { Inbox, ManagedEnv } from './types'

// Use replies within a day of the question, before the next unresolved question.
export const HOST_FAQ_LEARNING_REPLY_WINDOW_MS = 24 * 3600000
const nextQuestionSql = `SELECT MIN(g.sent_at) AS sent_at
FROM airbnb_message_links g LEFT JOIN inbox n ON n.tenant_id=g.tenant_id AND n.id=g.inbox_id
WHERE g.tenant_id=? AND g.conversation_hash=? AND g.speaker='guest' AND g.sent_at>=? AND g.sent_at<=?
  AND g.expires_at>? AND g.inbox_id IS NOT ? AND n.reason IS NOT 'no_request_detected'`

export async function faqAnswerHistory(env: ManagedEnv, item: Inbox, conversation: string, guestAt?: number) {
  const now = Date.now()
  const after =
    guestAt ??
    (await db(env)
      .prepare(
        `SELECT sent_at FROM airbnb_message_links WHERE tenant_id=? AND inbox_id=? AND conversation_hash=?
      AND speaker='guest' AND sent_at IS NOT NULL AND sent_at<=? AND expires_at>? ORDER BY sent_at DESC,id DESC LIMIT 1`,
      )
      .bind(item.tenant_id, item.id, conversation, now, now)
      .first<number>('sent_at'))
  if (after === null) return null
  const end = after + HOST_FAQ_LEARNING_REPLY_WINDOW_MS
  const next = await db(env)
    .prepare(nextQuestionSql)
    .bind(item.tenant_id, conversation, after, end, now, item.id)
    .first<number>('sent_at')
  const through = next === null ? end : next - 1
  const history = await checkedHostHistory(env, item.tenant_id, conversation, after, through)
  if (!history?.complete) return null
  return { ...history, after, end, next, through, conversation }
}

export type FaqAnswerHistory = NonNullable<Awaited<ReturnType<typeof faqAnswerHistory>>>
export const faqNoticeAad = (notice: FaqAnswerHistory['latest']) =>
  `airbnb-message:${notice.tenant_id}:${notice.connection_id}:${notice.id}`

// Verify the same bounded window and every source in the write transaction. A
// later unrelated reply can coexist with the candidate; changes inside the window cannot.
export function unchangedFaqEvidence(
  item: Inbox,
  listingId: string,
  history: FaqAnswerHistory,
  now: number,
  claimed?: string,
) {
  const { conversation, after, end, next, through, latest } = history
  const sources = claimed
    ? history.sources.map(source => (source.id === latest.id ? { ...source, cipher: claimed } : source))
    : history.sources
  return {
    sql: `EXISTS(SELECT 1 FROM inbox i JOIN properties p ON p.tenant_id=i.tenant_id AND p.id=i.property_id
    JOIN tenants t ON t.id=i.tenant_id AND t.status='active'
    WHERE i.tenant_id=? AND i.id=? AND i.property_id=? AND i.content_cipher=? AND i.expires_at>?
      AND i.urgent=0 AND i.reason!='no_request_detected' AND p.external_listing_id=?
      AND EXISTS(SELECT 1 FROM airbnb_message_links g WHERE g.tenant_id=i.tenant_id AND g.inbox_id=i.id
        AND g.speaker='guest' AND g.conversation_hash=? AND g.sent_at=? AND g.expires_at>?)
      AND (${nextQuestionSql}) IS ?
      AND (SELECT COUNT(*) FROM airbnb_message_links h JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
        WHERE h.tenant_id=i.tenant_id AND h.conversation_hash=? AND h.speaker='host' AND h.sent_at>?
          AND h.sent_at<=? AND h.received_at<=? AND h.expires_at>? AND c.status='active')=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) s WHERE NOT EXISTS(
        SELECT 1 FROM airbnb_message_links h JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
        WHERE h.tenant_id=i.tenant_id AND h.id=json_extract(s.value,'$.id') AND h.conversation_hash=?
          AND h.connection_id=json_extract(s.value,'$.connectionId') AND h.speaker='host'
          AND h.content_cipher=json_extract(s.value,'$.cipher') AND h.sent_at=json_extract(s.value,'$.sentAt')
          AND h.received_at=json_extract(s.value,'$.receivedAt') AND h.expires_at=json_extract(s.value,'$.expiresAt')
          AND h.expires_at>? AND c.status='active')))`,
    args: [
      item.tenant_id,
      item.id,
      item.property_id,
      item.content_cipher,
      now,
      listingId,
      conversation,
      after,
      now,
      item.tenant_id,
      conversation,
      after,
      end,
      now,
      item.id,
      next,
      conversation,
      after,
      Math.min(through, now),
      now,
      now,
      sources.length,
      JSON.stringify(sources),
      conversation,
      now,
    ],
  }
}
