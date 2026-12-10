import { db, property, faqs } from './db'
import { open, inboxAad } from './crypto'
import { ContentSchema, FactsSchema, fail, type Inbox, type ManagedEnv } from './types'
import { deterministicBlock, renderApproved } from './safety'
import type { TemplateDraftOptionsDto } from './ui-contracts'

export async function templateDraftOptions(env: ManagedEnv, item: Inbox): Promise<TemplateDraftOptionsDto> {
  if (
    !['review', 'draft_only', 'auto_ready'].includes(item.status) ||
    !item.content_cipher ||
    item.expires_at <= Date.now()
  )
    fail('draft_state_locked', 409)
  if (!item.property_id) fail('property_confirmation_required', 409)
  const p = await property(env, item.tenant_id, item.property_id)
  if (
    p.config_revision !== item.config_revision ||
    p.facts_revision !== item.facts_revision ||
    p.faq_revision !== item.faq_revision
  )
    fail('version_changed', 409)
  if (!p.facts_confirmed || !p.faq_revision) fail('facts_unconfirmed', 409)
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  if (!content.authenticated || item.urgent || deterministicBlock(content.body)) fail('template_review_required', 409)
  const factsRow = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(item.tenant_id, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  if (!factsRow) fail('facts_unconfirmed', 409)
  const facts = FactsSchema.parse(
    await open(env, `facts:${item.tenant_id}:${p.id}:${p.facts_revision}`, factsRow.facts_cipher),
  )
  const templates = (await faqs(env, p)).flatMap(f => {
    const preview = renderApproved(f.template, facts)
    return preview && !deterministicBlock(preview)
      ? [{ faqId: f.id, language: f.language, label: f.patterns[0], preview }]
      : []
  })
  return {
    propertyId: p.id,
    configRevision: p.config_revision,
    factsRevision: p.facts_revision,
    faqRevision: p.faq_revision,
    templates,
    humanReviewRequired: true,
  }
}
