import { hash } from './crypto'
import type { Connection } from './types'

// Operational timings only. Never accept arbitrary log fields, guest text, subject,
// addresses, provider errors or tokens. A Pub/Sub publication is not a mail receipt.
type Stage = 'push_accepted' | 'mail_saved' | 'line_accepted'
export async function observePipeline(
  stage: Stage,
  c: Pick<Connection, 'id' | 'tenant_id'>,
  fields: {
    messageId?: string
    receivedAtMs?: number
    publishedAtMs?: number
    route?: 'draft_and_notify' | 'notify_only'
  } = {},
): Promise<void> {
  try {
    const atMs = Date.now(),
      time = (v: number | undefined) =>
        typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 8_640_000_000_000_000 ? v : null
    const receivedAtMs = time(fields.receivedAtMs),
      publishedAtMs = time(fields.publishedAtMs)
    console.info(
      JSON.stringify({
        event: 'managed_pipeline',
        stage,
        atMs,
        mailboxRef: await hash(c.id),
        ...(fields.messageId ? { mailRef: await hash(JSON.stringify([c.tenant_id, c.id, fields.messageId])) } : {}),
        ...(fields.route ? { route: fields.route } : {}),
        ...(fields.receivedAtMs !== undefined
          ? { receivedAtMs, elapsedMs: receivedAtMs !== null && receivedAtMs <= atMs ? atMs - receivedAtMs : null }
          : {}),
        ...(fields.publishedAtMs !== undefined
          ? {
              publishedAtMs,
              publishToAcceptMs: publishedAtMs !== null && publishedAtMs <= atMs ? atMs - publishedAtMs : null,
            }
          : {}),
      }),
    )
  } catch {
    /* Logging must not turn a saved inquiry into an ingestion retry. */
  }
}
