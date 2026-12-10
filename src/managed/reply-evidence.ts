import { db, property, faqs } from './db'
import { pendingReply } from './pending-reply'
import { storedDraftAssessment } from './review-focus'
import { open } from './crypto'
import { FactsSchema, type Content, type Inbox, type ManagedEnv, type Property, type Facts, type Faq } from './types'
import { renderApproved } from './safety'
import type { ReplyEvidenceDto, UiCategory } from './ui-contracts'
import { inquiryParts } from './reply-support'
import { structuredViews } from './notification-structure'
import { pairedFaq, renderFaqLanguage, FAQ_TRANSLATION_VERSION, type ReplyLanguage } from './faq-translations'
import { storedSemanticFaq } from './semantic-faq'
export const ANSWER_TOPICS: Record<UiCategory, string> = {
  wifi: 'Wi-Fiの接続情報',
  checkin: 'チェックインの時刻・手順',
  checkout: 'チェックアウトの時刻・手順',
  parking: '駐車場の利用案内',
  amenities: '設備・備品の案内',
  directions: '場所・アクセスの案内',
  house_rules: 'ハウスルールの案内',
}
export function evidenceReference(
  p: Property,
  faqIds: string[],
  reviewParts?: number[],
  language?: ReplyLanguage,
): NonNullable<Content['replySupport']> {
  return {
    version: 'reply-evidence-v1',
    propertyId: p.id,
    configRevision: p.config_revision,
    factsRevision: p.facts_revision,
    faqRevision: p.faq_revision,
    faqIds,
    ...(reviewParts?.length ? { reviewParts } : {}),
    ...(language && language !== 'en' && language !== 'ja'
      ? { translation: { version: FAQ_TRANSLATION_VERSION, language } }
      : {}),
  }
}
// Resolve the immutable source version, not today's potentially different FAQ.
// A stale reference remains inspectable, but the UI must not offer it as current.
export type ReplyEvidenceCache = Map<string, Promise<{ p: Property; facts: Facts; version: Faq[] } | null>>
export async function replyEvidence(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  cache: ReplyEvidenceCache = new Map(),
): Promise<ReplyEvidenceDto | null> {
  const ref = content.replySupport
  if (
    !ref ||
    ref.propertyId !== item.property_id ||
    ref.configRevision !== item.config_revision ||
    ref.factsRevision !== item.facts_revision ||
    ref.faqRevision !== item.faq_revision ||
    content.preparedDraft === undefined
  )
    return null
  const key = JSON.stringify([item.tenant_id, ref.propertyId, ref.factsRevision, ref.faqRevision])
  if (!cache.has(key))
    cache.set(
      key,
      (async () => {
        const p = await property(env, item.tenant_id, ref.propertyId)
        const factsRow = await db(env)
          .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
          .bind(item.tenant_id, ref.propertyId, ref.factsRevision)
          .first<{ facts_cipher: string }>()
        if (!factsRow) return null
        const facts = FactsSchema.parse(
          await open(env, `facts:${item.tenant_id}:${ref.propertyId}:${ref.factsRevision}`, factsRow.facts_cipher),
        )
        return { p, facts, version: await faqs(env, { ...p, faq_revision: ref.faqRevision }) }
      })(),
    )
  const stored = await cache.get(key)!
  if (!stored) return null
  const { p, facts, version } = stored
  const sources = ref.faqIds.map(id => version.find(f => f.id === id))
  if (sources.some(f => !f)) return null
  const resolved = sources.flatMap(f => {
    const answer = f && renderApproved(f.template, facts)
    return f && answer ? [{ faqId: f.id, label: f.patterns[0], answer, category: f.category }] : []
  })
  const pending = content.pendingReply,
    views = structuredViews(content.body, content.structure)
  const translated = ref.translation
    ? sources.map(f => f && renderFaqLanguage(f, facts, ref.translation!.language))
    : null
  if (ref.translation && (ref.translation.version !== FAQ_TRANSLATION_VERSION || translated?.some(s => !s))) return null
  const expected = translated
    ? [...new Set(translated)].join('\n\n')
    : content.draftSource === 'provisional' &&
        pending &&
        pending.version !== 'pending-reply-v1' &&
        pending.sourceFaqIds?.join('|') === ref.faqIds.join('|')
      ? pendingReply(
          views,
          item.reason,
          storedDraftAssessment(item.decision_json),
          pending.version,
          resolved.map(s => ({ id: s.faqId, answer: s.answer })),
        )?.draft
      : [...new Set(resolved.map(s => s.answer))].join('\n\n')
  if (resolved.length !== sources.length || expected !== content.preparedDraft) return null
  const reviewParts = ref.reviewParts ?? []
  const parts = reviewParts.length ? inquiryParts(views) : []
  const current =
    !!p.facts_confirmed &&
    p.config_revision === ref.configRevision &&
    p.facts_revision === ref.factsRevision &&
    p.faq_revision === ref.faqRevision
  const edited = content.draft !== content.preparedDraft
  let englishForReview: string | undefined
  const resolution = content.faqResolution
  if (
    current &&
    !edited &&
    content.draftSource === 'template' &&
    content.authenticated &&
    views.verified &&
    views.automationReady &&
    !views.issues.includes('translation_order_unconfirmed') &&
    resolution?.draftLanguage === 'ja' &&
    resolution.replyLanguage === 'en' &&
    resolution.languageConfirmed === false &&
    ['review', 'draft_only'].includes(item.status) &&
    !item.urgent
  ) {
    const a = storedSemanticFaq(item.decision_json)
    // These must be the exact approved English sources judged against the inquiry.
    // Showing them for review leaves the established language and copy policy intact.
    if (a?.languageVerified && a.checked && a.answers.reply_language?.choice === 'en') {
      const english = sources.map(f => f && pairedFaq(f, version, 'en'))
      if (english.length === a.faqIds.length && english.every((f, i) => f?.id === a.faqIds[i])) {
        const rendered = english.map(f => f && renderApproved(f.template, facts))
        const text = [...new Set(rendered)].join('\n\n')
        if (rendered.every(Boolean) && text.length <= 4000) englishForReview = text
      }
    }
  }
  return {
    propertyName: p.name,
    current,
    edited,
    ...(englishForReview ? { englishForReview } : {}),
    answeredTopics: [...new Set(resolved.map(s => ANSWER_TOPICS[s.category]))],
    reviewQuestions: reviewParts.map(i => parts[i] ?? '問い合わせ全体を確認してください。'),
    sources: resolved.map(({ faqId, label, answer }) => ({ faqId, label, answer })),
  }
}
