import { referenceRepliesEnabled } from './guest-line-policy'
import { z } from 'zod'
import { db, inbox, requireRole } from './db'
import { hash, inboxAad, open, seal } from './crypto'
import { prepareInquiryNotification } from './line-notifications'
import { ReferenceValues, REFERENCE_REPLY_VERSION } from './reference-reply'
import { ContentSchema, fail, type ManagedEnv, type Inbox, type Auth } from './types'
import { matchesReferenceContext, predictionModel } from './reference-context'
import { finishPrediction, type PredictionValue } from './reference-prediction'
import type { ReferenceReviewDto } from './ui-contracts'

// A newer conversation notice invalidates the proposal even before reconciliation
// updates the inbox. The same condition guards the atomic write below.
const noNewerMessage = `NOT EXISTS(SELECT 1 FROM airbnb_message_links g
  JOIN airbnb_message_links h ON h.tenant_id=g.tenant_id AND h.conversation_hash=g.conversation_hash
  WHERE g.tenant_id=inbox.tenant_id AND g.inbox_id=inbox.id AND g.speaker='guest'
  AND (h.speaker<>'guest' OR h.inbox_id IS NOT g.inbox_id) AND h.speaker IN ('host','guest','unknown') AND (h.sent_at>g.sent_at OR ((g.sent_at IS NULL OR h.sent_at IS NULL) AND h.received_at>=g.received_at)) AND h.expires_at>?)`

export async function referenceReview(env: ManagedEnv, item: Inbox): Promise<ReferenceReviewDto | null> {
  if (!referenceRepliesEnabled(env) || env.KEY_ROTATION_ENABLED === 'true' || !item.content_cipher) return null
  const valid = await db(env)
    .prepare(
      `SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=? AND status='review' AND expires_at>?
    AND EXISTS(SELECT 1 FROM airbnb_message_links g WHERE g.tenant_id=inbox.tenant_id AND g.inbox_id=inbox.id AND g.speaker='guest' AND g.conversation_hash IS NOT NULL)
    AND EXISTS(SELECT 1 FROM connections c JOIN tenants t ON t.id=c.tenant_id WHERE c.id=inbox.connection_id
      AND c.tenant_id=inbox.tenant_id AND c.status='active' AND t.status='active') AND ${noNewerMessage}`,
    )
    .bind(item.tenant_id, item.id, item.content_cipher, Date.now(), Date.now())
    .first()
  if (!valid) return null
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  const prepared = await prepareInquiryNotification(env, item, content)
  if (!prepared.reference) return null
  const record = content.predictionReference
  if (!record || record.status !== 'candidate') return null
  const sourceKey = await hash(JSON.stringify([record.version, item.tenant_id, item.id, record]))
  const saved = content.referenceConfirmation
  const confirmed: ReferenceReviewDto['confirmed'] =
    saved?.sourceKey === sourceKey
      ? {
          replyJa: saved.replyJa,
          replyNative: prepared.reference.languageNeedsReview ? '' : saved.replyNative,
          values: saved.values,
          at: saved.confirmedAt,
        }
      : null

  return { sourceKey, revisionKey: await hash(item.content_cipher), proposal: prepared.reference, confirmed }
}

export const ConfirmReferenceInput = z
  .object({
    sourceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    revisionKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    values: ReferenceValues,
  })
  .strict()

export async function confirmReference(env: ManagedEnv, auth: Auth, id: string, raw: unknown) {
  requireRole(auth, ['owner', 'reviewer'])
  const input = ConfirmReferenceInput.parse(raw),
    item = await inbox(env, auth.tenantId, id)
  const review = await referenceReview(env, item)
  if (!review || review.sourceKey !== input.sourceKey || review.revisionKey !== input.revisionKey)
    fail('reference_changed', 409)
  const ids = review.proposal.assumptions.map(a => a.id)
  if (
    JSON.stringify(ids) !== JSON.stringify(input.values.confirmedAssumptionIds) ||
    input.values.valuesJa.length !== ids.length
  )
    fail('reference_incomplete', 400)
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher!))
  if (!content.predictionReference) fail('reference_changed', 409)
  let completed: { replyJa: string; replyNative: string }
  let translationFailure: PredictionValue['failure'] = null
  try {
    completed = await finishPrediction(
      review.proposal.languageNeedsReview
        ? { ...content.predictionReference, language: 'ja', replyNative: '' }
        : content.predictionReference,
      input.values.valuesJa,
      predictionModel(env, auth.tenantId),
      failure => {
        translationFailure = failure
      },
    )
  } catch {
    fail('reference_incomplete', 400)
  }
  if (!(await matchesReferenceContext(env, item, content))) fail('reference_changed', 409)
  const now = Date.now()
  const updated = await seal(env, inboxAad(item), {
    ...content,
    referenceConfirmation: {
      version: REFERENCE_REPLY_VERSION,
      sourceKey: input.sourceKey,
      userId: auth.userId,
      confirmedAt: now,
      values: input.values,
      ...completed,
    },
  })
  // No draft, status, FAQ, notification, queue or sending claim is modified.
  const results = await db(env).batch([
    db(env)
      .prepare(
        `UPDATE inbox SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=?
      AND status='review' AND reason=? AND decision_json IS ? AND urgent=0 AND expires_at>?
      AND EXISTS(SELECT 1 FROM properties p WHERE p.tenant_id=inbox.tenant_id AND p.id=inbox.property_id
        AND p.config_revision=inbox.config_revision AND p.facts_revision=inbox.facts_revision
        AND p.faq_revision=inbox.faq_revision AND p.facts_confirmed=1 AND p.mode='draft_only')
      AND EXISTS(SELECT 1 FROM connections c JOIN tenants t ON t.id=c.tenant_id
        JOIN memberships m ON m.tenant_id=t.id WHERE c.tenant_id=inbox.tenant_id AND c.id=inbox.connection_id
        AND c.status='active' AND t.status='active' AND m.user_id=? AND m.role IN ('owner','reviewer'))
      AND ${noNewerMessage}`,
      )
      .bind(updated, auth.tenantId, id, item.content_cipher, item.reason, item.decision_json, now, auth.userId, now),
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,decision_json,created_at)
      SELECT ?,tenant_id,connection_id,id,'reference_reply_confirmed',?,'prepared',?,? FROM inbox
      WHERE tenant_id=? AND id=? AND content_cipher=?`,
      )
      .bind(
        crypto.randomUUID(),
        auth.userId,
        JSON.stringify({
          version: REFERENCE_REPLY_VERSION,
          sourceKey: input.sourceKey,
          ...(translationFailure ? { translationFailure } : {}),
        }),
        now,
        auth.tenantId,
        id,
        updated,
      ),
  ])
  if (results[0].meta.changes !== 1) fail('reference_changed', 409)
  const current = await referenceReview(env, await inbox(env, auth.tenantId, id))
  if (!current) fail('reference_changed', 409)
  return current
}
