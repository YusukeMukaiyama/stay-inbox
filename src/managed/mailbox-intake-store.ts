import { auditStatement, db } from './db'
import { guestLineNeed, questionsOnlyLine } from './guest-line-policy'
import { guestMessageLink } from './host-replies'
import { inquiryLineReportStatements } from './line-delivery-reports'
import { notificationStatements } from './notification-delivery'
import { structuredViews } from './notification-structure'
import { DRAFT_POLICY_VERSION } from './draft-judgment'
import { POLICY_VERSION } from './safety'
import { initialSharedWorkStatements } from './shared-work'
import type { GmailMessage } from './gmail'
import type { InquiryDedup } from './inquiry-dedup'
import type { LiveScope } from './live-review'
import type { Outcome } from './mailbox-judgment'
import type { preparePredictionDraft } from './reference-context'
import type { PredictionDiagnostic, PredictionTiming } from './reference-prediction'
import type { Connection, Content, Inbox, ManagedEnv } from './types'

export async function saveNewInquiry(
  env: ManagedEnv,
  c: Connection,
  item: Inbox,
  content: Content,
  metadata: GmailMessage,
  {
    live,
    recovery,
    outcome,
    dedup,
    autoBound,
    referenceDiagnostic,
    referenceContextCounts,
    referenceTimings,
    lineLanguageFailure,
  }: {
    live?: LiveScope
    recovery: boolean
    outcome: Outcome | null
    dedup: InquiryDedup | null
    autoBound: boolean
    referenceDiagnostic?: PredictionDiagnostic
    referenceContextCounts?: Awaited<ReturnType<typeof preparePredictionDraft>>['context']
    referenceTimings?: PredictionTiming[]
    lineLanguageFailure?: { stage: string; reason: string; calls: number }
  },
): Promise<boolean> {
  // Routes and the inquiry report describe the same decision. Delivery later checks current evidence again.
  const intakeNeed =
    live && questionsOnlyLine(env)
      ? await guestLineNeed(env, item, content, structuredViews(content.body, content.structure))
      : undefined
  const routedStatements = live ? await notificationStatements(env, c, item, content, intakeNeed) : []
  const messageLink = await guestMessageLink(env, c, item, content, metadata)
  const reportStatements = live && !recovery ? await inquiryLineReportStatements(env, item, content, intakeNeed) : []
  await db(env).batch([
    db(env)
      .prepare(
        'INSERT INTO inbox(id,tenant_id,connection_id,message_id,thread_id,property_id,suggested_listing_id,config_revision,facts_revision,faq_revision,faq_id,status,reason,urgent,content_cipher,decision_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .bind(
        item.id,
        item.tenant_id,
        item.connection_id,
        item.message_id,
        item.thread_id,
        item.property_id,
        item.suggested_listing_id,
        item.config_revision,
        item.facts_revision,
        item.faq_revision,
        item.faq_id,
        item.status,
        item.reason,
        item.urgent,
        item.content_cipher,
        item.decision_json,
        item.created_at,
        item.expires_at,
      ),
    ...(autoBound && item.property_id
      ? [
          db(env)
            .prepare(
              'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
            )
            .bind(c.tenant_id, c.id, metadata.threadId, item.property_id, 'system:listing', item.created_at),
          auditStatement(env, {
            tenantId: c.tenant_id,
            connectionId: c.id,
            inboxId: item.id,
            propertyId: item.property_id,
            event: 'property_auto_bound',
            actorId: 'system:listing',
            result: 'listing_matched',
          }),
        ]
      : []),
    auditStatement(env, {
      tenantId: c.tenant_id,
      connectionId: c.id,
      inboxId: item.id,
      propertyId: item.property_id,
      event: 'decision',
      actorId: outcome?.jevAttempted ? 'system:jev' : 'system:rules',
      result: item.reason,
      faqRevision: item.faq_revision,
      configRevision: item.config_revision,
      factsRevision: item.facts_revision,
      decision: {
        policyVersion: POLICY_VERSION,
        draftPolicyVersion: DRAFT_POLICY_VERSION,
        assessment: outcome?.send ?? null,
        draftAssessment: outcome?.draftAssessment ?? null,
        ...(outcome?.notificationIntent ? { notificationIntent: outcome.notificationIntent } : {}),
        ...(intakeNeed ? { notificationNeed: intakeNeed } : {}),
        ...(outcome?.notificationIntentInContext
          ? { notificationIntentInContext: outcome.notificationIntentInContext }
          : {}),
        ...(outcome?.failureKind ? { jevFailure: outcome.failureKind } : {}),
        ...(outcome?.reasonFailure ? { reasonFailure: outcome.reasonFailure } : {}),
        ...(item.urgent ? { urgent: true } : {}),
        ...(content.predictionReference?.failure ? { referenceFailure: content.predictionReference.failure } : {}),
        ...(referenceDiagnostic ? { referenceDiagnostic } : {}),
        ...(referenceContextCounts ? { referenceContextCounts } : {}),
        ...(referenceTimings?.length ? { referenceTimings } : {}),
      },
    }),
    ...(content.lineLanguage?.status === 'failed'
      ? [
          auditStatement(env, {
            tenantId: c.tenant_id,
            connectionId: c.id,
            inboxId: item.id,
            propertyId: item.property_id,
            event: 'line_language_result',
            actorId: 'system:line-language',
            result: 'failed',
            decision: lineLanguageFailure ?? { reason: 'legacy_unknown' },
          }),
        ]
      : []),
    // Whether a Japanese FAQ reply got a translation for the guest: the weekly measure of non-Japanese answers.
    ...(content.replyTranslation
      ? [
          auditStatement(env, {
            tenantId: c.tenant_id,
            connectionId: c.id,
            inboxId: item.id,
            propertyId: item.property_id,
            event: 'faq_reply_translation_result',
            actorId: 'system:faq-reply-translation',
            result: content.replyTranslation.status,
            decision: {
              language: content.replyTranslation.language,
              calls: content.replyTranslation.calls,
              ...(content.replyTranslation.reason ? { reason: content.replyTranslation.reason } : {}),
            },
          }),
        ]
      : []),
    ...(dedup ? dedup.statements(item.id, metadata.threadId) : []),
    ...routedStatements,
    ...reportStatements,
    ...(messageLink ? [messageLink] : []),
    ...(await initialSharedWorkStatements(env, item, content)),
  ])
  return routedStatements.length > 0 || reportStatements.length > 0
}
