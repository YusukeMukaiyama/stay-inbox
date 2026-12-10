import { db, faqs, property } from './db'
import { hash, open } from './crypto'
import { prepareInquiryNotification } from './line-notifications'
import { SemanticFaqAssessmentSchema, semanticFaqReply } from './semantic-faq'
import { structuredViews } from './notification-structure'
import { FactsSchema, draftOnlyGuarded, type ManagedEnv, type Inbox, type Content } from './types'
import {
  REFERENCE_SHADOW_START,
  REFERENCE_SHADOW_END,
  REFERENCE_SHADOW_EVENT,
  REFERENCE_SHADOW_VERSION,
  ReferenceShadowRecord,
  referenceShadowPreview,
  type ReferenceShadow,
} from './reference-shadow-preview'

// Observation only: no recipient, outbox, notification statement, queue, provider
// request, model call or promotion flag. Expiry stops observation, never enables LINE.
export async function assessReferenceReplyShadow(env: ManagedEnv, item: Inbox, content: Content) {
  const base: ReferenceShadow = {
    version: REFERENCE_SHADOW_VERSION,
    mode: 'shadow',
    liveDelivery: false,
    baseline: 'not_applicable',
    result: 'excluded',
    reason: 'existing_route_excluded',
    sourceKey: await hash(item.content_cipher ?? ''),
    preview: null,
  }
  if (
    item.reason !== 'semantic_faq_missing' ||
    item.urgent ||
    !item.property_id ||
    item.status !== 'review' ||
    item.expires_at <= Date.now() ||
    !content.authenticated ||
    content.draft ||
    content.faqResolution?.kind !== 'missing'
  )
    return base
  const existing = await prepareInquiryNotification(env, item, content)
  if (existing.decision === 'reference') return base // New alpha delivery is outside the historical shadow contract.
  base.baseline = existing.decision
  if (existing.decision !== 'missing_faq') return base
  const p = await property(env, item.tenant_id, item.property_id)
  if (p.mode !== 'draft_only' || !p.facts_confirmed) return base
  const row = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(p.tenant_id, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  if (!row) return { ...base, reason: 'source_changed' as const }
  const facts = FactsSchema.parse(await open(env, `facts:${p.tenant_id}:${p.id}:${p.facts_revision}`, row.facts_cipher))
  const assessment = SemanticFaqAssessmentSchema.parse(JSON.parse(item.decision_json!))
  const views = structuredViews(content.body, content.structure)
  const checked = await semanticFaqReply(assessment, views, await faqs(env, p), facts)
  if (checked.reason !== 'semantic_faq_missing' || checked.urgent) return { ...base, reason: 'source_changed' as const }
  const preview = referenceShadowPreview(views)
  if (!preview) return { ...base, reason: 'proposal_unavailable' as const }
  return ReferenceShadowRecord.parse({
    ...base,
    result: preview.kind === 'checks_only' ? 'checks_only' : 'candidate',
    reason: 'existing_missing_faq',
    preview,
  })
}

export async function observeReferenceReplyShadow(env: ManagedEnv, item: Inbox, content: Content): Promise<void> {
  const now = Date.now()
  if (
    now < REFERENCE_SHADOW_START ||
    now >= REFERENCE_SHADOW_END ||
    env.BETA_ENABLED !== 'true' ||
    env.SEMANTIC_FAQ_ENABLED !== 'true' ||
    !draftOnlyGuarded(env)
  )
    return
  try {
    const record = ReferenceShadowRecord.parse(await assessReferenceReplyShadow(env, item, content))
    // A single statement makes retries/concurrent observations idempotent. The
    // saved source and open state must still match; observation never mutates mail.
    await db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,result,decision_json,created_at)
        SELECT ?,?,?,?,?,?,'system:reference-shadow',?,?,? WHERE EXISTS(
          SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=? AND expires_at>?
          AND status=? AND reason=? AND urgent=? AND property_id IS ? AND config_revision IS ? AND facts_revision IS ? AND faq_revision IS ?
        ) AND NOT EXISTS(SELECT 1 FROM audit_events WHERE tenant_id=? AND inbox_id=? AND event=?)`,
      )
      .bind(
        crypto.randomUUID(),
        item.tenant_id,
        item.property_id,
        item.connection_id,
        item.id,
        REFERENCE_SHADOW_EVENT,
        record.result,
        JSON.stringify(record),
        now,
        item.tenant_id,
        item.id,
        item.content_cipher,
        now,
        item.status,
        item.reason,
        item.urgent,
        item.property_id,
        item.config_revision,
        item.facts_revision,
        item.faq_revision,
        item.tenant_id,
        item.id,
        REFERENCE_SHADOW_EVENT,
      )
      .run()
  } catch {
    // Do not turn observation failure into a retry of the real inquiry or send.
    console.warn(JSON.stringify({ event: 'reference_reply_shadow_failed', version: REFERENCE_SHADOW_VERSION }))
  }
}
