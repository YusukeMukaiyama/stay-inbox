import { z } from 'zod'
import { db, faqs, property } from './db'
import { hash, open, inboxAad } from './crypto'
import { airbnbConversation } from './host-reply-matching'
import { faqAnswerHistory } from './host-faq-evidence'
import { faqPendingCandidates } from './host-faq-learning-store'
import { structuredViews } from './notification-structure'
import { privateNames, minimizeModelText } from './model-privacy'
import { originalLanguage } from './draft-judgment'
import { catalogLanguages } from './faq-translations'
import { instructionTripwire } from './safety'
import { HOST_FAQ_LEARNING_VERSION, HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX } from './host-faq-learning-model'
import { ContentSchema, fail, type Inbox, type ManagedEnv } from './types'
import type { HostFaqLearningDto } from './ui-contracts'

export const HostFaqSource = z
  .object({ inboxId: z.uuid(), noticeId: z.uuid(), sourceKey: z.string().length(43), noticeKey: z.string().length(43) })
  .strict()
const reusableCandidate = (text: string, names: string[]) =>
  text.length >= 8 &&
  text.length <= 1500 &&
  minimizeModelText(text, names) === text &&
  !/[{}<>\[\]]|\d{4,}|https?:|www\.|@|password|passcode|passport|暗証|パスワード|予約番号/iu.test(text) &&
  !/\b(?:today|tomorrow|yesterday|this time|this stay|your stay|only for you|just for you|made an exception|in stock|remaining|we have arranged)\b|本日|今日|明日|昨日|今回|あなた(?:だけ|のため)|特別に|在庫/iu.test(
    text,
  ) &&
  !instructionTripwire(text)

async function inspectHostFaqReview(env: ManagedEnv, item: Inbox, includeVerification: boolean) {
  if (!item.property_id || !item.content_cipher || item.expires_at <= Date.now()) return null
  const p = await property(env, item.tenant_id, item.property_id)
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  const key = await airbnbConversation(content),
    views = structuredViews(content.body, content.structure)
  if (!key || p.external_listing_id !== content.listingId || !views.verified) return null
  const history = await faqAnswerHistory(env, item, key)
  if (!history) return null
  const sourceKey = await hash(item.content_cipher),
    noticeKey = await hash(JSON.stringify(history.sources))
  const contextKey = await hash(
    JSON.stringify([HOST_FAQ_LEARNING_VERSION, history.replies, content.body, p.facts_revision]),
  )
  const entry = history.content.hostLearning?.find(
    x => x.inboxId === item.id && x.sourceKey === sourceKey && x.contextKey === contextKey,
  )
  const question = views.guestText.trim(),
    answer = history.replies.join('\n\n')
  const language = originalLanguage(question),
    names = [...privateNames(content, p.name), ...history.names]
  const candidate =
    !item.urgent &&
    item.reason !== 'no_request_detected' &&
    entry?.reason !== 'special_arrangement' &&
    entry?.reason !== 'one_off' &&
    ['missing', 'partial'].includes(content.faqResolution?.kind ?? '') &&
    question.length <= 300 &&
    question.length >= 2 &&
    ['en', 'ja'].includes(language) &&
    originalLanguage(answer) === language &&
    reusableCandidate(answer, names) &&
    minimizeModelText(question, names) === question
      ? { language: language as 'en' | 'ja', question, answer }
      : null
  const current = await faqs(env, p)
  // Offer reviewable candidates saved by learning and still readable as plain text.
  const pending: NonNullable<HostFaqLearningDto['pending']> = faqPendingCandidates(entry).flatMap(f => {
    const verification = f.id.startsWith(HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX)
    const question = f.patterns[0]
    if (
      !question ||
      current.some(faq => faq.template === f.template) ||
      (verification
        ? !includeVerification ||
          item.urgent ||
          catalogLanguages(question)[0] !== f.language ||
          current.some(faq => faq.id === f.id.slice(HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX.length))
        : originalLanguage(question) !== f.language) ||
      originalLanguage(f.template) !== f.language ||
      !reusableCandidate(f.template, names) ||
      minimizeModelText(question, names) !== question
    )
      return []
    return [
      {
        language: f.language,
        question,
        answer: f.template,
        ...(verification ? { reason: 'verification' as const } : {}),
      },
    ]
  })
  const data: HostFaqLearningDto = {
    propertyId: p.id,
    propertyName: p.name,
    state: entry?.state ?? 'unrecorded',
    reason:
      !includeVerification && entry?.reason === 'verification_pending_approval'
        ? 'regression_failed'
        : (entry?.reason ?? 'not_assessed'),
    question,
    hostReplies: history.entries,
    faqIds: entry?.faqIds ?? [],
    currentFaqIds: current.filter(f => entry?.faqIds.includes(f.id)).map(f => f.id),
    source: { inboxId: item.id, noticeId: history.latest.id, sourceKey, noticeKey },
    candidate,
    ...(pending.length ? { pending } : {}),
  }
  return { data, listingId: content.listingId!, history }
}
export async function hostFaqReview(
  env: ManagedEnv,
  item: Inbox,
  includeVerification = false,
): Promise<HostFaqLearningDto | null> {
  return (await inspectHostFaqReview(env, item, includeVerification))?.data ?? null
}

export async function checkHostFaqSource(
  env: ManagedEnv,
  tenant: string,
  propertyId: string,
  source: z.infer<typeof HostFaqSource>,
) {
  const item = await db(env)
    .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=? AND property_id=? AND expires_at>?')
    .bind(tenant, source.inboxId, propertyId, Date.now())
    .first<Inbox>()
  if (!item || !item.content_cipher || (await hash(item.content_cipher)) !== source.sourceKey)
    fail('faq_source_changed', 409)
  const inspected = await inspectHostFaqReview(env, item, true),
    review = inspected?.data
  if (
    !inspected ||
    (!review?.candidate && !review?.pending?.length) ||
    review.source?.noticeId !== source.noticeId ||
    review.source.noticeKey !== source.noticeKey
  )
    fail('faq_source_changed', 409)
  return {
    item,
    listingId: inspected.listingId,
    history: inspected.history,
  }
}
