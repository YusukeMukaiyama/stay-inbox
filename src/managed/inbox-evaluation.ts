import { z } from 'zod'
import { hash, inboxAad, open } from './crypto'
import { auditStatement, db, faqs, property, requireRole } from './db'
import { renderApproved } from './safety'
import { structuredViews } from './notification-structure'
import {
  ContentSchema,
  FactsSchema,
  fail,
  type Auth,
  type Inbox,
  type ManagedEnv,
  type Content,
  type Property,
} from './types'
import type { InboxEvaluationDto, InquiryLabel, DraftQuality, ReplyUsageDto } from './ui-contracts'

export const ReplyUsageInput = z
  .object({
    use: z.enum(['unrecorded', 'unchanged', 'edited', 'not_used']),
    reason: z.enum(['unrecorded', 'no_draft', 'insufficient', 'human_judgment', 'other_reply', 'other']),
    airbnbReply: z.enum(['unrecorded', 'not_replied', 'replied']),
  })
  .strict()

export const EvaluationInput = z
  .object({
    sourceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    expectedRevision: z.number().int().min(0),
    label: z.enum(['faq_answerable', 'faq_missing', 'human_required', 'not_question', 'unknown']),
    expectedFaqId: z.string().max(64).nullable(),
    draftQuality: z.enum(['correct', 'incorrect', 'unknown', 'no_draft']),
    reviewSeconds: z.number().int().min(1).max(10800).nullable().optional(),
    replyUsage: ReplyUsageInput.optional(),
  })
  .strict()
interface EvaluationRow {
  source_key: string
  revision: number
  label: InquiryLabel
  expected_faq_id: string | null
  draft_quality: DraftQuality
  evaluated_at: number
  review_effort_json: string | null
}
// The measurement belongs to one saved evaluation, never to an earlier label or
// the elapsed time between notification and handling. Keep the read in the same
// evaluation SELECT so a summary needs no per-inquiry audit requests.
export const evaluationReviewAuditJson = `(SELECT a.decision_json FROM audit_events a
 WHERE a.tenant_id=e.tenant_id AND a.connection_id=e.connection_id AND a.inbox_id=e.inbox_id AND a.event='inbox_evaluated'
 AND CASE WHEN json_valid(a.decision_json) THEN json_extract(a.decision_json,'$.sourceKey')=e.source_key
  AND json_extract(a.decision_json,'$.revision')=e.revision ELSE 0 END
 ORDER BY a.created_at DESC,a.id DESC LIMIT 1)`
const ReviewEffortAudit = z.object({
  sourceKey: EvaluationInput.shape.sourceKey,
  revision: z.number().int().positive(),
  reviewSeconds: z.number().int().min(1).max(10800).nullable(),
  measurement: z.literal('self_report'),
})
export function evaluationReviewSeconds(decision: string | null, sourceKey: string, revision: number): number | null {
  try {
    const parsed = ReviewEffortAudit.safeParse(JSON.parse(decision ?? 'null'))
    return parsed.success && parsed.data.sourceKey === sourceKey && parsed.data.revision === revision
      ? parsed.data.reviewSeconds
      : null
  } catch {
    return null
  }
}
export function evaluationReplyUsage(
  decision: string | null,
  sourceKey: string,
  revision: number,
): ReplyUsageDto | null {
  try {
    const parsed = z
      .object({
        sourceKey: EvaluationInput.shape.sourceKey,
        revision: z.number().int().positive(),
        measurement: z.literal('self_report'),
        replyUsage: ReplyUsageInput,
      })
      .safeParse(JSON.parse(decision ?? 'null'))
    return parsed.success && parsed.data.sourceKey === sourceKey && parsed.data.revision === revision
      ? { ...parsed.data.replyUsage, measurement: 'self_report' }
      : null
  } catch {
    return null
  }
}
export function evaluationReplyUsageInvalid(decision: string | null, sourceKey: string, revision: number): boolean {
  try {
    const value = JSON.parse(decision ?? 'null')
    return (
      value !== null &&
      typeof value === 'object' &&
      'replyUsage' in value &&
      !evaluationReplyUsage(decision, sourceKey, revision)
    )
  } catch {
    return false
  }
}
export type EvaluationProperty = Pick<
  Property,
  'id' | 'config_revision' | 'facts_revision' | 'faq_revision' | 'facts_confirmed'
>
export const evaluationVersionsMatch = (item: Inbox, p: EvaluationProperty | null) =>
  p
    ? p.config_revision === item.config_revision &&
      p.facts_revision === item.facts_revision &&
      p.faq_revision === item.faq_revision
    : item.property_id === null &&
      item.config_revision === null &&
      item.facts_revision === null &&
      item.faq_revision === null
export async function evaluationSourceKey(
  item: Inbox,
  content: Content,
  p: EvaluationProperty | null,
): Promise<string> {
  return hash(
    JSON.stringify({
      version: 1,
      ...(structuredViews(content.body, content.structure).issues.includes('translation_order_unconfirmed')
        ? { sourceReviewRequired: true }
        : {}),
      tenant: item.tenant_id,
      connection: item.connection_id,
      id: item.id,
      subject: content.subject,
      body: content.body,
      authenticated: content.authenticated,
      structure: content.structure ?? null,
      preparedDraft: content.preparedDraft ?? null,
      judgmentKey: content.evaluationKey ?? null,
      judgment: item.decision_json,
      ...(content.preparedDraftSource ? { preparedDraftSource: content.preparedDraftSource } : {}),
      ...(content.replySupport ? { replySupport: content.replySupport } : {}),
      ...(content.faqResolution ? { faqResolution: content.faqResolution } : {}),
      judgmentVersions: [item.config_revision, item.facts_revision, item.faq_revision, item.faq_id],
      property: p ? [p.id, p.config_revision, p.facts_revision, p.faq_revision, p.facts_confirmed] : null,
    }),
  )
}

// The original automatic reply is graded, never the edited reply. An edit/closing alone
// keeps ground truth valid; re-judgment, rebinding, or changed approved facts invalidate it.
export async function evaluationSnapshot(env: ManagedEnv, item: Inbox) {
  if (!item.content_cipher || item.expires_at <= Date.now()) fail('inbox_not_found', 404)
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  const p = item.property_id ? await property(env, item.tenant_id, item.property_id) : null
  const sourceKey = await evaluationSourceKey(item, content, p)
  const row = await db(env)
    .prepare(
      `SELECT e.*,${evaluationReviewAuditJson} AS review_effort_json FROM inbox_evaluations e WHERE e.tenant_id=? AND e.inbox_id=?`,
    )
    .bind(item.tenant_id, item.id)
    .first<EvaluationRow>()
  let options: InboxEvaluationDto['faqs'] = []
  if (p?.facts_confirmed && p.faq_revision) {
    const factsRow = await db(env)
      .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
      .bind(item.tenant_id, p.id, p.facts_revision)
      .first<{ facts_cipher: string }>()
    if (factsRow) {
      const facts = FactsSchema.parse(
        await open(env, `facts:${item.tenant_id}:${p.id}:${p.facts_revision}`, factsRow.facts_cipher),
      )
      options = (await faqs(env, p)).flatMap(f => {
        const preview = renderApproved(f.template, facts)
        return preview ? [{ faqId: f.id, language: f.language, label: f.patterns[0], preview }] : []
      })
    }
  }
  const dto: InboxEvaluationDto = {
    sourceKey,
    revision: row?.revision ?? 0,
    propertyId: p?.id ?? null,
    faqRevision: p?.faq_revision ?? null,
    preparedDraft: content.preparedDraft ?? null,
    faqs: options,
    judgmentVersionsMatch: evaluationVersionsMatch(item, p),
    preparedDraftSource: content.preparedDraftSource,
    saved: row
      ? {
          label: row.label,
          expectedFaqId: row.expected_faq_id,
          draftQuality: row.draft_quality,
          evaluatedAt: row.evaluated_at,
          stale: row.source_key !== sourceKey,
          reviewSeconds: evaluationReviewSeconds(row.review_effort_json, sourceKey, row.revision),
          replyUsage: evaluationReplyUsage(row.review_effort_json, sourceKey, row.revision),
          replyUsageInvalid:
            row.source_key === sourceKey &&
            evaluationReplyUsageInvalid(row.review_effort_json, sourceKey, row.revision),
        }
      : null,
  }
  return { dto, p }
}

export function validateEvaluationInput(dto: InboxEvaluationDto, input: z.infer<typeof EvaluationInput>): void {
  if (input.sourceKey !== dto.sourceKey || input.expectedRevision !== dto.revision) fail('evaluation_stale', 409)
  const hasDraft = dto.preparedDraft === null ? null : !!dto.preparedDraft.trim()
  if (
    (hasDraft === null && input.draftQuality !== 'unknown') ||
    (hasDraft === false && input.draftQuality !== 'no_draft') ||
    (hasDraft === true && input.draftQuality === 'no_draft')
  )
    fail('evaluation_invalid', 400)
  if (
    input.label === 'faq_answerable'
      ? !dto.faqs.some(f => f.faqId === input.expectedFaqId)
      : input.expectedFaqId !== null
  )
    fail('evaluation_invalid', 400)
  if (input.draftQuality === 'correct' && input.label !== 'faq_answerable') fail('evaluation_invalid', 400)
  if (input.draftQuality === 'correct' && dto.preparedDraftSource === 'provisional') fail('evaluation_invalid', 400)
  if (input.replyUsage && ['unchanged', 'edited'].includes(input.replyUsage.use) && !hasDraft)
    fail('evaluation_invalid', 400)
}
export async function saveInboxEvaluation(
  env: ManagedEnv,
  auth: Auth,
  item: Inbox,
  input: z.infer<typeof EvaluationInput>,
): Promise<void> {
  requireRole(auth, ['owner'])
  if (item.tenant_id !== auth.tenantId) fail('inbox_not_found', 404)
  const { dto, p } = await evaluationSnapshot(env, item)
  validateEvaluationInput(dto, input)
  const previous = dto.saved && !dto.saved.stale ? dto.saved : null
  const replyUsage = input.replyUsage ?? previous?.replyUsage ?? null
  const reviewSeconds = input.reviewSeconds === undefined ? (previous?.reviewSeconds ?? null) : input.reviewSeconds
  const now = Date.now(),
    s = db(env)
  // A scalar guard yields NULL on a race, violating NOT NULL before either statement
  // can commit. A skipped INSERT SELECT would incorrectly commit the success audit.
  const guard = `SELECT i.id FROM inbox i WHERE i.tenant_id=? AND i.id=? AND i.connection_id=?
  AND i.content_cipher=? AND i.property_id IS ? AND i.decision_json IS ? AND i.expires_at>?
  AND COALESCE((SELECT revision FROM inbox_evaluations WHERE tenant_id=i.tenant_id AND inbox_id=i.id),0)=?
  AND EXISTS(SELECT 1 FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=i.tenant_id AND m.user_id=? AND m.role='owner' AND t.status='active')
  AND EXISTS(SELECT 1 FROM sessions s WHERE s.token_hash=? AND s.tenant_id=i.tenant_id AND s.user_id=? AND s.expires_at>?)
  AND (? IS NULL OR EXISTS(SELECT 1 FROM properties p WHERE p.tenant_id=i.tenant_id AND p.id=? AND p.config_revision=? AND p.facts_revision=? AND p.faq_revision=? AND p.facts_confirmed=?))`
  try {
    await s.batch([
      s
        .prepare(
          `INSERT INTO inbox_evaluations(tenant_id,connection_id,inbox_id,source_key,revision,property_id,config_revision,facts_revision,faq_revision,label,expected_faq_id,draft_quality,actor_id,evaluated_at)
    VALUES(?,?,(${guard}),?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET source_key=excluded.source_key,revision=excluded.revision,property_id=excluded.property_id,
     config_revision=excluded.config_revision,facts_revision=excluded.facts_revision,faq_revision=excluded.faq_revision,label=excluded.label,
     expected_faq_id=excluded.expected_faq_id,draft_quality=excluded.draft_quality,actor_id=excluded.actor_id,evaluated_at=excluded.evaluated_at`,
        )
        .bind(
          auth.tenantId,
          item.connection_id,
          auth.tenantId,
          item.id,
          item.connection_id,
          item.content_cipher,
          item.property_id,
          item.decision_json,
          now,
          input.expectedRevision,
          auth.userId,
          auth.sessionHash,
          auth.userId,
          now,
          p?.id ?? null,
          p?.id ?? null,
          p?.config_revision ?? null,
          p?.facts_revision ?? null,
          p?.faq_revision ?? null,
          p?.facts_confirmed ?? null,
          dto.sourceKey,
          dto.revision + 1,
          p?.id ?? null,
          p?.config_revision ?? null,
          p?.facts_revision ?? null,
          p?.faq_revision ?? null,
          input.label,
          input.expectedFaqId,
          input.draftQuality,
          auth.userId,
          now,
        ),
      auditStatement(env, {
        tenantId: auth.tenantId,
        connectionId: item.connection_id,
        inboxId: item.id,
        propertyId: p?.id,
        event: 'inbox_evaluated',
        actorId: auth.userId,
        faqRevision: p?.faq_revision,
        configRevision: p?.config_revision,
        factsRevision: p?.facts_revision,
        result: 'human_label',
        decision: {
          label: input.label,
          expectedFaqId: input.expectedFaqId,
          draftQuality: input.draftQuality,
          revision: dto.revision + 1,
          sourceKey: dto.sourceKey,
          reviewSeconds,
          ...(replyUsage
            ? { replyUsage: { use: replyUsage.use, reason: replyUsage.reason, airbnbReply: replyUsage.airbnbReply } }
            : {}),
          measurement: 'self_report',
        },
      }),
    ])
  } catch (error) {
    if (/NOT NULL constraint failed: inbox_evaluations.inbox_id/.test(String(error))) fail('evaluation_stale', 409)
    throw error
  }
}
