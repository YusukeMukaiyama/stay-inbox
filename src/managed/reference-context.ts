import { guestLanguage, guestReplyLanguage } from './faq-translations'
import { confirmedEnglish, storedSemanticFaq } from './semantic-faq'
import { runtimeScope } from './beta-mailbox'
import { liveScopeKey, type LiveScope } from './live-review'
import { referenceRepliesEnabled } from './guest-line-policy'
import { audit, db, faqs, property, quota, connection, inbox } from './db'
import { hash, open, inboxAad, seal } from './crypto'
import { ContentSchema, FactsSchema, type Content, type Inbox, type ManagedEnv } from './types'
import { airbnbConversation } from './host-reply-matching'
import { hostNotificationText, structuredViews } from './notification-structure'
import { minimizeModelText, privateNames } from './model-privacy'
import { renderApproved } from './safety'
import { DRAFT_MODEL } from './drafts'
import { retainLineLanguageForReference } from './line-language'
import {
  type PredictionInputValue,
  type PredictionModel,
  type PredictionDiagnostic,
  type PredictionTiming,
  generateReferenceDraft,
  reviewReferenceDraft,
  PREDICTION_PROMPT_VERSION,
  predictionRequest,
  PredictionDraft,
} from './reference-prediction'

interface Link {
  id: string
  tenant_id: string
  connection_id: string
  inbox_id: string | null
  conversation_hash: string | null
  listing_id: string | null
  speaker: string
  sent_at: number
  received_at: number
  content_cipher: string | null
}
function words(text: string) {
  const normal = text.normalize('NFKC').toLowerCase()
  return new Set([
    ...(normal.match(/[a-z]{3,}/g) ?? []),
    ...[...normal.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu)].flatMap(m =>
      Array.from({ length: m[0].length - 1 }, (_, i) => m[0].slice(i, i + 2)),
    ),
  ])
}
export function rankReferenceSources(
  query: string,
  candidates: { kind: 'current_rule' | 'past_answer'; text: string }[],
) {
  const q = words(query)
  return candidates
    .map((s, i) => ({ ...s, i, score: [...words(s.text)].filter(w => q.has(w)).length }))
    .sort(
      (a, b) =>
        (a.kind === 'current_rule' ? 0 : 1) - (b.kind === 'current_rule' ? 0 : 1) || b.score - a.score || a.i - b.i,
    )
}

export function boundReferenceInput(raw: PredictionInputValue): PredictionInputValue {
  const input = { ...raw, previousTurns: [...raw.previousTurns], sources: [...raw.sources] }
  const request = predictionRequest('generate', input, PredictionDraft)
  const fits = () =>
    new TextEncoder().encode(JSON.stringify(input)).length <= 8500 &&
    new TextEncoder().encode(JSON.stringify(request)).length <= request.maxInputBytes
  // Keep the current request intact. Drop optional historical answers before current rules.
  while (!fits() && input.sources.length) {
    const past = input.sources.map(s => s.kind).lastIndexOf('past_answer')
    input.sources.splice(past >= 0 ? past : input.sources.length - 1, 1)
  }
  while (!fits() && input.previousTurns.length) input.previousTurns.shift()
  return input
}

export function referenceLanguageNeedsReview(item: Inbox, content: Content, guestText: string) {
  const { basis } = guestLanguage(guestText)
  if (basis === 'script') return false
  if (basis === 'unknown') return true
  return !(content.faqResolution?.languageConfirmed ?? confirmedEnglish(storedSemanticFaq(item.decision_json)))
}

// Retained, authenticated records from this tenant/property only. No Gmail fetch,
// no corpus resurrection and no future host answer is used as an input.
export async function referenceContext(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  cutoff: number | null,
  legacy = false,
) {
  if (!item.property_id) throw Error('reference_unavailable')
  const p = await property(env, item.tenant_id, item.property_id)
  if (
    !p.facts_confirmed ||
    p.mode !== 'draft_only' ||
    p.config_revision !== item.config_revision ||
    p.facts_revision !== item.facts_revision ||
    p.faq_revision !== item.faq_revision
  )
    throw Error('reference_changed')
  const views = structuredViews(content.body, content.structure)
  if (!content.authenticated || !views.verified || !views.automationReady) throw Error('reference_unavailable')
  const names = privateNames(content, p.name)
  const previousTurns: PredictionInputValue['previousTurns'] = []
  const candidates: { kind: 'current_rule' | 'past_answer'; text: string }[] = []
  const factsRow = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(p.tenant_id, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  if (!factsRow) throw Error('reference_changed')
  const facts = FactsSchema.parse(
    await open(env, `facts:${p.tenant_id}:${p.id}:${p.facts_revision}`, factsRow.facts_cipher),
  )
  // Secrets/private identifiers are neither prediction material nor LINE content.
  const publicFacts = Object.fromEntries(
    Object.entries(facts).filter(
      ([key]) => !/password|passcode|pin|secret|ssid|address|url|phone|email|contact|key|code/i.test(key),
    ),
  )
  for (const f of await faqs(env, p)) {
    if (
      /\{\{[^}]+(?:password|passcode|pin|secret|ssid|address|url|phone|email|contact|key|code)[^}]*\}\}/i.test(
        f.template,
      )
    )
      continue
    const answer = renderApproved(f.template, publicFacts)
    if (answer)
      candidates.push({ kind: 'current_rule', text: minimizeModelText(f.patterns.join(' / ') + '\n' + answer, names) })
  }
  if (Object.keys(publicFacts).length)
    candidates.unshift({ kind: 'current_rule', text: minimizeModelText(JSON.stringify(publicFacts), names) })
  const conversation = await airbnbConversation(content)
  if (conversation) {
    const newer = await db(env)
      .prepare(
        `SELECT 1 FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=? AND message_id<>? AND expires_at>?
      AND ((? IS NOT NULL AND sent_at>?) OR ((? IS NULL OR sent_at IS NULL) AND received_at>?)) LIMIT 1`,
      )
      .bind(item.tenant_id, conversation, item.message_id, Date.now(), cutoff, cutoff, cutoff, content.internalDate)
      .first()
    if (newer) throw Error('reference_changed')
  }
  if (cutoff !== null) {
    const rows = await db(env)
      .prepare(
        `SELECT h.* FROM airbnb_message_links h JOIN properties p ON p.tenant_id=h.tenant_id AND p.external_listing_id=h.listing_id
      JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
      WHERE h.tenant_id=? AND p.id=? AND c.status='active' AND h.expires_at>?
      AND h.sent_at<? AND h.received_at<=? AND h.speaker IN ('host','guest') ORDER BY h.sent_at DESC,h.id DESC LIMIT 40`,
      )
      .bind(item.tenant_id, p.id, Date.now(), cutoff, content.internalDate)
      .all<Link>()
    // The property-wide sample supplies historical examples. It must not crowd out the actual conversation.
    const history = legacy
      ? rows.results.filter(r => r.conversation_hash === conversation).slice(0, 8)
      : conversation
        ? (
            await db(env)
              .prepare(
                `SELECT h.* FROM airbnb_message_links h JOIN properties p ON p.tenant_id=h.tenant_id AND p.external_listing_id=h.listing_id
              JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id
              WHERE h.tenant_id=? AND p.id=? AND h.conversation_hash=? AND c.status='active' AND h.expires_at>?
              AND h.sent_at<? AND h.received_at<=? AND h.speaker IN ('host','guest')
              ORDER BY h.sent_at DESC,h.id DESC LIMIT 40`,
              )
              .bind(item.tenant_id, p.id, conversation, Date.now(), cutoff, content.internalDate)
              .all<Link>()
          ).results
        : []
    const seen = new Set<string>()
    for (const r of history) {
      try {
        if (r.speaker === 'host' && r.content_cipher) {
          const c = ContentSchema.parse(
            await open(env, `airbnb-message:${r.tenant_id}:${r.connection_id}:${r.id}`, r.content_cipher),
          )
          const text = hostNotificationText(c)
          if (!text) continue
          const identity = JSON.stringify(['host', r.sent_at, text])
          if (!legacy && seen.has(identity)) continue
          seen.add(identity)
          previousTurns.push({ id: '', role: 'host', text: minimizeModelText(text, privateNames(c, p.name)) })
        } else if (r.inbox_id) {
          if (!legacy && seen.has(r.inbox_id)) continue
          const old = await db(env)
            .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=? AND property_id=? AND expires_at>?')
            .bind(item.tenant_id, r.inbox_id, p.id, Date.now())
            .first<Inbox>()
          if (!old?.content_cipher) continue
          const c = ContentSchema.parse(await open(env, inboxAad(old), old.content_cipher)),
            v = structuredViews(c.body, c.structure)
          if (!v.verified || !v.automationReady || !c.authenticated) continue
          seen.add(r.inbox_id)
          previousTurns.push({ id: '', role: 'guest', text: minimizeModelText(v.guestText, privateNames(c, p.name)) })
        }
        if (previousTurns.length === 8) break
      } catch {
        /* unreadable context is omitted, never converted to a fact */
      }
    }
    previousTurns.reverse()
    for (const [i, turn] of previousTurns.entries()) turn.id = 't' + (i + 1)
    for (const r of rows.results
      .filter(r => r.speaker === 'host' && r.conversation_hash !== conversation)
      .slice(0, 10)) {
      if (!r.content_cipher) continue
      try {
        const c = ContentSchema.parse(
            await open(env, `airbnb-message:${r.tenant_id}:${r.connection_id}:${r.id}`, r.content_cipher),
          ),
          text = hostNotificationText(c)
        if (!text) continue
        const guest = rows.results.find(
          g => g.speaker === 'guest' && g.conversation_hash === r.conversation_hash && g.sent_at < r.sent_at,
        )
        let question = ''
        if (guest?.inbox_id) {
          const old = await db(env)
            .prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=? AND property_id=? AND expires_at>?')
            .bind(item.tenant_id, guest.inbox_id, p.id, Date.now())
            .first<Inbox>()
          if (old?.content_cipher) {
            const gc = ContentSchema.parse(await open(env, inboxAad(old), old.content_cipher)),
              gv = structuredViews(gc.body, gc.structure)
            if (gc.authenticated && gv.verified && gv.automationReady)
              question = minimizeModelText(gv.guestText, privateNames(gc, p.name))
          }
        }
        candidates.push({
          kind: 'past_answer',
          text:
            (question ? '過去の質問: ' + question + '\n' : '過去の質問は取得できていません。\n') +
            '過去のホスト回答（今回の許可ではありません）: ' +
            minimizeModelText(text, privateNames(c, p.name)),
        })
      } catch {
        /* no inferred answer from an unreadable record */
      }
    }
  }
  const input = boundReferenceInput({
    language:
      !legacy && referenceLanguageNeedsReview(item, content, views.guestText)
        ? 'ja'
        : (content.faqResolution?.replyLanguage ?? guestReplyLanguage(views.guestText) ?? 'ja'),
    latestGuestMessage: minimizeModelText(views.guestText, names),
    previousTurns,
    sources: (() => {
      const ranked = rankReferenceSources(views.guestText + '\n' + views.translationText, candidates).filter(
        s => s.text.length <= 2000,
      )
      const rules = ranked.filter(s => s.kind === 'current_rule').slice(0, 6),
        past = ranked.filter(s => s.kind === 'past_answer').slice(0, 6)
      return Array.from({ length: 6 }, (_, i) => [rules[i], past[i]])
        .flat()
        .filter(s => !!s)
        .map((s, i) => ({ id: 's' + (i + 1), kind: s.kind, text: s.text }))
    })(),
  })
  const contextKey = await hash(
    JSON.stringify([
      PREDICTION_PROMPT_VERSION,
      item.tenant_id,
      item.id,
      item.reason,
      item.decision_json,
      p.id,
      p.config_revision,
      p.facts_revision,
      p.faq_revision,
      cutoff,
      input,
    ]),
  )
  return { input, contextKey }
}

// Keep previously saved plans usable only when their exact original context still validates.
export async function matchesReferenceContext(env: ManagedEnv, item: Inbox, content: Content) {
  const record = content.predictionReference
  if (!record) return false
  const current = await referenceContext(env, item, content, record.sourceCutoffAt)
  if (current.contextKey === record.contextKey) return true
  return (await referenceContext(env, item, content, record.sourceCutoffAt, true)).contextKey === record.contextKey
}

// metric/limit: the daily budget the calls count against. Reference replies and their translations share
// draft_calls; an operator backfill counts its own, so it cannot use up the day's replies.
export function predictionModel(env: ManagedEnv, tenant: string, metric = 'draft_calls', limit = 30): PredictionModel {
  return async request => {
    if (!env.AI || !referenceRepliesEnabled(env)) throw Error('provider_failed')
    if (!(await quota(env, tenant, metric, limit))) throw Error('quota_exhausted')
    request.signal.throwIfAborted()
    const response = await env.AI.run(
      DRAFT_MODEL,
      {
        messages: [
          { role: 'system', content: request.instructions },
          { role: 'user', content: JSON.stringify(request.payload) },
        ],
        max_completion_tokens: request.maxOutputTokens,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'reference_' + request.stage, strict: true, schema: request.jsonSchema },
        },
        store: false,
      },
      { signal: request.signal },
    )
    const choice = response.choices[0],
      text = choice?.message.content
    if (typeof text !== 'string') throw Error('provider_failed')
    return { text, finishReason: choice.finish_reason ?? null }
  }
}

function predictionIsCurrent(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  cutoff: number | null,
  scope: LiveScope,
  contextKey: string,
) {
  return async () => {
    if (!referenceRepliesEnabled(env) || env.KEY_ROTATION_ENABLED === 'true') return false
    const c = await connection(env, item.connection_id, item.tenant_id)
    const current = await runtimeScope(env, c)
    if (
      c.status !== 'active' ||
      !current ||
      current.beta.paused ||
      Date.now() < current.after * 1000 ||
      Date.now() >= current.before * 1000 ||
      (await liveScopeKey(current)) !== (await liveScopeKey(scope))
    )
      return false
    try {
      return (await referenceContext(env, item, content, cutoff)).contextKey === contextKey
    } catch (error) {
      if (error instanceof Error && error.message === 'reference_changed') return false
      throw error
    }
  }
}

export async function preparePredictionDraft(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
  cutoff: number | null,
  scope: LiveScope,
  onFailure: (diagnostic: PredictionDiagnostic) => void,
  onTiming: (timing: PredictionTiming) => void,
) {
  const start = await referenceContext(env, item, content, cutoff)
  const { record, draft } = await generateReferenceDraft(
    start.input,
    start.contextKey,
    predictionModel(env, item.tenant_id),
    {
      onFailure,
      onTiming,
      isCurrent: predictionIsCurrent(env, item, content, cutoff, scope, start.contextKey),
    },
  )
  return {
    record: { ...record, sourceCutoffAt: cutoff },
    draft,
    context: {
      previousGuestTurns: start.input.previousTurns.filter(turn => turn.role === 'guest').length,
      previousHostTurns: start.input.previousTurns.filter(turn => turn.role === 'host').length,
      approvedRules: start.input.sources.filter(source => source.kind === 'current_rule').length,
    },
  }
}

const REFERENCE_REVIEW_TIMEOUT_MS = 45000

export async function finishPredictionReview(env: ManagedEnv, saved: Inbox, scope: LiveScope) {
  const startedAt = Date.now()
  const item = await inbox(env, saved.tenant_id, saved.id)
  const originalCipher = item.content_cipher
  if (!originalCipher || originalCipher !== saved.content_cipher || item.status !== 'review') return
  const content = ContentSchema.parse(await open(env, inboxAad(item), originalCipher))
  const { predictionReference: generated, referenceDraft: draft } = content
  if (!generated || !draft || generated.status !== 'checks_only' || generated.plan || generated.failure) return

  const d = db(env)
  const event = await d
    .prepare('SELECT not_before,expires_at FROM notification_events WHERE tenant_id=? AND id=?')
    .bind(item.tenant_id, item.id)
    .first<{ not_before: number; expires_at: number }>()
  const deliveryDeadline = Math.min(
    event?.not_before ?? Infinity,
    event?.expires_at ?? item.expires_at,
    scope.before * 1000,
  )
  const deadline = Math.min(startedAt + REFERENCE_REVIEW_TIMEOUT_MS, deliveryDeadline)
  let diagnostic: PredictionDiagnostic | undefined
  const timings: PredictionTiming[] = []
  let outcome = 'stale_context'
  try {
    const cutoff = generated.sourceCutoffAt
    const input = await referenceContext(env, item, content, cutoff)
    if (input.contextKey !== generated.contextKey) return
    const isCurrent = predictionIsCurrent(env, item, content, cutoff, scope, generated.contextKey)
    const reference = await reviewReferenceDraft(
      input.input,
      draft,
      generated,
      predictionModel(env, item.tenant_id),
      {
        timeoutMs: REFERENCE_REVIEW_TIMEOUT_MS,
        isCurrent,
        onFailure: failure => {
          diagnostic = failure
        },
        onTiming: timing => timings.push(timing),
      },
      deadline,
    )
    outcome = reference.status === 'candidate' ? 'ready' : (reference.failure ?? 'unavailable')
    if (outcome === 'stale_context') return
    const reviewedContent = { ...content, referenceDraft: undefined, predictionReference: reference }
    reviewedContent.lineLanguage = await retainLineLanguageForReference(content, reviewedContent)
    const contentCipher = await seal(env, inboxAad(item), reviewedContent)
    const [oldHash, newHash] = await Promise.all([hash(originalCipher), hash(contentCipher)])
    const now = Date.now()
    // Translation timeouts can still leave a verified Japanese draft. The delivery deadline
    // bounds publication even if the provider responds just as the notification becomes due.
    if (reference.status === 'candidate' && now >= deliveryDeadline) {
      outcome = 'deadline_elapsed'
      return
    }
    const [savedReview] = await d.batch([
      d
        .prepare(
          `UPDATE inbox SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=? AND status='review' AND expires_at>?
        AND EXISTS(SELECT 1 FROM properties p WHERE p.tenant_id=inbox.tenant_id AND p.id=inbox.property_id
        AND p.mode='draft_only' AND p.config_revision=inbox.config_revision AND p.facts_revision=inbox.facts_revision AND p.faq_revision=inbox.faq_revision)
        AND NOT EXISTS(SELECT 1 FROM notification_events e WHERE e.id=inbox.id
        AND (e.not_before<=? OR e.expires_at<=? OR e.source_hash<>?))
        AND NOT EXISTS(SELECT 1 FROM notification_deliveries nd WHERE nd.event_id=inbox.id AND nd.batch_id IS NOT NULL)`,
        )
        .bind(contentCipher, item.tenant_id, item.id, originalCipher, now, now, now, oldHash),
      // The notification worker rebuilds the card from the current inbox at delivery. Keep its
      // content fence in the same D1 transaction as the update to the encrypted inquiry.
      d
        .prepare(
          `UPDATE notification_events SET source_hash=? WHERE tenant_id=? AND id=? AND source_hash=?
        AND EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=?)`,
        )
        .bind(newHash, item.tenant_id, item.id, oldHash, item.tenant_id, item.id, contentCipher),
    ])
    if (!savedReview.meta.changes && outcome === 'ready') outcome = 'not_published'
  } catch (error) {
    outcome = error instanceof Error && error.message === 'reference_changed' ? 'stale_context' : 'unavailable'
  } finally {
    await audit(env, {
      tenantId: item.tenant_id,
      connectionId: item.connection_id,
      inboxId: item.id,
      propertyId: item.property_id,
      event: 'reference_review_result',
      actorId: 'system:reference-review',
      result: outcome,
      decision: {
        ...(diagnostic ? { referenceDiagnostic: diagnostic } : {}),
        elapsedMs: Math.max(0, Date.now() - startedAt),
        timings,
      },
    })
  }
}
