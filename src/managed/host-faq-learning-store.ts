import { db, faqs } from './db'
import { hash, seal } from './crypto'
import { faqNoticeAad, unchangedFaqEvidence, type FaqAnswerHistory } from './host-faq-evidence'
import {
  assessFaqLearning,
  HOST_FAQ_LEARNING_VERSION,
  HOST_FAQ_KIND_VERSION,
  HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX,
  type ExtractionCounts,
} from './host-faq-learning-model'
import { failureKind } from './jev'
import { privateNames, minimizeModelRequest } from './model-privacy'
import { structuredViews } from './notification-structure'
import { translateHostFaqAnswers } from './host-faq-translation'
import type { Content, Faq, Inbox, ManagedEnv, Property } from './types'

export type FaqLearningEntry = NonNullable<Content['hostLearning']>[number]
interface NaturalAssessment {
  claimed: string
  deadline: number
  retryAt: number | null
  trigger: 'intake' | 'retry'
}
type TranslationModel = Parameters<typeof translateHostFaqAnswers>[6]
export const withFaqLearning = (content: Content, entry: FaqLearningEntry): Content => ({
  ...content,
  hostLearning: [...(content.hostLearning ?? []).filter(x => x.inboxId !== entry.inboxId).slice(-4), entry],
})

export function faqPendingCandidates(entry: FaqLearningEntry | undefined) {
  return entry?.state === 'learned' ||
    (entry?.state === 'deferred' &&
      ['conditional_pending_approval', 'external_pending_approval', 'verification_pending_approval'].includes(
        entry.reason,
      ))
    ? (entry.candidates ?? [])
    : []
}

export async function faqLearningEntry(item: Inbox, content: Content, p: Property, history: FaqAnswerHistory) {
  const sourceKey = await hash(item.content_cipher!)
  const contextKey = await hash(
    JSON.stringify([HOST_FAQ_LEARNING_VERSION, history.replies, content.body, p.facts_revision]),
  )
  const previous = history.content.hostLearning?.find(
    x => x.inboxId === item.id && x.sourceKey === sourceKey && x.contextKey === contextKey,
  )
  const entry: FaqLearningEntry = {
    inboxId: item.id,
    sourceKey,
    contextKey,
    attempts: Math.min(3, (previous?.attempts ?? 0) + 1),
    state: 'processing',
    startedAt: Date.now(),
    faqIds: [],
    reason: 'assessing',
  }
  return { entry, previous }
}

export async function assessStoredFaq(
  env: ManagedEnv,
  p: Property,
  content: Content,
  history: FaqAnswerHistory,
  entry: FaqLearningEntry,
  fetchFn: typeof fetch,
  translate?: TranslationModel,
): Promise<{ done: FaqLearningEntry; additions: Faq[]; detail?: string; extraction?: ExtractionCounts }> {
  try {
    const current = await faqs(env, p)
    const names = [...privateNames(content, p.name), ...history.names]
    const guarded: typeof fetch = (input, init) =>
      fetchFn(input, typeof init?.body === 'string' ? { ...init, body: minimizeModelRequest(init.body, names) } : init)
    const learned = await assessFaqLearning(
      env,
      structuredViews(content.body, content.structure),
      history.replies,
      current,
      names,
      guarded,
      (answers, source, target) => translateHostFaqAnswers(env, p.tenant_id, answers, source, target, names, translate),
    )
    const isNew = (f: Faq) => !current.some(x => x.id === f.id || x.template === f.template)
    const newAnswers = learned.faqs.filter(isNew)
    const additions = current.length + newAnswers.length <= 200 ? newAnswers : []
    const conditional = (learned.pending ?? []).filter(isNew)
    const verification = (learned.verificationPending ?? []).filter(isNew)
    const pending = [
      ...conditional,
      ...verification.map(f => ({ ...f, id: HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX + f.id })),
    ].slice(0, 4)
    let reason: string = learned.reason
    if (additions.length) reason = 'new_standing_answer'
    else if (conditional.length)
      reason = reason === 'external_pending_approval' ? reason : 'conditional_pending_approval'
    else if (verification.length) reason = 'verification_pending_approval'
    else if (newAnswers.length) reason = 'faq_limit'
    else if (learned.faqs.length) reason = 'duplicate'
    const candidates =
      pending.length || additions.length || reason === 'special_arrangement' || reason === 'one_off'
        ? pending
        : (learned.candidates ?? []).slice(0, 4)
    return {
      done: {
        ...entry,
        state: additions.length ? 'learned' : 'deferred',
        faqIds: additions.map(f => f.id),
        reason,
        candidates: candidates.map(f => ({
          id: f.id,
          language: f.language,
          category: f.category,
          patterns: f.patterns,
          template: f.template,
          autoSendOk: false,
        })),
      },
      additions,
      detail: !additions.length && newAnswers.length ? 'faq_limit' : learned.detail,
      ...(learned.extraction ? { extraction: learned.extraction } : {}),
    }
  } catch (error) {
    return { done: { ...entry, state: 'failed', reason: failureKind(error) }, additions: [] }
  }
}

// An audit row with a fresh ID reserves the transaction only if all source and
// property revisions still match. Candidate storage and any publication share that reservation.
export async function saveFaqAssessment(
  env: ManagedEnv,
  p: Property,
  item: Inbox,
  history: FaqAnswerHistory,
  assessment: Awaited<ReturnType<typeof assessStoredFaq>>,
  actor: string,
  natural?: NaturalAssessment,
) {
  const { done, additions, detail, extraction } = assessment
  const d = db(env)
  const now = Date.now()
  const eventId = crypto.randomUUID()
  const nextFaq = p.faq_revision + Number(additions.length > 0)
  const nextConfig = p.config_revision + Number(additions.length > 0)
  const evidence = unchangedFaqEvidence(item, p.external_listing_id!, history, now, natural?.claimed)
  const latest = history.latest
  const reserved = 'EXISTS(SELECT 1 FROM audit_events WHERE tenant_id=? AND id=?)'
  const position = [p.tenant_id, eventId]
  const finalized = await seal(env, faqNoticeAad(latest), withFaqLearning(history.content, done))
  let stage = 'assessment'
  if (additions.length) stage = 'publication'
  else if (faqPendingCandidates(done).length) stage = 'approval'
  else if (detail === 'no_candidate' || detail === 'no_answer_span') stage = 'extraction'
  else if (detail && ['kind_uncertain', 'answer_incomplete', 'catalog_uncertain', 'privacy_uncertain'].includes(detail))
    stage = 'verification'
  const result = await d.batch([
    d
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,
      faq_revision,config_revision,facts_revision,decision_json,result,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ? AND ${evidence.sql} AND EXISTS(
        SELECT 1 FROM properties WHERE tenant_id=? AND id=? AND config_revision=? AND facts_revision=? AND faq_revision=?
          AND facts_confirmed=1 AND mode='draft_only')`,
      )
      .bind(
        eventId,
        p.tenant_id,
        p.id,
        latest.connection_id,
        item.id,
        additions.length ? 'host_faq_learned' : 'host_faq_learning_result',
        actor,
        nextFaq,
        nextConfig,
        p.facts_revision,
        JSON.stringify({
          version: HOST_FAQ_LEARNING_VERSION,
          kinds: HOST_FAQ_KIND_VERSION,
          sourceKey: done.sourceKey,
          contextKey: done.contextKey,
          reason: done.reason,
          ...(detail ? { detail } : {}),
          ...(extraction ? { extraction } : {}),
          ...(additions.length ? { faqIds: done.faqIds } : {}),
          candidates: done.candidates?.length ?? 0,
          pending: faqPendingCandidates(done).length,
          source: natural ? 'natural' : 'backfill',
          stage,
          ...(natural
            ? {
                trigger: natural.trigger,
                attempts: done.attempts,
                retryAt: natural.retryAt,
                retryUntil: natural.deadline,
              }
            : {}),
        }),
        additions.length ? 'published' : done.state,
        now,
        +(!natural || natural.deadline > now),
        ...evidence.args,
        p.tenant_id,
        p.id,
        p.config_revision,
        p.facts_revision,
        p.faq_revision,
      ),
    ...(additions.length
      ? [
          d
            .prepare(
              `INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,
        template,auto_send_ok,approved_by,created_at,translations_json)
        SELECT tenant_id,property_id,?,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at,translations_json
        FROM faq_versions WHERE tenant_id=? AND property_id=? AND revision=? AND ${reserved}`,
            )
            .bind(nextFaq, p.tenant_id, p.id, p.faq_revision, ...position),
          ...additions.map(f =>
            d
              .prepare(
                `INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,
        patterns_json,template,auto_send_ok,approved_by,created_at,translations_json)
        SELECT ?,?,?,?,?,?,?,?,0,?,?,NULL WHERE ${reserved}`,
              )
              .bind(
                p.tenant_id,
                p.id,
                nextFaq,
                f.id,
                f.language,
                f.category,
                JSON.stringify(f.patterns),
                f.template,
                actor,
                now,
                ...position,
              ),
          ),
          d
            .prepare(
              `INSERT INTO config_versions(tenant_id,property_id,revision,created_at) SELECT ?,?,?,? WHERE ${reserved}`,
            )
            .bind(p.tenant_id, p.id, nextConfig, now, ...position),
          d
            .prepare(
              `UPDATE properties SET faq_revision=?,config_revision=? WHERE tenant_id=? AND id=? AND ${reserved}`,
            )
            .bind(nextFaq, nextConfig, p.tenant_id, p.id, ...position),
        ]
      : []),
    d
      .prepare(`UPDATE airbnb_message_links SET content_cipher=? WHERE tenant_id=? AND id=? AND ${reserved}`)
      .bind(finalized, p.tenant_id, latest.id, ...position),
    ...(natural
      ? [
          natural.retryAt === null
            ? d
                .prepare(`DELETE FROM host_faq_learning_jobs WHERE notice_id=? AND ${reserved}`)
                .bind(latest.id, ...position)
            : d
                .prepare(`UPDATE host_faq_learning_jobs SET due_at=? WHERE notice_id=? AND ${reserved}`)
                .bind(natural.retryAt, latest.id, ...position),
        ]
      : []),
  ])
  return result[0].meta.changes === 1
}
