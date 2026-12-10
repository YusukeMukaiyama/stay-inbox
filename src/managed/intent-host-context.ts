import { db } from './db'
import { open } from './crypto'
import { airbnbConversation } from './host-reply-matching'
import { minimizeModelText, privateNames } from './model-privacy'
import { hostNotificationText } from './notification-structure'
import { ContentSchema, type Content, type ManagedEnv } from './types'

// How far back the host's previous message may be and still explain a short reply.
const CONTEXT_WINDOW_MS = 7 * 86400000

// The host's most recent message of the same Airbnb conversation that was sent before this guest message.
// Read-only: saved records only, no Gmail retrieval. Names and the property name are removed here, numbers, links
// and contacts when the model request is built. Nothing is returned unless the conversation is verified.
export async function previousHostMessage(
  env: ManagedEnv,
  tenant: string,
  content: Content,
  propertyName?: string,
): Promise<string | null> {
  const conversation = await airbnbConversation(content)
  if (!conversation || !(content.internalDate > 0)) return null
  const rows = await db(env)
    .prepare(
      `SELECT l.id,l.tenant_id,l.connection_id,l.content_cipher FROM airbnb_message_links l
       JOIN connections c ON c.tenant_id=l.tenant_id AND c.id=l.connection_id
       WHERE l.tenant_id=? AND l.conversation_hash=? AND l.speaker='host' AND l.sent_at<? AND l.sent_at>?
         AND l.expires_at>? AND l.content_cipher IS NOT NULL AND c.status='active'
       ORDER BY l.sent_at DESC,l.id DESC LIMIT 1`,
    )
    .bind(tenant, conversation, content.internalDate, content.internalDate - CONTEXT_WINDOW_MS, Date.now())
    .all<{ id: string; tenant_id: string; connection_id: string; content_cipher: string }>()
  // Only the very latest host message counts. If it cannot be read or verified there is no context: an older
  // message may already have been superseded, so it is never used in its place.
  const row = rows.results[0]
  if (!row) return null
  try {
    const saved = ContentSchema.parse(
      await open(env, `airbnb-message:${row.tenant_id}:${row.connection_id}:${row.id}`, row.content_cipher),
    )
    const text = hostNotificationText(saved)
    if (!text?.trim() || (await airbnbConversation(saved)) !== conversation) return null
    return minimizeModelText(text, privateNames(content, propertyName))
  } catch {
    return null
  }
}
