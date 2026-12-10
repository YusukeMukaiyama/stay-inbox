import { z } from 'zod'
import { db } from './db'
import { open, seal } from './crypto'
import { fail, type ManagedEnv } from './types'

// Fixed SQL identifiers only. rowid pagination avoids rescanning the whole encrypted dataset.
const tables = [
  { name: 'users', fields: { email_cipher: (r: Row) => `user:${r.id}` } },
  { name: 'oauth_states', fields: { verifier_cipher: (r: Row) => `oauth:${r.state_hash}` } },
  {
    name: 'connections',
    fields: {
      email_cipher: (r: Row) => `email:${r.tenant_id}:${r.id}`,
      token_cipher: (r: Row) => `token:${r.tenant_id}:${r.id}`,
    },
  },
  {
    name: 'property_versions',
    fields: { facts_cipher: (r: Row) => `facts:${r.tenant_id}:${r.property_id}:${r.revision}` },
  },
  { name: 'customer_invitations', fields: { email_cipher: (r: Row) => `invitation:${r.tenant_id}:${r.email_hash}` } },
  { name: 'sheets_connections', fields: { token_cipher: (r: Row) => `sheets:${r.tenant_id}:${r.user_id}` } },
  {
    name: 'property_imports',
    fields: {
      source_cipher: (r: Row) => `property-import:${r.tenant_id}:${r.property_id}:source`,
      preview_cipher: (r: Row) => `property-import:${r.tenant_id}:${r.property_id}:preview`,
    },
  },
  {
    name: 'mailbox_settings',
    fields: {
      line_cipher: (r: Row) => `line-recipient:${r.tenant_id}:${r.connection_id}`,
      candidate_cipher: (r: Row) => `line-candidate:${r.tenant_id}:${r.connection_id}:${r.pair_code_hash}`,
    },
  },
  { name: 'inbox', fields: { content_cipher: (r: Row) => `inbox:${r.tenant_id}:${r.connection_id}:${r.id}` } },
  { name: 'line_outbox', fields: { payload_cipher: (r: Row) => `line:${r.tenant_id}:${r.connection_id}:${r.id}` } },
  {
    name: 'line_followups',
    fields: { payload_cipher: (r: Row) => `line-followup:${r.tenant_id}:${r.connection_id}:${r.id}` },
  },
  // Appended last: a saved rotation cursor keeps pointing at the same earlier tables.
  {
    name: 'member_invitations',
    fields: { email_cipher: (r: Row) => `member-invitation:${r.tenant_id}:${r.email_hash}` },
  },
  { name: 'tenant_line_accounts', fields: { credentials_cipher: (r: Row) => `tenant-line-account:${r.tenant_id}` } },
  {
    name: 'notification_recipients',
    fields: {
      profile_cipher: (r: Row) => `notification-recipient:${r.tenant_id}:${r.id}`,
      line_cipher: (r: Row) => `notification-line:${r.tenant_id}:${r.id}`,
      candidate_cipher: (r: Row) => `notification-candidate:${r.tenant_id}:${r.id}:${r.pair_code_hash}`,
    },
  },
  { name: 'notification_events', fields: { payload_cipher: (r: Row) => `notification-event:${r.tenant_id}:${r.id}` } },
  { name: 'notification_batches', fields: { payload_cipher: (r: Row) => `notification-batch:${r.tenant_id}:${r.id}` } },
  { name: 'uat_sheet_exports', fields: { token_cipher: (r: Row) => `uat-sheet:${r.tenant_id}:${r.user_id}` } },
  {
    name: 'airbnb_message_links',
    fields: { content_cipher: (r: Row) => `airbnb-message:${r.tenant_id}:${r.connection_id}:${r.id}` },
  },
  { name: 'line_delivery_reports', fields: { payload_cipher: (r: Row) => `line-report:${r.tenant_id}:${r.id}` } },
  { name: 'daily_audit_runs', fields: { report_cipher: (r: Row) => `daily-audit:${r.tenant_id}:${r.id}` } },
  { name: 'daily_audit_findings', fields: { details_cipher: (r: Row) => `daily-finding:${r.tenant_id}:${r.id}` } },
] as const
type Row = Record<string, string | number | null> & { rid: number }
const Cursor = z
  .object({
    key: z.string(),
    table: z
      .number()
      .int()
      .min(0)
      .max(tables.length - 1),
    after: z.number().int().nonnegative(),
  })
  .strict()
const Envelope = z.object({ kid: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/), iv: z.string(), data: z.string() }).strict()

export async function rotateEncryptionBatch(env: ManagedEnv, limit = 25) {
  if (env.KEY_ROTATION_ENABLED !== 'true') fail('rotation_disabled', 409)
  if ([env.SEND_ENABLED, env.AUTO_SEND_ENABLED, env.EXCEPTION_DRAFTS_ENABLED].some(v => v !== 'false'))
    fail('rotation_requires_send_stop', 409)
  if (env.LINE_NOTIFICATIONS_ENABLED === 'true') fail('rotation_requires_send_stop', 409)
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) fail('rotation_batch_invalid')
  // Validate the new key even for an empty database, before any cursor or record writes.
  await seal(env, 'rotation:key-check', null)
  const saved = await db(env)
    .prepare("SELECT cursor FROM scheduler_state WHERE id='key_rotation'")
    .first<{ cursor: string }>()
  const prior = saved ? Cursor.parse(JSON.parse(saved.cursor)) : null
  const cursor = prior?.key === env.ACTIVE_KEY_ID ? prior : { key: env.ACTIVE_KEY_ID, table: 0, after: 0 }
  const spec = tables[cursor.table]
  const rows = await db(env)
    .prepare(`SELECT rowid AS rid,* FROM ${spec.name} WHERE rowid>? ORDER BY rowid LIMIT ?`)
    .bind(cursor.after, limit)
    .all<Row>()
  const changes: D1PreparedStatement[] = []
  for (const row of rows.results)
    for (const [column, aad] of Object.entries(spec.fields)) {
      const old = row[column]
      if (old === null) continue
      if (typeof old !== 'string') fail('invalid_cipher', 503)
      const envelope = Envelope.parse(JSON.parse(old))
      const value = await open(env, aad(row), old) // authentication also checked for already-current fields
      if (envelope.kid === env.ACTIVE_KEY_ID) continue
      // CAS preserves refresh-token rotation, OAuth consumption, edits, and deletions that race the scan.
      changes.push(
        db(env)
          .prepare(`UPDATE ${spec.name} SET ${column}=? WHERE rowid=? AND ${column}=?`)
          .bind(await seal(env, aad(row), value), row.rid, old),
      )
    }
  const finishedTable = rows.results.length < limit
  const sweepComplete = finishedTable && cursor.table === tables.length - 1
  const next = {
    key: env.ACTIVE_KEY_ID,
    table: sweepComplete ? 0 : finishedTable ? cursor.table + 1 : cursor.table,
    after: finishedTable ? 0 : rows.results.at(-1)!.rid,
  }
  changes.push(
    saved
      ? db(env)
          .prepare("UPDATE scheduler_state SET cursor=? WHERE id='key_rotation' AND cursor=?")
          .bind(JSON.stringify(next), saved.cursor)
      : db(env)
          .prepare("INSERT INTO scheduler_state(id,cursor) VALUES('key_rotation',?) ON CONFLICT(id) DO NOTHING")
          .bind(JSON.stringify(next)),
  )
  const result = await db(env).batch(changes)
  return {
    table: spec.name,
    scanned: rows.results.length,
    changed: result.slice(0, -1).reduce((n, r) => n + r.meta.changes, 0),
    sweepComplete,
  }
}

// A zero count is a live database observation, never authorization to destroy backup keys.
export async function keyInventory(env: ManagedEnv) {
  let fields = 0,
    oldKeyFields = 0
  for (const spec of tables)
    for (const column of Object.keys(spec.fields)) {
      const rows = await db(env)
        .prepare(
          `SELECT json_extract(${column},'$.kid') AS kid,COUNT(*) AS n FROM ${spec.name} WHERE ${column} IS NOT NULL GROUP BY kid`,
        )
        .all<{ kid: string | null; n: number }>()
      for (const row of rows.results) {
        if (
          !z
            .string()
            .regex(/^[a-zA-Z0-9_-]{1,40}$/)
            .safeParse(row.kid).success
        )
          fail('invalid_cipher', 503)
        fields += row.n
        if (row.kid !== env.ACTIVE_KEY_ID) oldKeyFields += row.n
      }
    }
  return { fields, oldKeyFields, activeKey: env.ACTIVE_KEY_ID, backupKeysMayBeRequired: true }
}
