import { db, property } from './db'
import { open, inboxAad } from './crypto'
import { ContentSchema, type Inbox, type ManagedEnv } from './types'
import { structuredViews } from './notification-structure'
import type { ConversationContextDto } from './ui-contracts'
import { airbnbConversation } from './host-reply-matching'

// Saved records are context for a person, never evidence that a draft was sent.
// No Gmail retrieval, model call, reclassification or automatic draft reuse.
export async function conversationContext(env: ManagedEnv, item: Inbox): Promise<ConversationContextDto> {
  const empty: ConversationContextDto = { entries: [], truncated: false, unreadable: 0 }
  if (!item.content_cipher) return empty
  const current = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher))
  const currentProperty = item.property_id ? await property(env, item.tenant_id, item.property_id) : null
  const conversation =
    currentProperty?.external_listing_id === current.listingId ? await airbnbConversation(current) : null
  const rows = await db(env)
    .prepare(
      `SELECT * FROM inbox WHERE tenant_id=? AND property_id IS ? AND id<>? AND expires_at>?
  AND ((connection_id=? AND thread_id=?) OR (? IS NOT NULL AND id IN
    (SELECT inbox_id FROM airbnb_message_links WHERE tenant_id=? AND conversation_hash=? AND expires_at>?)))
  ORDER BY created_at DESC,id DESC LIMIT 31`,
    )
    .bind(
      item.tenant_id,
      item.property_id,
      item.id,
      Date.now(),
      item.connection_id,
      item.thread_id,
      conversation,
      item.tenant_id,
      conversation,
      Date.now(),
    )
    .all<Inbox>()
  const eligible: ConversationContextDto['entries'] = []
  const newer: NonNullable<ConversationContextDto['newer']> = []
  let unreadable = 0
  for (const previous of rows.results.slice(0, 30)) {
    if (!previous.content_cipher) {
      unreadable++
      continue
    }
    try {
      const content = ContentSchema.parse(await open(env, inboxAad(previous), previous.content_cipher))
      if (conversation && (await airbnbConversation(content)) !== conversation) continue
      if (content.internalDate > current.internalDate) {
        newer.push({ id: previous.id, receivedAt: content.internalDate, status: previous.status })
        continue
      }
      if (content.internalDate === current.internalDate) continue
      const views = structuredViews(content.body, content.structure),
        verified = views.verified && views.automationReady
      eligible.push({
        id: previous.id,
        receivedAt: content.internalDate,
        status: previous.status,
        text: verified ? views.guestText : content.body,
        textSource: verified ? 'guest' : 'notification',
        translation: verified ? views.translationText : '',
        savedDraft: content.draft,
        propertyVersionsMatch:
          !!currentProperty &&
          !!currentProperty.facts_confirmed &&
          previous.config_revision === currentProperty.config_revision &&
          previous.facts_revision === currentProperty.facts_revision &&
          previous.faq_revision === currentProperty.faq_revision,
      })
    } catch {
      unreadable++
    }
  }
  eligible.sort((a, b) => b.receivedAt - a.receivedAt || b.id.localeCompare(a.id))
  newer.sort((a, b) => b.receivedAt - a.receivedAt || b.id.localeCompare(a.id))
  return {
    entries: eligible.slice(0, 3),
    ...(newer.length ? { newer: newer.slice(0, 3) } : {}),
    truncated: rows.results.length > 30 || eligible.length > 3 || newer.length > 3,
    unreadable,
  }
}
