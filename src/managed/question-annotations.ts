import { z } from 'zod'
import { db } from './db'
import { hash, open, seal } from './crypto'
import { notificationDelivery } from './notification-policy'
import { SemanticFaqAssessmentSchema } from './semantic-faq'
import { reasonsKey, verifiedReasons, type ReasonKind } from './question-analysis'
import { structuredViews } from './notification-structure'
import type { Content, Inbox, ManagedEnv } from './types'

export const QUESTION_ANNOTATION_VERSION = 'question-annotation-v1' as const
export const QuestionAnnotationSchema = z
  .object({
    version: z.literal(QUESTION_ANNOTATION_VERSION),
    contextKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    decisionKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    source: z.enum(['legacy_verified_faq_absence', 'legacy_system_failure']),
    kind: z.enum(['faq_missing', 'uncertain']),
  })
  .strict()
  .refine(a => (a.kind === 'faq_missing') === (a.source === 'legacy_verified_faq_absence'))
export type QuestionAnnotation = z.infer<typeof QuestionAnnotationSchema>
export const annotationAad = (item: Pick<Inbox, 'tenant_id' | 'connection_id' | 'id'>) =>
  `question-annotation:${item.tenant_id}:${item.connection_id}:${item.id}`
const decisionKey = (item: Inbox) => hash(JSON.stringify([item.reason, item.decision_json, item.status, item.urgent]))

// This consumes old, validated evidence. It does not manufacture model probabilities or regenerate a reply.
export async function legacyQuestionAnnotation(
  item: Inbox,
  content: Content,
  catalogIds: string[],
): Promise<QuestionAnnotation | null> {
  if (
    !item.content_cipher ||
    item.urgent ||
    !['review', 'draft_only'].includes(item.status) ||
    item.reason === 'no_request_detected' ||
    content.questionReasons ||
    content.draft.trim()
  )
    return null
  const views = structuredViews(content.body, content.structure)
  if (!content.authenticated || !views.verified || !views.automationReady) return null
  let source: QuestionAnnotation['source']
  if (['jev_unavailable', 'ai_quota_exhausted'].includes(item.reason) && !content.faqResolution) {
    source = 'legacy_system_failure'
  } else {
    if (notificationDelivery(item, content, false) !== 'missing_faq') return null
    const a = SemanticFaqAssessmentSchema.parse(JSON.parse(item.decision_json!))
    if (
      a.answers.request_scope.choice !== 'information' ||
      [...a.catalogIds].sort().join('|') !== [...catalogIds].sort().join('|')
    )
      return null
    source = 'legacy_verified_faq_absence'
  }
  return {
    version: QUESTION_ANNOTATION_VERSION,
    contextKey: await reasonsKey(views, content.draft, item),
    decisionKey: await decisionKey(item),
    source,
    kind: source === 'legacy_verified_faq_absence' ? 'faq_missing' : 'uncertain',
  }
}

export async function storedQuestionAnnotationKind(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
): Promise<ReasonKind | null> {
  if (
    !item.content_cipher ||
    item.urgent ||
    item.reason === 'no_request_detected' ||
    (await verifiedReasons(item, content))
  )
    return null
  const row = await db(env)
    .prepare(
      `SELECT a.source_hash,a.payload_cipher FROM inbox_question_annotations a JOIN inbox i ON i.tenant_id=a.tenant_id AND i.id=a.inbox_id
     JOIN properties p ON p.tenant_id=i.tenant_id AND p.id=i.property_id
     WHERE a.tenant_id=? AND a.connection_id=? AND a.inbox_id=? AND i.content_cipher=? AND i.expires_at>?
     AND p.facts_confirmed=1 AND p.config_revision=i.config_revision AND p.facts_revision=i.facts_revision AND p.faq_revision=i.faq_revision`,
    )
    .bind(item.tenant_id, item.connection_id, item.id, item.content_cipher, Date.now())
    .first<{ source_hash: string; payload_cipher: string }>()
  if (!row || row.source_hash !== (await hash(item.content_cipher))) return null
  try {
    const a = QuestionAnnotationSchema.parse(await open(env, annotationAad(item), row.payload_cipher))
    if (a.decisionKey !== (await decisionKey(item))) return null
    if (a.contextKey !== (await reasonsKey(structuredViews(content.body, content.structure), content.draft, item)))
      return null
    return a.kind
  } catch {
    return null
  }
}

// Returns a CAS insert/update only. Its caller can review it before execution; no queue, alarm or send is involved.
export async function questionAnnotationStatement(env: ManagedEnv, item: Inbox, annotation: QuestionAnnotation) {
  const payload = await seal(env, annotationAad(item), QuestionAnnotationSchema.parse(annotation))
  const command = questionAnnotationCommand(item, await hash(item.content_cipher!), payload, Date.now())
  return db(env)
    .prepare(command.sql)
    .bind(...command.values)
}
export function questionAnnotationCommand(item: Inbox, sourceHash: string, payload: string, now: number) {
  return {
    sql: `INSERT INTO inbox_question_annotations(tenant_id,connection_id,inbox_id,source_hash,payload_cipher,created_at)
     SELECT i.tenant_id,i.connection_id,i.id,?,?,? FROM inbox i JOIN properties p ON p.tenant_id=i.tenant_id AND p.id=i.property_id
     WHERE i.tenant_id=? AND i.connection_id=? AND i.id=? AND i.content_cipher=? AND i.reason=? AND i.decision_json IS ? AND i.status IN ('review','draft_only') AND i.urgent=0 AND i.expires_at>?
     AND p.facts_confirmed=1 AND p.config_revision=i.config_revision AND p.facts_revision=i.facts_revision AND p.faq_revision=i.faq_revision
     ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET source_hash=excluded.source_hash,payload_cipher=excluded.payload_cipher,created_at=excluded.created_at`,
    values: [
      sourceHash,
      payload,
      now,
      item.tenant_id,
      item.connection_id,
      item.id,
      item.content_cipher!,
      item.reason,
      item.decision_json,
      now,
    ],
  }
}
