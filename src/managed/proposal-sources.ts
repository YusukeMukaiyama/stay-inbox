import { db, faqs } from './db'
import type { ProposalTopic } from './proposal-replies'
import { open } from './crypto'
import { FactsSchema, type ManagedEnv, type Property, type Content, type Faq, type Facts } from './types'
import { renderApproved } from './safety'
import { pendingReply } from './pending-reply'
import { originalLanguage, type DraftAssessment } from './draft-judgment'
import type { StructuredViews } from './notification-structure'
export function proposalSources(topics: readonly ProposalTopic[], language: 'ja' | 'en', version: Faq[], facts: Facts) {
  const ids = new Set<string>()
  if (topics.includes('waste_collection')) ids.add('garbage_overflow_' + language)
  if (topics.some(t => ['drifting_event', 'volleyball', 'art_gallery', 'cinema', 'botanical_garden'].includes(t)))
    ids.add('local_activity_options_' + language)
  return version
    .filter(f => ids.has(f.id) && f.language === language)
    .flatMap(f => {
      const answer = renderApproved(f.template, facts)
      return answer ? [{ id: f.id, answer }] : []
    })
}
// Select only topic-specific sources from this property's immutable FAQ version.
// undefined means new preparation; [] means rebuild an older source-free v2 reply.
export async function prepareProposal(
  env: ManagedEnv,
  p: Property,
  views: StructuredViews,
  reason: string,
  a: DraftAssessment | null,
  version: NonNullable<Content['pendingReply']>['version'] = 'pending-reply-v3',
  expectedSourceIds?: string[],
) {
  const base = pendingReply(views, reason, a, version)
  if (!base || version === 'pending-reply-v1' || expectedSourceIds?.length === 0 || !p.facts_confirmed) return base
  if (
    !base.metadata.topics.some(t =>
      ['waste_collection', 'drifting_event', 'volleyball', 'art_gallery', 'cinema', 'botanical_garden'].includes(t),
    )
  )
    return base
  const row = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(p.tenant_id, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  if (!row) return base
  const facts = FactsSchema.parse(
      await open(env, `facts:${p.tenant_id}:${p.id}:${p.facts_revision}`, row.facts_cipher),
    ),
    language = originalLanguage(views.guestText)
  if (language === 'other') return base
  const sources = proposalSources(base.metadata.topics, language, await faqs(env, p), facts)
  if (expectedSourceIds && sources.map(s => s.id).join('|') !== expectedSourceIds.join('|')) return null
  return sources.length ? pendingReply(views, reason, a, version, sources) : base
}
