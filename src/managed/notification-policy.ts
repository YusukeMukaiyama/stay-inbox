import type { Content, Inbox } from './types'
import { SemanticFaqAssessmentSchema } from './semantic-faq'
import { deterministicUrgent } from './safety'
import { StructureSchema, structuredViews } from './notification-structure'
import { CONVERSATION_DAILY_LIMIT_REASON } from './live-review'

// The existing judgment owns this classification. Uncertain and urgent items remain visible.
export function suppressLineInquiry(item: Pick<Inbox, 'reason' | 'urgent'>): boolean {
  return item.reason === 'no_request_detected' && !item.urgent
}
// A message held over its conversation's daily allowance starts no notification of its own: the
// operator gets one alert per conversation and day, and the message stays in the app for review.
// An urgent message is never held (its safety check runs before the allowance).
export function conversationLimitHeld(item: Pick<Inbox, 'reason' | 'urgent'>): boolean {
  return item.reason === CONVERSATION_DAILY_LIMIT_REASON && !item.urgent
}

// The owner explicitly excludes guest photo-only notices. A caption, question,
// unknown warning, truncated body or unverified speaker never takes this shortcut.
export function isPhotoOnlyNotice(content: Pick<Content, 'body' | 'authenticated' | 'structure'>): boolean {
  if (!content.authenticated || content.body.length >= 8000) return false
  const saved = StructureSchema.safeParse(content.structure)
  if (!saved.success || saved.data.warnings.some(w => w !== 'message_boundary_ambiguous')) return false
  const views = structuredViews(content.body, content.structure)
  const photos = (text: string) => /^写真を送信しました(?:\n写真を送信しました)*$/.test(text.trim())
  return views.verified && photos(views.guestText) && (!views.translationText.trim() || photos(views.translationText))
}

export type NotificationDelivery = 'answer' | 'missing_faq' | 'reference' | 'exception' | 'operator' | 'ignore'
// Ordinary LINE is useful only with an actually visible approved answer, or affirmative evidence that no FAQ answers.
// This does not erase the inquiry or turn a system failure into a missing-FAQ verdict.
export function notificationDelivery(
  item: Pick<Inbox, 'reason' | 'urgent' | 'decision_json'>,
  content: Content,
  replyVisible: boolean,
): NotificationDelivery {
  if (suppressLineInquiry(item)) return 'ignore'
  const views = structuredViews(content.body, content.structure)
  if (item.urgent || deterministicUrgent(views.tripwireText)) return 'exception'
  if (!content.authenticated || !views.verified || !views.automationReady) return 'operator'
  if (
    /\b(?:I|we)\s+(?:(?:will|must|need to|have to|want to|would like to|am going to|are going to)\s+)?cancel(?:led|ed)?\b|\b(?:can|could|may)\s+(?:I|we)\s+cancel\b|キャンセル(?:します|したい|いたします)|(?:我要|我們要|我们要|我想|我們想|我们想).{0,12}取消|예약.{0,8}취소하/i.test(
      views.guestText,
    )
  )
    return 'exception'
  if (replyVisible && content.draftSource === 'template' && !content.pendingReply) return 'answer'
  try {
    const parsed = SemanticFaqAssessmentSchema.safeParse(JSON.parse(item.decision_json ?? ''))
    if (item.reason === 'semantic_faq_missing' && content.faqResolution?.kind === 'missing' && parsed.success) {
      const a = parsed.data
      const sure = (id: string, choice: string) =>
        a.answers[id]?.choice === choice &&
        a.answers[id].confidence >= 0.95 &&
        (a.answers[id].probabilities[choice] ?? 0) >= 0.95
      if (
        !a.faqIds.length &&
        sure('injection', 'absent') &&
        (sure('request_scope', 'information') || sure('request_scope', 'decision')) &&
        // The guest's language decides only how a reply is shown (2026-11-19), not whether the host hears of it.
        a.catalogIds.every((_, i) => sure('source_' + i, 'unrelated'))
      )
        return 'missing_faq'
    }
  } catch {
    /* An invalid or absent stored judgment cannot authorize an answerless LINE. */
  }
  return 'operator'
}
export const allowsHostLine = (decision: NotificationDelivery) =>
  ['answer', 'missing_faq', 'reference', 'exception'].includes(decision)
