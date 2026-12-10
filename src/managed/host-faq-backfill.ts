// Operator backfill using the same reply evidence, candidate storage and publication as new mail.
import { db, property, quota } from './db'
import { open, inboxAad } from './crypto'
import { airbnbConversation } from './host-reply-matching'
import { faqAnswerHistory } from './host-faq-evidence'
import { assessStoredFaq, faqLearningEntry, faqPendingCandidates, saveFaqAssessment } from './host-faq-learning-store'
import { predictionModel } from './reference-context'
import { ContentSchema, draftOnlyGuarded, type Inbox, type ManagedEnv } from './types'

export const HOST_FAQ_BACKFILL_ACTOR = 'system:host-faq-backfill'
// Its own daily budgets, so a backfill never uses up the day's natural learning or reference replies.
export const HOST_FAQ_BACKFILL_DAILY = 60
const TRANSLATION_METRIC = 'host_faq_backfill_translation'

export interface BackfillResult {
  inboxId: string
  result: 'published' | 'deferred' | 'skipped' | 'failed'
  reason: string
  detail?: string
  extraction?: Partial<Record<string, number>>
  faqIds: string[]
  pending: number
}
export async function backfillHostFaq(
  env: ManagedEnv,
  tenantId: string,
  inboxId: string,
  fetchFn: typeof fetch,
): Promise<BackfillResult> {
  const out = (result: BackfillResult['result'], reason: string, extra: Partial<BackfillResult> = {}) => ({
    inboxId,
    result,
    reason,
    faqIds: [],
    pending: 0,
    ...extra,
  })
  if (!draftOnlyGuarded(env) || env.KEY_ROTATION_ENABLED === 'true') return out('skipped', 'send_guard')
  const now = Date.now()
  const item = await db(env)
    .prepare(
      `SELECT * FROM inbox WHERE tenant_id=? AND id=? AND urgent=0 AND property_id IS NOT NULL AND content_cipher IS NOT NULL
      AND status IN ('review','draft_only','closed') AND expires_at>?`,
    )
    .bind(tenantId, inboxId, now)
    .first<Inbox>()
  if (!item?.property_id || !item.content_cipher || item.reason === 'no_request_detected')
    return out('skipped', 'not_a_question')
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  if (content.faqResolution?.kind === 'faq') return out('skipped', 'already_answered')
  const p = await property(env, tenantId, item.property_id)
  const conversation = await airbnbConversation(content)
  if (
    !conversation ||
    p.mode !== 'draft_only' ||
    !p.facts_confirmed ||
    p.facts_revision !== item.facts_revision ||
    p.external_listing_id !== content.listingId
  )
    return out('skipped', 'property_changed')
  const history = await faqAnswerHistory(env, item, conversation)
  if (!history) return out('skipped', 'no_reply_within_a_day')
  const { entry, previous } = await faqLearningEntry(item, content, p, history)
  const pending = faqPendingCandidates(previous).length
  if (previous?.state === 'learned') return out('deferred', 'duplicate', { pending })
  if (previous?.state === 'deferred' && pending) return out('deferred', previous.reason, { pending })
  if (previous?.state === 'processing' && previous.startedAt + 120000 > now)
    return out('skipped', 'assessment_in_progress')
  if (!(await quota(env, tenantId, 'host_faq_backfill', HOST_FAQ_BACKFILL_DAILY))) return out('skipped', 'quota')
  const translate = predictionModel(env, tenantId, TRANSLATION_METRIC, HOST_FAQ_BACKFILL_DAILY)
  const assessment = await assessStoredFaq(env, p, content, history, entry, fetchFn, translate)
  if (!(await saveFaqAssessment(env, p, item, history, assessment, HOST_FAQ_BACKFILL_ACTOR)))
    return out('skipped', 'source_or_version_changed')
  const { done, detail, extraction } = assessment
  return out(done.state === 'learned' ? 'published' : done.state === 'failed' ? 'failed' : 'deferred', done.reason, {
    ...(detail ? { detail } : {}),
    ...(extraction ? { extraction } : {}),
    faqIds: done.faqIds,
    pending: faqPendingCandidates(done).length,
  })
}
