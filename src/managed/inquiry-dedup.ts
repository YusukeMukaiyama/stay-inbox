import { db, auditStatement } from './db'
import { hash } from './crypto'
import { headerValues, type GmailMessage } from './gmail'
import { structuredViews } from './notification-structure'
import { fail, type ManagedEnv, type Connection, type Content } from './types'

const DATE_GRID_MS = 20000
// Two co-hosts' mailboxes can receive the same message minutes apart (seen 2026-11-04: 115 seconds between
// the Dates of one guest message). The coarse grids only ever join copies that sit in different mailboxes:
// saved() skips an item this mailbox has already recorded, so a repeat to one recipient stays a new request.
const COARSE_GRID_MS = 600000
// A short acknowledgement ("Thank you!") is easily sent twice within minutes, so only a message with at least
// this much text is joined across the wide window; shorter ones keep the 10-second tolerance.
const COARSE_MIN_CHARS = 16

// D1 leases coordinate different Gmail DOs before AI. Only authenticated provider data reaches this class.
export class InquiryDedup {
  private readonly claimId = crypto.randomUUID()
  private origin: string | null = null
  constructor(
    private env: ManagedEnv,
    private c: Connection,
    private messageId: string,
  ) {}
  async previous(): Promise<string | null> {
    const row = await db(this.env)
      .prepare('SELECT inbox_id FROM inquiry_sources WHERE tenant_id=? AND connection_id=? AND message_id=?')
      .bind(this.c.tenant_id, this.c.id, this.messageId)
      .first<{ inbox_id: string }>()
    return row?.inbox_id ?? null
  }
  async metadata(metadata: GmailMessage): Promise<string | null> {
    const to = headerValues(metadata, 'to')
    this.origin = to.length === 1 ? await hash(to[0].trim().toLowerCase()) : null
    const ids = headerValues(metadata, 'message-id')
    if (ids.length !== 1 || !/^<[^<>\s]{1,450}@(?:[^<>\s]+\.)?airbnb\.com>$/.test(ids[0])) return null
    return this.claim([await hash(JSON.stringify(['airbnb-rfc-v1', this.c.tenant_id, ids[0]]))], false)
  }
  async content(metadata: GmailMessage, content: Content): Promise<string | null> {
    const views = structuredViews(content.body, content.structure)
    const dates = headerValues(metadata, 'date')
    const date = dates.length === 1 ? Date.parse(dates[0]) : NaN
    if (
      !this.origin ||
      !content.authenticated ||
      !content.airbnbThreadUrl ||
      !content.listingId ||
      !Number.isFinite(date)
    )
      return null
    // A verified layout is compared by its guest text. An unconfirmed layout is compared by the whole
    // notification text instead, so that both co-hosts' copies of it still count as one inquiry.
    const confirmed = views.verified && views.automationReady && !!views.guestText.trim()
    const text = confirmed ? views.guestText : content.body
    if (!text.trim()) return null
    // Do not lowercase guest text or use a wide time bucket: either would collapse distinct repeated requests.
    // Airbnb stamps each co-host's copy itself, so the Date headers of one message can differ by a second or two
    // (seen 2026-10-30: 13:06:54Z and 13:06:56Z). The date therefore goes into two overlapping 20-second grids, the
    // second shifted by half a cell: two Dates up to 10 seconds apart always share a cell in one of them. A copy sent
    // to the same recipient again is still told apart by its origin in claim(). The exact-Date key of the previous
    // version stays in the set so identities saved by it keep matching.
    const thread = content.airbnbThreadUrl.split('/').at(-1)
    const normalized = text.normalize('NFC').replace(/\r\n/g, '\n').trim()
    const identity = (version: string, ...grid: unknown[]) =>
      hash(JSON.stringify([version, this.c.tenant_id, thread, content.listingId, ...grid, normalized]))
    const exact = await identity(confirmed ? 'airbnb-body-v1' : 'airbnb-body-full-v1', date)
    const version = confirmed ? 'airbnb-body-v2' : 'airbnb-body-full-v2'
    const coarse = confirmed ? 'airbnb-body-v3' : 'airbnb-body-full-v3'
    return this.claim(
      [
        exact,
        await identity(version, 'a', Math.floor(date / DATE_GRID_MS)),
        await identity(version, 'b', Math.floor((date + DATE_GRID_MS / 2) / DATE_GRID_MS)),
        ...(normalized.length >= COARSE_MIN_CHARS
          ? [
              await identity(coarse, 'a', Math.floor(date / COARSE_GRID_MS)),
              await identity(coarse, 'b', Math.floor((date + COARSE_GRID_MS / 2) / COARSE_GRID_MS)),
            ]
          : []),
      ],
      true,
    )
  }
  // Identities saved for an inbox item by any of the keys. A message that this mailbox already recorded under
  // the same identity is a repeated request, not another co-host's copy (null). Otherwise the item it duplicates.
  private async saved(keys: string[], body: boolean): Promise<string | null | undefined> {
    const rows = await db(this.env)
      .prepare(
        `SELECT DISTINCT inbox_id FROM inquiry_identities WHERE tenant_id=? AND inbox_id IS NOT NULL
        AND identity_hash IN (${keys.map(() => '?').join(',')}) ORDER BY inbox_id`,
      )
      .bind(this.c.tenant_id, ...keys)
      .all<{ inbox_id: string }>()
    if (!rows.results.length) return undefined
    for (const { inbox_id } of rows.results) {
      if (
        body &&
        (await db(this.env)
          .prepare('SELECT 1 FROM inquiry_sources WHERE tenant_id=? AND inbox_id=? AND origin_hash=?')
          .bind(this.c.tenant_id, inbox_id, this.origin)
          .first())
      )
        continue
      return inbox_id
    }
    return null
  }
  private async claim(keys: string[], body: boolean): Promise<string | null> {
    const old = await this.saved(keys, body)
    if (old !== undefined) return old
    // Keys are taken in one fixed order, so two workers holding overlapping sets cannot each keep a key the other needs.
    const ordered = [...keys].sort()
    const claimed = await db(this.env).batch<{ claim_id: string; inbox_id: string | null }>(
      ordered.map(key =>
        db(this.env)
          .prepare(
            `INSERT INTO inquiry_identities(tenant_id,identity_hash,claim_id,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(tenant_id,identity_hash) DO UPDATE SET claim_id=excluded.claim_id,expires_at=excluded.expires_at
      WHERE inbox_id IS NULL AND expires_at<=? RETURNING claim_id,inbox_id`,
          )
          .bind(this.c.tenant_id, key, this.claimId, Date.now() + 120000, Date.now()),
      ),
    )
    if (claimed.every(r => r.results[0]?.claim_id === this.claimId)) return null
    // Another worker holds or has committed a key of this message. Give back only what this call took (the Message-ID
    // claim of metadata() stays), then merge into a winner that has committed, or retry without advancing Gmail's cursor.
    await db(this.env)
      .prepare(
        `DELETE FROM inquiry_identities WHERE tenant_id=? AND claim_id=? AND inbox_id IS NULL
        AND identity_hash IN (${ordered.map(() => '?').join(',')})`,
      )
      .bind(this.c.tenant_id, this.claimId, ...ordered)
      .run()
    const done = await this.saved(keys, body)
    if (done !== undefined) return done
    fail('inquiry_dedup_pending', 503)
  }
  statements(inboxId: string, threadId: string, duplicate = false): D1PreparedStatement[] {
    return [
      db(this.env)
        .prepare(
          `UPDATE inquiry_identities SET inbox_id=?,expires_at=? WHERE tenant_id=? AND claim_id=? AND inbox_id IS NULL`,
        )
        .bind(inboxId, Date.now() + 30 * 86400000, this.c.tenant_id, this.claimId),
      db(this.env)
        .prepare(
          `INSERT INTO inquiry_sources(tenant_id,connection_id,message_id,thread_id,origin_hash,inbox_id,created_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        )
        .bind(this.c.tenant_id, this.c.id, this.messageId, threadId, this.origin, inboxId, Date.now()),
      ...(duplicate
        ? [
            auditStatement(this.env, {
              tenantId: this.c.tenant_id,
              connectionId: this.c.id,
              inboxId,
              actorId: 'system:dedup',
              event: 'inquiry_duplicate_merged',
              result: 'recorded_without_ai_or_notification',
            }),
          ]
        : []),
    ]
  }
  async merge(inboxId: string, threadId: string) {
    await db(this.env).batch(this.statements(inboxId, threadId, true))
  }
  async release() {
    await db(this.env)
      .prepare('DELETE FROM inquiry_identities WHERE tenant_id=? AND claim_id=? AND inbox_id IS NULL')
      .bind(this.c.tenant_id, this.claimId)
      .run()
  }
}
