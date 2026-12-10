import {
  attentionInHostContext,
  attentionNotificationIntent,
  currentNotificationIntent,
  suppressNotificationIntent,
} from './notification-intent'
import { open } from './crypto'
import { db, faqs, property } from './db'
import {
  hostNotificationText,
  hostRepliedLastText,
  notificationContextIncomplete,
  onlyBoundaryAmbiguity,
  structuredViews,
  type StructuredViews,
} from './notification-structure'
import { isPhotoOnlyNotice, suppressLineInquiry } from './notification-policy'
import { semanticFaqContextKey, storedSemanticFaq } from './semantic-faq'
import { deterministicUrgent, instructionTripwire } from './safety'
import {
  draftOnlyGuarded,
  FactsSchema,
  type Content,
  type Inbox,
  type ManagedEnv,
  type Faq,
  type Facts,
  type Property,
} from './types'

export const questionsOnlyLine = (env: ManagedEnv) => env.LINE_QUESTIONS_ONLY_ENABLED === 'true'
export const referenceRepliesEnabled = (env: ManagedEnv) =>
  questionsOnlyLine(env) &&
  env.REFERENCE_REPLIES_ENABLED === 'true' &&
  env.BETA_ENABLED === 'true' &&
  env.KEY_ROTATION_ENABLED !== 'true' &&
  draftOnlyGuarded(env)

// Match the whole guest report and any provider translation. An unrecognized
// clause, including a problem after checkout, keeps the ordinary review path.
const checkout =
  /^(?:チェックアウト|退室|退出|出発)(?:しました|いたしました)$|^(?:我|我們|我们)?(?:(?:已經|已经|已)(?:退房|離開|离开|出發|出发)(?:了)?|(?:退房|離開|离开|出發|出发)了)$|^(?:I|we) (?:have )?checked out$/iu
const thanks =
  /^(?:ありがとうございました|ありがとうございます|お世話になりました|(?:謝謝|谢谢)(?:您|你)?|thank you|thanks)$/iu
const completedHousekeeping = {
  dishes:
    /^(?:(?:使った食器|食器|お皿)を洗(?:いました|っておきました)|(?:(?:我們|我们)(?:已經|已经|已)?)?餐具(?:已經|已经|已)?洗(?:好|完|乾淨|干净)了|(?:we )?washed the dishes)$/iu,
  sorting:
    /^(?:(?:ゴミ|ごみ)(?:は|を)分別しました|(?:(?:我們|我们)(?:已經|已经|已)?)?(?:垃圾|廚餘|厨余)(?:已經|已经|已)?(?:分好類|分好类|分類|分类)了|(?:we )?sorted the (?:trash|rubbish|recycling))$/iu,
  tidying:
    /^(?:(?:部屋|室内|台所)を片(?:付け|づけ)ました|(?:(?:我們|我们)(?:已經|已经|已)?)?(?:房間|房间)(?:已經|已经|已)?(?:整理|收拾)好了|(?:we )?tidied (?:up )?the room)$/iu,
}
const attachmentMarker = /^写真を送信しました$/gmu

function verifiedCurrentGuest(content: Content, views: StructuredViews) {
  return (
    content.authenticated &&
    views.verified &&
    views.automationReady &&
    !notificationContextIncomplete(content) &&
    !!views.guestText.trim() &&
    !hostNotificationText(content) &&
    hostRepliedLastText(content) === null
  )
}

const reportClauses = (text: string) =>
  text
    .normalize('NFKC')
    .trim()
    .replace(/[。.!！]+$/u, '')
    .split(/[。.!！、,\n]+/u)
    .map(part => part.trim())
    .filter(Boolean)

// Small fallback for a single current, literal question when no AI assessment
// can establish the need. Match the original utterance as a whole after removing
// greetings and thanks. Extra context, quotes and self-resolution stay out.
export function directGuestQuestion(content: Content, views: StructuredViews): boolean {
  if (!verifiedCurrentGuest(content, views) || instructionTripwire(views.tripwireText)) return false
  const original = views.guestText.normalize('NFKC').trim().replace(/’/g, "'").replace(/[‐‑–]/g, '-')
  if (original.length > 180 || /["“”「」『』`>]/u.test(original)) return false
  const clauses = original
    .split(/[。.!?！？\n]+/u)
    .map(clause => clause.trim().replace(/\s+/g, ' '))
    .filter(clause => clause && !thanks.test(clause) && !/^(?:hi|hello|こんにちは)$/iu.test(clause))
  if (clauses.length !== 1) return false
  const [question] = clauses
  return (
    /^(?:what is|what's|could you (?:tell|send) (?:me|us)|can you (?:tell|send) (?:me|us)) (?:the )?(?:wi[ -]?fi password|wi[ -]?fi network name|check[ -]?in time|check[ -]?out time|door code)$/iu.test(
      question,
    ) ||
    /^(?:what time|when) (?:can|may|should|do) (?:we|i) check (?:in|out)$/iu.test(question) ||
    /^(?:can|could|may) (?:we|i) (?:check in early|check out late|(?:leave|store) (?:our|my) (?:bags|luggage)(?: (?:before check[ -]?in|after check[ -]?out))?)$/iu.test(
      question,
    ) ||
    /^(?:wi[ -]?fiのパスワード|チェックイン(?:の)?時間|チェックアウト(?:の)?時間|玄関の暗証番号)(?:は(?:何時|何|なん)ですか|を教えて(?:ください|いただけますか))$/iu.test(
      question,
    ) ||
    /^(?:(?:早めにチェックイン|遅めにチェックアウト)(?:することは)?|荷物を預けること(?:は|が))(?:できますか|可能ですか)$/u.test(
      question,
    )
  )
}

export function confirmedUrgentGuestNeed(content: Content, views: StructuredViews, storedUrgent = false) {
  return (
    verifiedCurrentGuest(content, views) &&
    !instructionTripwire(views.tripwireText) &&
    (storedUrgent || deterministicUrgent(views.tripwireText))
  )
}

export function isPlainCheckoutReport(content: Content, views: StructuredViews): boolean {
  if (!verifiedCurrentGuest(content, views) || instructionTripwire(views.tripwireText)) return false
  const completed = (text: string) => {
    const clauses = reportClauses(text.replace(attachmentMarker, ''))
    if (!clauses.some(part => checkout.test(part))) return null
    const work = clauses
      .filter(part => !checkout.test(part) && !thanks.test(part))
      .map(part => Object.entries(completedHousekeeping).find(([, pattern]) => pattern.test(part))?.[0])
    return work.every(Boolean) ? [...new Set(work)].sort().join(',') : null
  }
  const original = completed(views.guestText)
  return original !== null && (!views.translationText.trim() || original === completed(views.translationText))
}

export const CHECKOUT_LAUNDRY_REVIEW = 'checkout_laundry_review'

// A verified note about something moved out of a washing machine leaves a
// possible host task, even when neither language asks a direct question.
export function checkoutLaundryReview(content: Content, views: StructuredViews) {
  if (!verifiedCurrentGuest(content, views) || instructionTripwire(views.tripwireText)) return false
  const namesLaundry = (text: string) => /洗衣機|洗衣机|洗濯機|washing machine/iu.test(text)
  const placedJa = /^(?:取り出して|とりだして|とりあえず|取り敢えず)\s*洗濯機の上に置いておきました$/u
  const source = reportClauses(views.guestText)
  const reading = reportClauses(views.translationText)
  return (
    source.some(part => checkout.test(part)) &&
    namesLaundry(views.guestText) &&
    (views.translationText.trim()
      ? reading.some(part => checkout.test(part)) &&
        reading.some(part => placedJa.test(part)) &&
        source.some(part => /^(?:我們|我们)(?:已|就|先|也)?放在洗衣[機机]上(?:面)?了$/u.test(part))
      : source.some(
          part =>
            placedJa.test(part) ||
            /^we took (?:it|them) out and put (?:it|them) on top of the washing machine$/iu.test(part),
        ))
  )
}

// Positive evidence of an open guest need is required. A question mark, an urgent
// flag, an old FAQ draft or an unknown speaker cannot establish it on their own.
// An uncertain message boundary alone does not hide a need the current judgment is
// sure about; that case only gets an attention card, never a reference reply.
// The basis says which judgment established the need: the message alone, or the message read together
// with the host's previous message (short replies). Only the first may lead to a reference reply.
export type GuestQuestionBasis = 'intent' | 'host_context'
export type GuestLineNeed = 'urgent' | 'ignore' | 'unconfirmed' | 'direct_question' | GuestQuestionBasis
export async function guestQuestionBasis(
  item: Pick<Inbox, 'reason' | 'decision_json'>,
  content: Content,
  loadSources?: () => Promise<{ faqs: Faq[]; facts: Facts } | null>,
  views = structuredViews(content.body, content.structure),
): Promise<GuestQuestionBasis | null> {
  if (
    !content.authenticated ||
    notificationContextIncomplete(content) ||
    !views.verified ||
    (!views.automationReady && !onlyBoundaryAmbiguity(content.structure)) ||
    !views.guestText.trim() ||
    hostNotificationText(content) ||
    hostRepliedLastText(content) !== null ||
    instructionTripwire(views.tripwireText) ||
    item.reason === 'no_request_detected'
  )
    return null
  const sure = (
    a: { choice: string; confidence: number; probabilities: Record<string, number> } | undefined,
    choice: string,
  ) => a?.choice === choice && a.confidence >= 0.95 && (a.probabilities[choice] ?? 0) >= 0.95
  const intent = content.notificationIntent
  const alone =
    !!intent && (await currentNotificationIntent(intent, views)) && (await attentionNotificationIntent(intent, views))
  const withHost = !alone && (await attentionInHostContext(content.notificationIntentInContext, views))
  if (!alone && !withHost) return null
  if (sure(alone ? intent?.resolution : content.notificationIntentInContext?.resolution, 'resolved')) return null
  // Standalone FAQ no-request evidence still vetoes standalone intent. A separately
  // verified host-context request has information that the standalone FAQ did not read.
  if (loadSources && alone) {
    const assessment = storedSemanticFaq(item.decision_json)
    if (assessment && sure(assessment.answers.request_scope, 'no_request')) {
      const sources = await loadSources()
      if (sources && assessment.contextKey === (await semanticFaqContextKey(views, sources.faqs, sources.facts)))
        return null
    }
  }
  return alone ? 'intent' : 'host_context'
}
export async function confirmedGuestQuestion(
  item: Pick<Inbox, 'reason' | 'decision_json'>,
  content: Content,
): Promise<boolean> {
  return (await guestQuestionBasis(item, content)) !== null
}

export function currentLineProperty(item: Inbox, p: Property | null): p is Property {
  return (
    !!p &&
    !!p.facts_confirmed &&
    p.config_revision === item.config_revision &&
    p.facts_revision === item.facts_revision &&
    p.faq_revision === item.faq_revision
  )
}

export async function guestLineNeed(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  views: StructuredViews,
  loadedProperty?: Property | null,
): Promise<GuestLineNeed> {
  if (suppressLineInquiry(item)) return 'ignore'
  if (confirmedUrgentGuestNeed(content, views, Boolean(item.urgent))) return 'urgent'
  if (item.reason === 'no_request_detected' || isPhotoOnlyNotice(content) || isPlainCheckoutReport(content, views))
    return 'ignore'
  const basis = await guestQuestionBasis(
    item,
    content,
    async () => {
      const p =
        loadedProperty === undefined && item.property_id
          ? await property(env, item.tenant_id, item.property_id)
          : (loadedProperty ?? null)
      if (!currentLineProperty(item, p)) return null
      const row = await db(env)
        .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
        .bind(p.tenant_id, p.id, p.facts_revision)
        .first<{ facts_cipher: string }>()
      if (!row) return null
      return {
        faqs: await faqs(env, p),
        facts: FactsSchema.parse(await open(env, `facts:${p.tenant_id}:${p.id}:${p.facts_revision}`, row.facts_cipher)),
      }
    },
    views,
  )
  if (basis) return basis
  if (verifiedCurrentGuest(content, views) && content.notificationIntent) {
    const intent = content.notificationIntent
    const resolved =
      intent.resolution.choice === 'resolved' &&
      intent.resolution.confidence >= 0.95 &&
      intent.resolution.probabilities.resolved >= 0.95 &&
      (await currentNotificationIntent(intent, views))
    if (resolved || (await suppressNotificationIntent(intent, views))) return 'ignore'
  }
  if (directGuestQuestion(content, views)) return 'direct_question'
  return 'unconfirmed'
}

export function canPrepareReference(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  versionsCurrent: boolean,
  question: boolean,
) {
  const views = structuredViews(content.body, content.structure)
  return (
    referenceRepliesEnabled(env) &&
    question &&
    // A guessed message boundary may split or merge guest utterances: no reply is built on it.
    views.automationReady &&
    versionsCurrent &&
    item.status === 'review' &&
    item.expires_at > Date.now() &&
    !item.urgent &&
    !deterministicUrgent(views.tripwireText) &&
    !!content.airbnbThreadUrl &&
    !!content.listingId &&
    ![
      'jev_unavailable',
      'ai_quota_exhausted',
      'ai_message_call_limit',
      'mail_or_context_invalid',
      'semantic_context_invalid',
      'semantic_coverage_limit',
      'semantic_reply_limit',
      'message_truncated',
      'injection_tripwire',
      'live_mail_unavailable',
    ].includes(item.reason)
  )
}
