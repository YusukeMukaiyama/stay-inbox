import {
  CHECKOUT_LAUNDRY_REVIEW,
  checkoutLaundryReview,
  confirmedUrgentGuestNeed,
  directGuestQuestion,
  guestQuestionBasis,
  isPlainCheckoutReport,
} from './guest-line-policy'
import { assessQuestionReasons } from './question-analysis'
import { open, hash } from './crypto'
import { db, faqs } from './db'
import { exceptionDraft } from './drafts'
import { prepareProposal } from './proposal-sources'
import { assessReplySupport, supportedReply } from './reply-support'
import { replySupportAdmission, inheritedReviewParts } from './reply-support-admission'
import {
  assessSemanticFaq,
  semanticFaqReply,
  semanticSourcesForModel,
  SEMANTIC_FAQ_VERSION,
  SEMANTIC_PROMPT_VERSION,
} from './semantic-faq'
import { isPhotoOnlyNotice } from './notification-policy'
import {
  assessNotificationIntent,
  assessNotificationIntentInContext,
  attentionInHostContext,
  INTENT_CONTEXT_MAX_REPLY_CHARS,
  needsHostContext,
  notificationIntentViews,
  suppressNotificationIntent,
  suppressNotificationIntentInContext,
  NOTIFICATION_INTENT_VERSION,
  type NotificationIntent,
  type NotificationIntentInContext,
} from './notification-intent'
import { previousHostMessage } from './intent-host-context'
import { FAQ_TRANSLATION_VERSION } from './faq-translations'
import { evidenceReference } from './reply-evidence'
import { assess, QUESTION_VERSION, JEV_MESSAGE_CALL_LIMIT, JEV_REQUEST_LIMIT, failureKind } from './jev'
import {
  decideManaged,
  deterministicBlock,
  deterministicUrgent,
  renderApproved,
  POLICY_VERSION,
  type Assessment,
} from './safety'
import {
  assessDraft,
  decideDraft,
  draftPlan,
  DRAFT_POLICY_VERSION,
  DRAFT_QUESTION_VERSION,
  type DraftAssessment,
  reactionOnly,
} from './draft-judgment'
import { structuredViews, notificationContextIncomplete, STRUCTURE_VERSION } from './notification-structure'
import { reserveJudgmentCall, type LiveScope } from './live-review'
import { betaEnabled } from './beta-mailbox'
import { MODEL_PRIVACY_VERSION, privateNames, minimizeModelRequest } from './model-privacy'
import {
  FactsSchema,
  ManagedError,
  autoReleased,
  draftOnlyGuarded,
  fail,
  type Connection,
  type Content,
  type Inbox,
  type ManagedEnv,
  type Property,
} from './types'

export interface Outcome {
  status: Inbox['status']
  reason: string
  urgent: boolean
  faqId: string | null
  draft: string
  draftSource: Content['draftSource']
  // The same approved FAQ answer in Japanese, when the draft is in another language.
  draftJa?: string
  decisionJson: string | null
  send: Assessment | null
  draftAssessment: DraftAssessment | null
  jevAttempted: boolean
  // A fixed, non-personal failure label for the decision audit and preparation notice.
  failureKind?: string
  questionReasons?: Content['questionReasons']
  reasonFailure?: string
  notificationIntent?: NotificationIntent
  notificationIntentInContext?: NotificationIntentInContext
  // A final outcome depends only on this message, property version and judgment versions.
  final: boolean
  pendingReply?: Content['pendingReply']
  replySupport?: Content['replySupport']
  faqResolution?: Content['faqResolution']
}
export interface JudgmentScope {
  // Stored mail outside an approved intake window: checked without AI and never drafted.
  reviewOnly: boolean
  // The review reason recorded for reviewOnly mail; validation_review_only when absent.
  reviewReason?: string
  recovery: boolean
  live?: LiveScope
  allowSend: boolean
  privateNames?: string[]
  modelBudget?: { used: number }
  maxModelCalls?: number
}
const modelCallsRemaining = (scope: JudgmentScope) =>
  Math.max(0, (scope.maxModelCalls ?? JEV_MESSAGE_CALL_LIMIT) - (scope.modelBudget?.used ?? 0))
const JUDGMENT_ROUTE_VERSION = 'draft-route-20261101-v5'
// Binds a completed judgment to the message, the property versions and every judgment version.
export const evaluationKey = (env: ManagedEnv, c: Connection, messageId: string, p: Property) =>
  hash(
    JSON.stringify([
      'evaluation-v1',
      c.tenant_id,
      c.id,
      messageId,
      p.id,
      p.config_revision,
      p.facts_revision,
      p.faq_revision,
      STRUCTURE_VERSION,
      DRAFT_POLICY_VERSION,
      DRAFT_QUESTION_VERSION,
      POLICY_VERSION,
      QUESTION_VERSION,
      env.JEV_MODEL,
      SEMANTIC_FAQ_VERSION,
      SEMANTIC_PROMPT_VERSION,
      NOTIFICATION_INTENT_VERSION,
      FAQ_TRANSLATION_VERSION,
      env.SEMANTIC_FAQ_ENABLED === 'true',
      JUDGMENT_ROUTE_VERSION,
      ...(betaEnabled(env) ? [MODEL_PRIVACY_VERSION, 'beta-language-v1'] : []),
    ]),
  )

// One judgment path for new mail and for stored mail after a person confirms its property.
// It only reads stored content: no Gmail request, Gmail draft, guest mail or notification.
export async function judgeMailboxInquiry(
  env: ManagedEnv,
  c: Connection,
  content: Content,
  p: Property | null,
  scope: JudgmentScope,
): Promise<Outcome> {
  if (betaEnabled(env)) scope = { ...scope, privateNames: privateNames(content, p?.name), modelBudget: { used: 0 } }
  const questionsOnly = env.LINE_QUESTIONS_ONLY_ENABLED === 'true'
  const intentViews = notificationIntentViews(content, questionsOnly)
  const directQuestion =
    questionsOnly &&
    !!intentViews &&
    !scope.reviewOnly &&
    !scope.recovery &&
    draftOnlyGuarded(env) &&
    directGuestQuestion(content, intentViews)
  const completedCheckout =
    questionsOnly &&
    !!intentViews &&
    isPlainCheckoutReport(content, intentViews) &&
    draftOnlyGuarded(env) &&
    !scope.reviewOnly &&
    !scope.recovery
  const contextCandidate =
    questionsOnly &&
    intentViews &&
    !completedCheckout &&
    intentViews.guestText.length <= INTENT_CONTEXT_MAX_REPLY_CHARS &&
    /\p{L}/u.test(intentViews.guestText) &&
    !isPhotoOnlyNotice(content) &&
    !reactionOnly(intentViews)
  const canJudgeIntent =
    !!scope.modelBudget &&
    env.SEMANTIC_FAQ_ENABLED === 'true' &&
    !scope.reviewOnly &&
    !scope.recovery &&
    draftOnlyGuarded(env) &&
    !!intentViews
  // The two scopes share the same running count, so retries cannot use slots reserved for notification.
  const faqScope = canJudgeIntent
    ? { ...scope, maxModelCalls: JEV_MESSAGE_CALL_LIMIT - (contextCandidate ? 2 : 1) }
    : scope
  let outcome = await judgeFaq(env, c, content, p, faqScope, completedCheckout)
  if (
    completedCheckout ||
    (questionsOnly && outcome.urgent && intentViews && confirmedUrgentGuestNeed(content, intentViews, outcome.urgent))
  )
    return outcome
  if (
    env.SEMANTIC_FAQ_ENABLED === 'true' &&
    !outcome.draft &&
    !outcome.urgent &&
    p?.facts_confirmed &&
    content.authenticated &&
    content.structure &&
    !scope.reviewOnly &&
    !scope.recovery &&
    draftOnlyGuarded(env) &&
    [
      'faq_unmatched',
      'routing_uncertain',
      'mixed_or_incomplete',
      'scope_uncertain',
      'semantic_risk_or_uncertainty',
      'language_unsupported',
      'template_values_missing',
      'danger_tripwire',
    ].includes(outcome.reason)
  ) {
    const views = structuredViews(content.body, content.structure)
    if (views.verified && views.automationReady) {
      let attempted = outcome.jevAttempted
      try {
        const active = await faqs(env, p),
          row = await db(env)
            .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
            .bind(c.tenant_id, p.id, p.facts_revision)
            .first<{ facts_cipher: string }>()
        if (row) {
          const facts = FactsSchema.parse(
            await open(env, `facts:${c.tenant_id}:${p.id}:${p.facts_revision}`, row.facts_cipher),
          )
          outcome = await semanticOutcome(env, c, views, p, faqScope, active, facts, attempted)
        }
      } catch (error) {
        outcome.reason =
          error instanceof ManagedError &&
          [
            'ai_quota_exhausted',
            'ai_message_call_limit',
            'live_review_expired',
            'semantic_catalog_limit',
            'semantic_source_limit',
          ].includes(error.code)
            ? error.code
            : 'jev_unavailable'
        outcome.final = false
        outcome.failureKind = failureKind(error)
        outcome.jevAttempted = attempted
      }
    }
  }
  // Notification intent does not require a usable FAQ, reply language or sentence count.
  // It may suppress only a confident no-request outcome; it never creates a draft or send permission.
  // It also runs after the FAQ judgment failed: its request is small and independent of the FAQ
  // catalog, so an oversized catalog or a brief API outage no longer hides a real question from
  // the host (2026-11-12). Quota, the intake window and the per-mail call cap still stop it, and
  // its own failure keeps the operator path.
  const primaryFailure = outcome.failureKind
  if (
    canJudgeIntent &&
    (!outcome.draft || questionsOnly) &&
    (!outcome.urgent || questionsOnly) &&
    (outcome.reason !== 'no_request_detected' || contextCandidate || directQuestion) &&
    !['ai_quota_exhausted', 'live_review_expired'].includes(outcome.reason) &&
    (scope.modelBudget?.used ?? JEV_MESSAGE_CALL_LIMIT) < JEV_MESSAGE_CALL_LIMIT &&
    intentViews
  ) {
    try {
      // A primary no-request result only needs another look when a real earlier
      // host message exists. No-context acknowledgments retain the primary result.
      const priorHost = contextCandidate ? await previousHostMessage(env, c.tenant_id, content, p?.name) : null
      if (outcome.reason !== 'no_request_detected' || priorHost || directQuestion) {
        const intentScope =
          priorHost && !outcome.urgent ? { ...scope, maxModelCalls: JEV_MESSAGE_CALL_LIMIT - 1 } : scope
        const intent = await assessNotificationIntent(
          env,
          intentViews,
          judgmentFetch(env, c, intentScope, () => {
            outcome.jevAttempted = true
          }),
        )
        outcome.notificationIntent = intent
        let contextFailed = false
        if (!outcome.urgent && contextCandidate && (await needsHostContext(intent, intentViews))) {
          // A standalone acknowledgment may accept an offered action in context.
          // A failed contextual check must remain visible work rather than a silent no-request.
          try {
            if (priorHost && (scope.modelBudget?.used ?? JEV_MESSAGE_CALL_LIMIT) >= JEV_MESSAGE_CALL_LIMIT)
              contextFailed = true
            if (priorHost && (scope.modelBudget?.used ?? JEV_MESSAGE_CALL_LIMIT) < JEV_MESSAGE_CALL_LIMIT)
              outcome.notificationIntentInContext = await assessNotificationIntentInContext(
                env,
                intentViews,
                priorHost,
                judgmentFetch(env, c, scope, () => {
                  outcome.jevAttempted = true
                }),
              )
          } catch {
            contextFailed = true
            console.warn(JSON.stringify({ event: 'notification_intent_context_failed' }))
          }
        }
        if (await attentionInHostContext(outcome.notificationIntentInContext, intentViews)) {
          outcome.reason = 'host_context_request'
          outcome.status = 'review'
          outcome.final = false
          outcome.failureKind = undefined
          outcome.draft = ''
          outcome.draftSource = 'none'
          outcome.draftJa = undefined
          outcome.faqResolution = undefined
          outcome.replySupport = undefined
          outcome.pendingReply = undefined
        } else if (contextFailed) {
          outcome.reason = 'notification_context_unavailable'
          outcome.status = 'review'
          outcome.final = false
          outcome.failureKind = 'notification_context_unavailable'
          outcome.draft = ''
          outcome.draftSource = 'none'
          outcome.draftJa = undefined
          outcome.faqResolution = undefined
          outcome.replySupport = undefined
          outcome.pendingReply = undefined
        } else if (
          !outcome.urgent &&
          ((await suppressNotificationIntent(intent, intentViews)) ||
            (['semantic_faq_unclear', 'semantic_faq_missing'].includes(outcome.reason) &&
              !outcome.draft &&
              !directQuestion &&
              (await suppressNotificationIntentInContext(outcome.notificationIntentInContext, intentViews))))
        ) {
          outcome.reason = 'no_request_detected'
          outcome.final = true
          outcome.failureKind = undefined
          outcome.faqResolution = undefined
        }
      }
    } catch (error) {
      // Preserve the inquiry and its notification when this optional check fails.
      outcome.failureKind ??= failureKind(error)
      if (contextCandidate && !directQuestion && outcome.reason === 'no_request_detected') {
        outcome.reason = 'notification_context_unavailable'
        outcome.status = 'review'
        outcome.final = false
      }
    }
  }
  // The decision audit keeps a failed FAQ judgment even when the question check settled the routing.
  if (primaryFailure && !outcome.failureKind) outcome.failureKind = primaryFailure
  if (
    directQuestion &&
    outcome.reason === 'no_request_detected' &&
    intentViews &&
    !(outcome.notificationIntent && (await suppressNotificationIntent(outcome.notificationIntent, intentViews)))
  ) {
    // The reply assessment alone cannot discard a verified literal open question.
    outcome.reason = 'direct_question_review'
    outcome.status = 'review'
    outcome.final = false
  }
  if (
    ['jev_unavailable', 'ai_quota_exhausted', 'ai_message_call_limit'].includes(outcome.reason) &&
    outcome.failureKind &&
    !outcome.decisionJson
  )
    outcome.decisionJson = JSON.stringify({ jevFailure: outcome.failureKind })
  if (
    questionsOnly &&
    !scope.reviewOnly &&
    !scope.recovery &&
    draftOnlyGuarded(env) &&
    !outcome.urgent &&
    !outcome.draft &&
    ['no_request_detected', 'semantic_faq_unclear'].includes(outcome.reason) &&
    intentViews &&
    checkoutLaundryReview(content, intentViews) &&
    !(await guestQuestionBasis(
      { reason: outcome.reason, decision_json: outcome.decisionJson },
      {
        ...content,
        notificationIntent: outcome.notificationIntent,
        notificationIntentInContext: outcome.notificationIntentInContext,
      },
    ))
  )
    return { ...outcome, reason: CHECKOUT_LAUNDRY_REVIEW, final: false }
  // Holding replies are a separate, non-generative path in the send-stopped
  // product. They never relax FAQ gates or become automatic sending candidates.
  if (
    !outcome.draft &&
    !outcome.faqResolution &&
    p &&
    content.authenticated &&
    !scope.reviewOnly &&
    !scope.recovery &&
    !outcome.urgent &&
    draftOnlyGuarded(env)
  ) {
    const provisional = await prepareProposal(
      env,
      p,
      structuredViews(content.body, content.structure),
      outcome.reason,
      outcome.draftAssessment,
    )
    if (provisional) {
      outcome.draft = provisional.draft
      outcome.draftSource = 'provisional'
      outcome.pendingReply = provisional.metadata
      outcome.status = 'review'
      if (provisional.metadata.version !== 'pending-reply-v1' && provisional.metadata.sourceFaqIds)
        outcome.replySupport = evidenceReference(p, provisional.metadata.sourceFaqIds)
    }
  }
  return outcome
}
async function semanticOutcome(
  env: ManagedEnv,
  c: Connection,
  views: ReturnType<typeof structuredViews>,
  p: Property,
  scope: JudgmentScope,
  active: Awaited<ReturnType<typeof faqs>>,
  facts: ReturnType<typeof FactsSchema.parse>,
  attempted = false,
): Promise<Outcome> {
  const base: Outcome = {
    status: 'review',
    reason: 'jev_unavailable',
    urgent: false,
    faqId: null,
    draft: '',
    draftSource: 'none',
    decisionJson: null,
    send: null,
    draftAssessment: null,
    jevAttempted: attempted,
    final: false,
  }
  try {
    const assessment = await assessSemanticFaq(
      env,
      views,
      active,
      facts,
      judgmentFetch(env, c, scope, () => {
        attempted = true
      }),
      sentNames(env, scope),
      modelCallsRemaining(scope),
    )
    const reply = await semanticFaqReply(assessment, views, active, facts)
    let questionReasons: Content['questionReasons'], reasonFailure: string | undefined
    if (
      reply.status === 'review' &&
      reply.reason !== 'no_request_detected' &&
      !reply.urgent &&
      !scope.reviewOnly &&
      !scope.recovery
    ) {
      try {
        questionReasons = await assessQuestionReasons(
          env,
          views,
          reply.draft,
          semanticSourcesForModel(views, active, facts),
          {
            property_id: p.id,
            config_revision: p.config_revision,
            facts_revision: p.facts_revision,
            faq_revision: p.faq_revision,
          },
          judgmentFetch(env, c, scope, () => {
            attempted = true
          }),
          {
            privateNames: sentNames(env, scope),
            maxGroups: modelCallsRemaining(scope),
          },
        )
      } catch (error) {
        reasonFailure = failureKind(error)
      }
    }
    return {
      ...base,
      status: reply.status,
      reason: reply.reason,
      urgent: reply.urgent,
      draft: reply.draft,
      draftSource: reply.draft ? 'template' : 'none',
      draftJa: reply.draftJa,
      faqId: reply.faqIds[0] ?? null,
      // A reviewed translation is evidence only when the draft is that translation.
      replySupport: reply.faqIds.length
        ? evidenceReference(p, reply.faqIds, reply.reviewParts, reply.draftLanguage)
        : undefined,
      faqResolution: reply.resolution,
      questionReasons,
      reasonFailure,
      decisionJson: JSON.stringify(assessment),
      final: true,
      jevAttempted: attempted,
    }
  } catch (error) {
    return {
      ...base,
      reason:
        error instanceof ManagedError &&
        [
          'ai_quota_exhausted',
          'ai_message_call_limit',
          'live_review_expired',
          'semantic_catalog_limit',
          'semantic_coverage_limit',
          'semantic_source_limit',
        ].includes(error.code)
          ? error.code
          : 'jev_unavailable',
      failureKind: failureKind(error),
      jevAttempted: attempted,
    }
  }
}

// The names judgmentFetch removes from every model request, or undefined when it sends requests as built.
// A planner that packs requests near the size limit must measure them in this sent form.
function sentNames(env: ManagedEnv, scope: JudgmentScope): readonly string[] | undefined {
  return betaEnabled(env) ? (scope.privateNames ?? []) : undefined
}
export function judgmentFetch(
  env: ManagedEnv,
  c: Connection,
  scope: JudgmentScope,
  onAttempt: () => void,
): typeof fetch {
  const names = sentNames(env, scope)
  return async (input, init) => {
    if (names && typeof init?.body === 'string') {
      const body = minimizeModelRequest(init.body, names)
      if (new TextEncoder().encode(body).length > JEV_REQUEST_LIMIT) fail('jev_input_limit', 503)
      init = { ...init, body }
    }
    const chars = typeof init?.body === 'string' ? init.body.length : JEV_REQUEST_LIMIT + 1,
      live = scope.live
    if (scope.modelBudget && modelCallsRemaining(scope) === 0) fail('ai_message_call_limit', 503)
    if (live && Date.now() >= live.before * 1000) fail('live_review_expired', 409)
    const denied = await reserveJudgmentCall(env, c.tenant_id, chars, live)
    if (denied) throw new ManagedError('ai_quota_exhausted', 503, denied)
    onAttempt()
    if (scope.modelBudget) scope.modelBudget.used++
    return fetch(input, init)
  }
}
async function judgeFaq(
  env: ManagedEnv,
  c: Connection,
  content: Content,
  p: Property | null,
  scope: JudgmentScope,
  completedCheckout: boolean,
): Promise<Outcome> {
  const views = structuredViews(content.body, content.structure),
    tripwire = deterministicBlock(views.tripwireText)
  const urgent = tripwire === 'danger_tripwire' && deterministicUrgent(views.tripwireText)
  let jevAttempted = false
  const review = (reason: string, final = true): Outcome => ({
    status: 'review',
    reason,
    urgent,
    faqId: null,
    draft: '',
    draftSource: 'none',
    decisionJson: null,
    send: null,
    draftAssessment: null,
    jevAttempted,
    final,
  })
  if (notificationContextIncomplete(content)) return { ...review('message_truncated', false), urgent: false }
  if (tripwire) return review(tripwire)
  if (scope.reviewOnly) return review(scope.reviewReason ?? 'validation_review_only', false)
  if (scope.recovery) return review('history_recovery', false)
  if (completedCheckout || (draftOnlyGuarded(env) && isPhotoOnlyNotice(content))) return review('no_request_detected')
  if (!p) return review('property_confirmation_required', false)
  // Older stored mail has no verified structure. Never reconstruct one after the fact.
  if (!content.structure) return review('legacy_content_review')
  if (!content.authenticated) return review('mail_or_context_invalid')
  const active = await faqs(env, p)
  const factsRow = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(c.tenant_id, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  const facts =
    factsRow && p.facts_confirmed
      ? FactsSchema.parse(await open(env, `facts:${c.tenant_id}:${p.id}:${p.facts_revision}`, factsRow.facts_cipher))
      : null
  const plan = draftPlan(views, active, facts)
  // The send-stopped product uses one evaluated source-selection path for
  // ordinary verified inquiries. A legacy routing failure must not consume
  // the budget or prevent this path from being reached. Deterministic safety,
  // speaker/structure, authentication, property, review-only/recovery and no-request
  // checks above remain in force. Sending modes retain their existing path.
  if (
    env.SEMANTIC_FAQ_ENABLED === 'true' &&
    p.mode === 'draft_only' &&
    facts &&
    views.verified &&
    views.automationReady &&
    draftOnlyGuarded(env) &&
    (!plan.reason ||
      ['faq_unmatched', 'language_unsupported', 'template_values_missing', 'message_too_long'].includes(plan.reason))
  ) {
    return semanticOutcome(env, c, views, p, scope, active, facts)
  }
  if (plan.reason || !facts) return review(plan.reason ?? 'facts_unconfirmed')
  const budgeted = judgmentFetch(env, c, scope, () => {
    jevAttempted = true
  })
  let draftAssessment: DraftAssessment | null = null,
    failure = 'jev_unavailable',
    kind: string | undefined
  try {
    draftAssessment = await assessDraft(env, views, plan.shortlist, facts, budgeted)
  } catch (error) {
    kind = failureKind(error)
    if (
      error instanceof ManagedError &&
      ['ai_quota_exhausted', 'ai_message_call_limit', 'live_review_expired'].includes(error.code)
    )
      failure = error.code
  }
  if (!draftAssessment) return { ...review(failure, false), failureKind: kind }
  const hit = draftAssessment.faqId ? plan.shortlist.find(f => f.id === draftAssessment.faqId) : undefined
  const decision = decideDraft({ p, facts, faq: hit, assessment: draftAssessment, views, model: env.JEV_MODEL })
  const outcome: Outcome = {
    status: decision.status,
    reason: decision.reason,
    urgent: decision.urgent,
    faqId: hit?.id ?? null,
    draft: decision.draft,
    draftSource: decision.draft ? 'template' : 'none',
    decisionJson: JSON.stringify(draftAssessment),
    send: null,
    draftAssessment,
    jevAttempted,
    final: true,
  }
  // A second, source-combination path can recover questions no single FAQ
  // answers. Keep the proven single-FAQ path; never use this to authorize send.
  const available = plan.shortlist.filter(f => renderApproved(f.template, facts) !== null)
  if (
    !outcome.draft &&
    !outcome.urgent &&
    replySupportAdmission(draftAssessment, outcome.reason, available.length) &&
    draftOnlyGuarded(env)
  ) {
    try {
      const support = await assessReplySupport(env, views, available, facts, budgeted),
        reply = supportedReply(support, views, available, facts)
      if (reply.draft) {
        reply.reviewParts = [...new Set([...reply.reviewParts, ...inheritedReviewParts(draftAssessment, views)])]
        if (reply.reviewParts.length) {
          reply.status = 'review'
          reply.reason = 'supported_review'
        }
      }
      outcome.decisionJson = JSON.stringify(support)
      if (reply.draft) {
        outcome.draft = reply.draft
        outcome.draftSource = 'template'
        outcome.status = reply.status
        outcome.reason = reply.reason
        outcome.faqId = reply.faqIds[0]
        outcome.replySupport = evidenceReference(p, reply.faqIds, reply.reviewParts)
      } else {
        outcome.reason = reply.reason
        outcome.urgent = reply.urgent
      }
    } catch (error) {
      outcome.reason =
        error instanceof ManagedError &&
        ['ai_quota_exhausted', 'ai_message_call_limit', 'live_review_expired'].includes(error.code)
          ? error.code
          : 'jev_unavailable'
      outcome.failureKind = failureKind(error)
      outcome.final = false
    }
  }
  if (outcome.draft && outcome.draftSource === 'template' && !outcome.replySupport && hit)
    outcome.replySupport = evidenceReference(p, [hit.id])
  // Sending keeps its own unchanged judgment. It runs only when automatic sending could happen.
  if (scope.allowSend && decision.reason === 'draft_ready' && p.mode === 'auto') {
    if (!hit?.autoSendOk) outcome.reason = 'faq_not_approved_for_auto'
    else if (!autoReleased(env)) outcome.reason = 'release_gate_closed'
    else {
      let send: Assessment | null = null
      try {
        send = await assess(env, content.body, plan.shortlist, budgeted)
      } catch {
        /* reviewed below */
      }
      const sendDecision = decideManaged({ env, p, facts, faq: hit, assessment: send, body: content.body })
      outcome.send = send
      outcome.reason = sendDecision.reason
      outcome.final = send !== null
      if (sendDecision.action === 'auto_ready' && sendDecision.draft === decision.draft) {
        outcome.status = 'auto_ready'
        outcome.decisionJson = JSON.stringify(send)
      }
    }
  }
  if (outcome.status === 'review' && !outcome.draft) {
    outcome.draft = await exceptionDraft(env, c.tenant_id, content.body, outcome.send, plan.shortlist, facts)
    if (outcome.draft) outcome.draftSource = 'generated'
  }
  outcome.jevAttempted = jevAttempted
  return outcome
}
