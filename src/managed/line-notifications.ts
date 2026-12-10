import { lineLanguageView } from './line-language'
import { scopedPersonalCareReply } from './line-personal-care'
import {
  questionsOnlyLine,
  guestLineNeed,
  currentLineProperty,
  canPrepareReference,
  type GuestLineNeed,
} from './guest-line-policy'
import { notificationDelivery } from './notification-policy'
import { referenceProposal } from './reference-reply'
import { matchesReferenceContext, referenceLanguageNeedsReview } from './reference-context'
import { storedQuestionAnnotationKind } from './question-annotations'
import { property, faqs } from './db'
import { draftOnlyGuarded, type ManagedEnv, type Inbox, type Content } from './types'
import { deterministicBlock, deterministicUrgent, instructionTripwire } from './safety'
import { notificationCard, notificationReplyVisible } from './line-presentation'
import { faqCategoryLookup, inboxFocus, storedDraftAssessment } from './review-focus'
import { prepareProposal } from './proposal-sources'
import { structuredViews } from './notification-structure'
import { replyEvidence } from './reply-evidence'
import { inboxInquiryBrief } from './inquiry-brief'
import { storedSemanticFaq } from './semantic-faq'
import { betaEnabled } from './beta-mailbox'

// The card offers "対応済みにする" only while the signed webhook can verify the answer.
export function lineHandledActionAvailable(env: ManagedEnv): boolean {
  return betaEnabled(env) && !!env.LINE_CHANNEL_SECRET
}
// The same read-only builder serves delivery and authenticated previews.
// It never reserves quota, creates an outbox row or contacts a provider.
export async function prepareInquiryNotification(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  intakeNeed?: GuestLineNeed,
  queuedRevisionChanged = false,
) {
  const p = item.property_id ? await property(env, item.tenant_id, item.property_id) : null
  const views = structuredViews(content.body, content.structure)
  if (queuedRevisionChanged) {
    const need = await guestLineNeed(env, item, content, views, p)
    const decision =
      need === 'urgent' ? 'exception' : need === 'ignore' ? 'ignore' : need === 'unconfirmed' ? 'operator' : 'reference'
    return {
      decision,
      card: notificationCard({
        origin: env.APP_ORIGIN,
        inboxId: item.id,
        propertyName: p?.name ?? '物件の確認待ち',
        receivedAt: content.internalDate,
        reason: 'facts_unconfirmed',
        urgent: need === 'urgent',
        draft: '',
        draftAllowed: false,
        ready: false,
        language: decision === 'reference' || decision === 'exception' ? await lineLanguageView(content) : null,
        airbnbUrl: content.authenticated ? (content.airbnbThreadUrl ?? null) : null,
        handledAction: lineHandledActionAvailable(env),
        referencePending: decision === 'reference',
        propertyRevisionChanged: true,
      }),
      reference: null,
      referenceEligible: false,
    } as const
  }
  const evidence = await replyEvidence(env, item, content)
  // Rebuild the fixed holding reply, so a stale or edited draft cannot be exposed
  // by simply carrying a provisional source label. Original FAQ guards stay intact.
  const pending =
    content.draftSource === 'provisional' &&
    p &&
    content.authenticated &&
    item.status === 'review' &&
    draftOnlyGuarded(env)
      ? await prepareProposal(
          env,
          p,
          views,
          item.reason,
          storedDraftAssessment(item.decision_json),
          content.pendingReply?.version ?? 'pending-reply-v1',
          content.pendingReply && content.pendingReply.version !== 'pending-reply-v1'
            ? (content.pendingReply.sourceFaqIds ?? [])
            : [],
        )
      : null
  const provisional =
    !!pending &&
    content.draft === pending.draft &&
    JSON.stringify(content.pendingReply) === JSON.stringify(pending.metadata)
  const semantic = storedSemanticFaq(item.decision_json)
  const semanticChecked = semantic?.checked === true
  // The partial reply contains only the current, unchanged FAQ text. A separate
  // non-urgent request remains unanswered; neither this card nor the app sends it.
  const reviewedPartial =
    semanticChecked &&
    item.reason === 'supported_review' &&
    content.faqResolution?.kind === 'partial' &&
    !!content.replySupport?.reviewParts?.length &&
    content.authenticated &&
    views.verified &&
    views.automationReady &&
    evidence?.current &&
    !evidence.edited &&
    deterministicBlock(views.tripwireText) === 'danger_tripwire' &&
    !deterministicUrgent(views.tripwireText) &&
    !instructionTripwire(views.tripwireText) &&
    draftOnlyGuarded(env)
  const versionsCurrent = currentLineProperty(item, p)
  const questionsOnly = questionsOnlyLine(env)
  const need = questionsOnly ? (intakeNeed ?? (await guestLineNeed(env, item, content, views, p))) : null
  const hasDraft = Boolean(
    versionsCurrent &&
    !views.issues.includes('translation_order_unconfirmed') &&
    Boolean(content.draft) &&
    !item.urgent &&
    ['review', 'draft_only'].includes(item.status) &&
    (provisional ||
      (content.draftSource === 'template' &&
        (!deterministicBlock(views.tripwireText) || reviewedPartial) &&
        (!content.replySupport || (evidence?.current && !evidence.edited)))),
  )
  const ready =
    hasDraft &&
    !provisional &&
    !reviewedPartial &&
    content.faqResolution?.kind !== 'partial' &&
    item.status === 'draft_only'
  const categories = faqCategoryLookup(env, item.tenant_id),
    focus = await inboxFocus(item, categories, content),
    brief = await inboxInquiryBrief(
      item,
      categories,
      content,
      3,
      await storedQuestionAnnotationKind(env, item, content),
    )
  const language = await lineLanguageView(content)
  const singleSource =
    evidence?.current && !evidence.edited && evidence.sources.length === 1 ? evidence.sources[0] : null
  const scoped = ready && singleSource ? scopedPersonalCareReply(content.draft, language, singleSource.faqId) : null
  // The host requested the verified guest message and translations in LINE.
  // Never expose provider mail, sender headers or an uncertain speaker boundary.
  const presentation = {
    language: scoped?.language ?? language,
    origin: env.APP_ORIGIN,
    inboxId: item.id,
    propertyName: p?.name ?? '物件の確認待ち',
    receivedAt: content.internalDate,
    brief,
    reason: p && !versionsCurrent ? 'facts_unconfirmed' : item.reason,
    urgent: need === null ? Boolean(item.urgent) : need === 'urgent',
    draft: scoped?.draft ?? content.draft,
    draftAllowed: hasDraft,
    englishForReview: scoped ? undefined : evidence?.englishForReview,
    ready,
    provisional,
    proposal: provisional && content.pendingReply && content.pendingReply.version !== 'pending-reply-v1',
    evidence:
      hasDraft && evidence
        ? {
            count: evidence.sources.length,
            topics: evidence.answeredTopics,
            reviewCount: evidence.reviewQuestions.length,
          }
        : null,
    focus:
      evidence && !provisional
        ? { topic: focus?.topic ?? evidence.answeredTopics.join('・'), checks: focus?.checks ?? [] }
        : focus,
    airbnbUrl: content.authenticated ? (content.airbnbThreadUrl ?? null) : null,
    handledAction: lineHandledActionAvailable(env),
  }
  let decision: ReturnType<typeof notificationDelivery>
  if (need === 'urgent') decision = 'exception'
  else if (need === 'ignore') decision = 'ignore'
  else if (need === 'unconfirmed') decision = 'operator'
  else if (need === null) decision = notificationDelivery(item, content, notificationReplyVisible(presentation))
  else if (ready && content.faqResolution?.kind === 'faq' && evidence?.current && !evidence.edited) decision = 'answer'
  else decision = 'reference'
  if (decision === 'missing_faq') {
    if (!versionsCurrent || !p || !semantic) decision = 'operator'
    else {
      const expected = (await faqs(env, p))
        .filter(
          f => f.language === (semantic.guestLanguage === 'ja' ? 'ja' : 'en') && !/^local_activity_options_/.test(f.id),
        )
        .map(f => f.id)
      // Missing private fields or an incomplete/old catalog is an operator issue, not evidence of FAQ absence.
      if (expected.join('|') !== semantic.catalogIds.join('|')) decision = 'operator'
    }
  }
  const referenceEligible = canPrepareReference(
    env,
    item,
    content,
    versionsCurrent && p?.mode === 'draft_only',
    // A reply read together with the host's previous message cannot be answered from its own words.
    need === 'intent',
  )
  let reference = null
  if (referenceEligible) {
    try {
      const stored = content.predictionReference
      if (stored?.plan && (await matchesReferenceContext(env, item, content))) {
        reference = referenceProposal(stored, referenceLanguageNeedsReview(item, content, views.guestText))
        if (!reference && env.REFERENCE_REPLIES_LINE_ENABLED === 'true' && stored.plan.assumptions.length)
          presentation.focus = { topic: stored.plan.summaryJa, checks: stored.plan.assumptions.map(a => a.labelJa) }
      }
    } catch {
      console.warn(JSON.stringify({ event: 'reference_reply_preparation_failed' }))
    }
  }
  if (presentation.reason === 'wifi_service_issue') {
    // An unconfirmed reference that needs a fact filled in is no substitute
    // for checking a reported service interruption.
    if (reference?.assumptions.length) reference = null
    presentation.focus = {
      topic: 'Wi-Fiの接続不具合',
      checks: ['ネットワークが見えるか、ほかの端末もつながらないか、案内できる復旧手順を確認'],
    }
  }
  const card = notificationCard({
    ...presentation,
    questionsOnly,
    referencePending:
      questionsOnly && decision === 'reference' && !(reference && env.REFERENCE_REPLIES_LINE_ENABLED === 'true'),
    reference: env.REFERENCE_REPLIES_LINE_ENABLED === 'true' ? reference : null,
  })
  return { card, decision, reference, referenceEligible }
}
export async function inquiryNotificationCard(env: ManagedEnv, item: Inbox, content: Content) {
  return (await prepareInquiryNotification(env, item, content)).card
}
