import { sharedWorkPendingSql } from './shared-work'
import { CHECKOUT_LAUNDRY_REVIEW } from './guest-line-policy'
import type { InboxDto } from './ui-contracts'

export type InboxWorkKind = 'urgent' | 'reply' | 'action' | 'check' | 'host_reply' | 'record' | 'done'
export interface InboxWork {
  kind: InboxWorkKind
  label: string
  nextAction: string
}
export function inboxWork(item: Pick<InboxDto, 'reason' | 'urgent' | 'status'> & Partial<InboxDto>): InboxWork {
  if (['closed', 'sent'].includes(item.status))
    return {
      kind: 'done',
      label:
        item.status === 'closed' && ['host_reply_confirmed', 'host_reply_coverage_confirmed'].includes(item.reason)
          ? '返信検知・自動対応済み'
          : '対応済み',
      nextAction: '対応の記録を確認できます。',
    }
  if (item.urgent)
    return { kind: 'urgent', label: '至急確認', nextAction: '元の会話を確認し、必要な連絡をしてください。' }
  if (item.reason === 'no_request_detected' && item.sharedWork && item.sharedWork.state !== 'done')
    return { kind: 'check', label: '返信不要・確認作業あり', nextAction: '提出先等で必要な確認を行ってください。' }
  if (item.reason === 'no_request_detected')
    return { kind: 'record', label: '返信不要の連絡', nextAction: '履歴として保存しています。' }
  if (item.sourceReviewRequired)
    return { kind: 'check', label: '確認が必要', nextAction: '原文と日本語訳を確認し、返信案を判定し直してください。' }
  if (item.reason === CHECKOUT_LAUNDRY_REVIEW)
    return {
      kind: 'action',
      label: '退室後の確認',
      nextAction: '洗濯機の上に置かれた物を確認し、必要な対応を判断してください。',
    }
  if (item.hostReplyCandidate)
    return { kind: 'host_reply', label: '返信済み・確認待ち', nextAction: '残る質問・対応を確認してください。' }
  if (item.status === 'draft_only' && item.content?.draft.trim() && item.evidence?.current !== false)
    return { kind: 'reply', label: '返信案あり', nextAction: '返信案を確認し、Airbnbで返信してください。' }
  if (item.resolution?.kind === 'partial' || ['semantic_faq_missing', 'wifi_service_issue'].includes(item.reason))
    return { kind: 'action', label: '回答・判断が必要', nextAction: '残る質問への回答・対応可否を確認してください。' }
  return { kind: 'check', label: '確認が必要', nextAction: '原文・物件・返信案の準備状態を確認してください。' }
}
// These expressions are shared by paged work, status and operator summaries.
export function inboxNonQuestionSql(alias: '' | 'i' = ''): string {
  const p = alias ? alias + '.' : ''
  return `(${p}reason='no_request_detected' AND ${p}urgent=0 AND NOT ${sharedWorkPendingSql(alias || 'inbox')})`
}
export function inboxWorkSql(alias: '' | 'i' = ''): string {
  const p = alias ? alias + '.' : ''
  return `${p}status NOT IN ('sent','closed') AND NOT ${inboxNonQuestionSql(alias)}`
}
// Count conversations using the trusted guest-link metadata created at intake.
// Unknown, conflicting, expired or differently bound links remain separate records.
export function inboxConversationKeySql(now = Date.now()): string {
  return `COALESCE((SELECT 'c:'||i.property_id||':'||MIN(l.conversation_hash)
    FROM airbnb_message_links l JOIN properties p ON p.tenant_id=l.tenant_id AND p.id=i.property_id
    WHERE l.tenant_id=i.tenant_id AND l.inbox_id=i.id AND l.connection_id=i.connection_id AND l.speaker='guest'
      AND l.expires_at>${now} AND l.conversation_hash IS NOT NULL
      AND p.external_listing_id=l.listing_id AND i.content_cipher IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM airbnb_message_links other
        WHERE other.tenant_id=i.tenant_id AND other.inbox_id=i.id AND other.speaker='guest' AND other.expires_at>${now}
          AND (other.connection_id<>i.connection_id OR other.listing_id<>p.external_listing_id OR other.conversation_hash IS NULL))
    HAVING COUNT(DISTINCT l.conversation_hash)=1),'i:'||i.id)`
}
export function inboxActionOnlySql(alias: '' | 'i' = ''): string {
  const p = alias ? alias + '.' : ''
  return `(${p}status NOT IN ('sent','closed') AND ${p}urgent=0 AND
    (${p}reason='${CHECKOUT_LAUNDRY_REVIEW}' OR
      (${p}reason='no_request_detected' AND ${sharedWorkPendingSql(alias || 'inbox')})))`
}
export const InboxFilter = {
  all: inboxWorkSql(),
  drafts: inboxWorkSql(),
  review: inboxWorkSql(),
  records: `(status IN ('sent','closed') OR ${inboxNonQuestionSql()})`,
} as const

// Receipt only: the trusted host-only notice was saved by ingestion. This does
// not establish that a question, repair or arrangement is complete.
export function inboxHostReplySql(now = Date.now()): string {
  return `EXISTS(SELECT 1 FROM airbnb_message_links g
    JOIN airbnb_message_links h ON h.tenant_id=g.tenant_id AND h.conversation_hash=g.conversation_hash AND h.listing_id=g.listing_id
    JOIN connections gc ON gc.tenant_id=g.tenant_id AND gc.id=g.connection_id
    JOIN connections hc ON hc.tenant_id=h.tenant_id AND hc.id=h.connection_id
    JOIN properties rp ON rp.tenant_id=i.tenant_id AND rp.id=i.property_id AND rp.external_listing_id=g.listing_id
    WHERE i.reason NOT IN ('no_request_detected','${CHECKOUT_LAUNDRY_REVIEW}')
    AND g.tenant_id=i.tenant_id AND g.inbox_id=i.id AND g.connection_id=i.connection_id
    AND g.speaker='guest' AND h.speaker='host' AND g.sent_at IS NOT NULL AND h.sent_at>g.sent_at
    AND h.sent_at<=${now} AND h.received_at<=${now} AND g.expires_at>${now} AND h.expires_at>${now}
    AND h.content_cipher IS NOT NULL AND gc.status='active' AND hc.status='active')`
}
