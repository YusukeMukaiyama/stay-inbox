import { z } from 'zod'
import { readJsonLimited } from '../http'
import { db, auditStatement, requireRole, quota } from './db'
import { hash, open, openParsed, seal, randomToken } from './crypto'
import { fail, type Auth, type ManagedEnv } from './types'
import type { NotificationSettingsDto } from './ui-contracts'

export const recipientAad = (tenant: string, id: string) => `notification-recipient:${tenant}:${id}`
export const recipientLineAad = (tenant: string, id: string) => `notification-line:${tenant}:${id}`
export const recipientCandidateAad = (tenant: string, id: string, code: string) =>
  `notification-candidate:${tenant}:${id}:${code}`
export const accountAad = (tenant: string) => `tenant-line-account:${tenant}`
export const LineUser = z.string().regex(/^U[a-f0-9]{32}$/)
const Email = z
  .email()
  .max(254)
  .transform(v => v.toLowerCase())
export const Profile = z.object({ name: z.string().trim().min(1).max(80), email: Email.nullable() }).strict()
const Credentials = z.object({ accessToken: z.string(), channelSecret: z.string() }).strict()
export interface RecipientRow {
  id: string
  tenant_id: string
  profile_cipher: string
  email_hash: string | null
  email_enabled: number
  line_enabled: number
  operator: number
  line_cipher: string | null
  line_hash: string | null
  pair_code_hash: string | null
  pair_expires_at: number | null
  candidate_cipher: string | null
  deleted_at: number | null
}
export interface AccountRow {
  tenant_id: string
  account_key: string
  official_id: string
  credentials_cipher: string
}
export async function notificationSettings(env: ManagedEnv, tenant: string) {
  return db(env)
    .prepare('SELECT revision,enabled FROM notification_settings WHERE tenant_id=?')
    .bind(tenant)
    .first<{ revision: number; enabled: number }>()
}
export function initialNotificationSettings(env: ManagedEnv, tenant: string, now: number) {
  return db(env)
    .prepare('INSERT INTO notification_settings(tenant_id,revision,enabled,created_at) VALUES(?,0,0,?)')
    .bind(tenant, now)
}
export async function tenantLineAccount(env: ManagedEnv, tenant: string) {
  const row = await db(env)
    .prepare('SELECT * FROM tenant_line_accounts WHERE tenant_id=?')
    .bind(tenant)
    .first<AccountRow>()
  return row ? { ...row, ...(await openParsed(env, accountAad(tenant), row.credentials_cipher, Credentials)) } : null
}
export function verifiedNotificationEmails(env: ManagedEnv): string[] {
  if (!env.NOTIFICATION_EMAIL_RECIPIENTS) return []
  try {
    return z.array(Email).max(200).parse(JSON.parse(env.NOTIFICATION_EMAIL_RECIPIENTS))
  } catch {
    fail('notification_email_configuration_invalid', 503)
  }
}
export function emailReady(env: ManagedEnv, email: string | null): boolean {
  return (
    !!email &&
    !!env.NOTIFICATION_EMAIL &&
    Email.safeParse(env.NOTIFICATION_EMAIL_FROM).success &&
    verifiedNotificationEmails(env).includes(email)
  )
}
export async function recipientProfile(env: ManagedEnv, row: RecipientRow) {
  return openParsed(env, recipientAad(row.tenant_id, row.id), row.profile_cipher, Profile)
}
export const notificationMonth = (now = Date.now()) => new Date(now + 9 * 3600000).toISOString().slice(0, 7)
export async function tenantLineMonthStopped(env: ManagedEnv, tenant: string, month = notificationMonth()) {
  return !!(await db(env)
    .prepare(
      'SELECT 1 FROM notification_months m JOIN tenant_line_accounts a ON a.account_key=m.account_key WHERE a.tenant_id=? AND m.month=? AND m.stopped=1',
    )
    .bind(tenant, month)
    .first())
}
export async function notificationDto(env: ManagedEnv, auth: Auth): Promise<NotificationSettingsDto> {
  requireRole(auth, ['owner'])
  const s = await notificationSettings(env, auth.tenantId)
  const account = await db(env)
    .prepare('SELECT account_key,official_id FROM tenant_line_accounts WHERE tenant_id=?')
    .bind(auth.tenantId)
    .first<{ account_key: string; official_id: string }>()
  const rows = await db(env)
    .prepare('SELECT * FROM notification_recipients WHERE tenant_id=? AND deleted_at IS NULL ORDER BY id')
    .bind(auth.tenantId)
    .all<RecipientRow>()
  const month = notificationMonth()
  const ledger = account
    ? await db(env)
        .prepare('SELECT used,stopped FROM notification_months WHERE account_key=? AND month=?')
        .bind(account.account_key, month)
        .first<{ used: number; stopped: number }>()
    : null
  const legacy = !s
    ? await db(env)
        .prepare('SELECT COUNT(*) AS n FROM mailbox_settings WHERE tenant_id=? AND line_cipher IS NOT NULL')
        .bind(auth.tenantId)
        .first<{ n: number }>()
    : null
  return {
    revision: s?.revision ?? 0,
    configured: !!s,
    enabled: !!s?.enabled,
    batchMinutes: 1,
    lineReminders: false,
    monthlyStopAt: 180,
    legacyLineCount: legacy?.n ?? 0,
    emailAvailable: !!env.NOTIFICATION_EMAIL && !!env.NOTIFICATION_EMAIL_FROM,
    lineAccount: {
      configured: !!account,
      officialId: account?.official_id ?? null,
      webhookUrl: `${env.APP_ORIGIN}/webhooks/line/${auth.tenantId}`,
    },
    month: { key: month, used: ledger?.used ?? null, emailOnly: !!ledger?.stopped },
    recipients: await Promise.all(
      rows.results.map(async row => {
        const profile = await recipientProfile(env, row)
        return {
          id: row.id,
          ...profile,
          emailEnabled: !!row.email_enabled,
          lineEnabled: !!row.line_enabled,
          operator: !!row.operator,
          emailReady: emailReady(env, profile.email),
          lineLinked: !!row.line_cipher,
          pairPending: !!row.pair_code_hash && (row.pair_expires_at ?? 0) > Date.now(),
          pairReceived: !!row.candidate_cipher && (row.pair_expires_at ?? 0) > Date.now(),
        }
      }),
    ),
  }
}

const Revision = z.number().int().nonnegative()
const RecipientInput = Profile.extend({
  id: z.uuid(),
  emailEnabled: z.boolean(),
  lineEnabled: z.boolean(),
  operator: z.boolean(),
})
const SettingsInput = z
  .object({
    expectedRevision: Revision,
    enabled: z.boolean(),
    recipients: z
      .array(RecipientInput)
      .max(20)
      .refine(rs => new Set(rs.map(r => r.id)).size === rs.length),
  })
  .strict()
async function revisionStatements(env: ManagedEnv, auth: Auth, expected: number) {
  const current = await notificationSettings(env, auth.tenantId)
  if ((current?.revision ?? 0) !== expected) fail('version_conflict', 409)
  // An immutable revision reservation makes concurrent settings changes roll back as one batch.
  return [
    db(env)
      .prepare(
        `INSERT INTO notification_revisions(tenant_id,revision) VALUES((SELECT s.tenant_id FROM sessions s
        JOIN memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id JOIN tenants t ON t.id=s.tenant_id
        WHERE s.token_hash=? AND s.tenant_id=? AND s.user_id=? AND s.expires_at>? AND m.role='owner' AND t.status='active'),?)`,
      )
      .bind(auth.sessionHash, auth.tenantId, auth.userId, Date.now(), expected + 1),
    db(env)
      .prepare(
        `INSERT INTO notification_settings(tenant_id,revision,enabled,created_at) VALUES(?,?,0,?)
      ON CONFLICT(tenant_id) DO UPDATE SET revision=excluded.revision`,
      )
      .bind(auth.tenantId, expected + 1, Date.now()),
  ]
}
async function commit(env: ManagedEnv, statements: D1PreparedStatement[]) {
  try {
    await db(env).batch(statements)
  } catch (error) {
    if (error instanceof Error && /NOT NULL constraint failed: notification_revisions\.tenant_id/.test(error.message))
      fail('forbidden', 403)
    if (error instanceof Error && /UNIQUE constraint failed: notification_revisions\./.test(error.message))
      fail('version_conflict', 409)
    if (
      error instanceof Error &&
      /UNIQUE constraint failed: (tenant_line_accounts|notification_recipients)\./.test(error.message)
    )
      fail('notification_destination_in_use', 409)
    throw error
  }
}
async function saveSettings(env: ManagedEnv, auth: Auth, raw: unknown) {
  const input = SettingsInput.parse(raw)
  const emails = input.recipients.flatMap(r => (r.email ? [r.email] : []))
  if (new Set(emails).size !== emails.length) fail('notification_destination_in_use', 409)
  // Only recipients who receive email as their primary channel need a verified address. A LINE recipient's own
  // address is optional: without a verified one, LINE-unavailable inquiries are covered by the operator's email.
  if (
    input.enabled &&
    (!input.recipients.length ||
      input.recipients.some(r => (!r.emailEnabled && !r.lineEnabled) || (r.emailEnabled && !emailReady(env, r.email))))
  )
    fail('notification_email_not_ready', 409)
  if (input.enabled && !input.recipients.some(r => r.operator && r.emailEnabled))
    fail('notification_operator_required', 409)
  const statements = await revisionStatements(env, auth, input.expectedRevision)
  const current = await db(env)
    .prepare('SELECT id FROM notification_recipients WHERE tenant_id=? AND deleted_at IS NULL')
    .bind(auth.tenantId)
    .all<{ id: string }>()
  for (const old of current.results)
    if (!input.recipients.some(r => r.id === old.id)) {
      statements.push(
        db(env)
          .prepare(
            `UPDATE notification_recipients SET deleted_at=?,profile_cipher=?,email_hash=NULL,line_hash=NULL,
      email_enabled=0,line_enabled=0,operator=0,line_cipher=NULL,pair_code_hash=NULL,pair_expires_at=NULL,candidate_cipher=NULL WHERE tenant_id=? AND id=?`,
          )
          .bind(
            Date.now(),
            await seal(env, recipientAad(auth.tenantId, old.id), { name: '削除済み', email: null }),
            auth.tenantId,
            old.id,
          ),
      )
    }
  statements.push(
    db(env)
      .prepare('UPDATE notification_recipients SET email_hash=NULL WHERE tenant_id=? AND deleted_at IS NULL')
      .bind(auth.tenantId),
  )
  for (const r of input.recipients) {
    const existing = await db(env)
      .prepare('SELECT tenant_id,deleted_at FROM notification_recipients WHERE id=?')
      .bind(r.id)
      .first<{ tenant_id: string; deleted_at: number | null }>()
    if (existing && (existing.tenant_id !== auth.tenantId || existing.deleted_at !== null))
      fail('notification_recipient_not_found', 404)
    statements.push(
      db(env)
        .prepare(
          `INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_hash,email_enabled,line_enabled,operator)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET profile_cipher=excluded.profile_cipher,email_hash=excluded.email_hash,
      email_enabled=excluded.email_enabled,line_enabled=excluded.line_enabled,operator=excluded.operator
      WHERE notification_recipients.tenant_id=excluded.tenant_id AND notification_recipients.deleted_at IS NULL`,
        )
        .bind(
          r.id,
          auth.tenantId,
          await seal(env, recipientAad(auth.tenantId, r.id), { name: r.name, email: r.email }),
          r.email ? await hash(r.email) : null,
          +r.emailEnabled,
          +r.lineEnabled,
          +r.operator,
        ),
    )
  }
  statements.push(
    db(env).prepare('UPDATE notification_settings SET enabled=? WHERE tenant_id=?').bind(+input.enabled, auth.tenantId),
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'notification_settings_changed',
      result: input.enabled ? 'enabled' : 'paused',
      decision: { recipients: input.recipients.length },
    }),
  )
  await commit(env, statements)
}
async function saveAccount(env: ManagedEnv, auth: Auth, raw: unknown) {
  const input = z
    .object({
      expectedRevision: Revision,
      accessToken: z.string().min(20).max(4000),
      channelSecret: z.string().regex(/^[a-fA-F0-9]{32}$/),
    })
    .strict()
    .parse(raw)
  if (!(await quota(env, auth.tenantId, 'line_account_updates', 10))) fail('rate_limited', 429)
  // Verify which official account owns this token. Never trust a caller-supplied channel ID.
  const response = await fetch('https://api.line.me/v2/bot/info', {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + input.accessToken },
  })
  if (!response.ok) {
    await response.body?.cancel()
    fail('line_account_rejected', 409)
  }
  const bot = z
    .object({ userId: LineUser, basicId: z.string().regex(/^@[A-Za-z0-9_.-]{1,100}$/) })
    .parse(await readJsonLimited(response, 8000))
  const old = await db(env)
    .prepare('SELECT account_key FROM tenant_line_accounts WHERE tenant_id=?')
    .bind(auth.tenantId)
    .first<{ account_key: string }>()
  const statements = await revisionStatements(env, auth, input.expectedRevision)
  statements.push(
    db(env)
      .prepare(
        `INSERT INTO tenant_line_accounts(tenant_id,account_key,official_id,credentials_cipher,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET account_key=excluded.account_key,official_id=excluded.official_id,
    credentials_cipher=excluded.credentials_cipher,updated_at=excluded.updated_at`,
      )
      .bind(
        auth.tenantId,
        bot.userId,
        bot.basicId,
        await seal(env, accountAad(auth.tenantId), {
          accessToken: input.accessToken,
          channelSecret: input.channelSecret,
        }),
        Date.now(),
      ),
  )
  if (old && old.account_key !== bot.userId)
    statements.push(
      db(env)
        .prepare(
          `UPDATE notification_recipients SET line_cipher=NULL,line_hash=NULL,
    pair_code_hash=NULL,pair_expires_at=NULL,candidate_cipher=NULL WHERE tenant_id=?`,
        )
        .bind(auth.tenantId),
    )
  statements.push(
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'line_account_configured',
      result: 'encrypted',
    }),
  )
  await commit(env, statements)
}
async function pairRecipient(env: ManagedEnv, auth: Auth, id: string, raw: unknown) {
  const input = z
    .object({ expectedRevision: Revision, action: z.enum(['pair', 'confirm', 'unlink']) })
    .strict()
    .parse(raw)
  const row = await db(env)
    .prepare('SELECT * FROM notification_recipients WHERE tenant_id=? AND id=? AND deleted_at IS NULL')
    .bind(auth.tenantId, id)
    .first<RecipientRow>()
  if (!row) fail('notification_recipient_not_found', 404)
  const account = await tenantLineAccount(env, auth.tenantId)
  if (!account?.channelSecret) fail('line_pairing_unavailable', 409)
  const statements = await revisionStatements(env, auth, input.expectedRevision)
  let result: { pairCode?: string; pairUrl?: string } = {}
  if (input.action === 'pair') {
    if (!(await quota(env, auth.tenantId, 'notification_pair', 30))) fail('rate_limited', 429)
    const code = randomToken(),
      codeHash = await hash(code)
    statements.push(
      db(env)
        .prepare(
          `UPDATE notification_recipients SET pair_code_hash=?,pair_expires_at=?,candidate_cipher=NULL
      WHERE tenant_id=? AND id=?`,
        )
        .bind(codeHash, Date.now() + 600000, auth.tenantId, id),
    )
    result = {
      pairCode: code,
      pairUrl: `https://line.me/R/oaMessage/${encodeURIComponent(account.official_id)}/?${encodeURIComponent('連携 ' + code)}`,
    }
  } else if (input.action === 'confirm') {
    if (!row.candidate_cipher || !row.pair_code_hash || (row.pair_expires_at ?? 0) <= Date.now())
      fail('line_pairing_pending', 409)
    const user = LineUser.parse(
      await open(env, recipientCandidateAad(auth.tenantId, id, row.pair_code_hash), row.candidate_cipher),
    )
    statements.push(
      db(env)
        .prepare(
          `UPDATE notification_recipients SET line_cipher=?,line_hash=?,pair_code_hash=NULL,
      pair_expires_at=NULL,candidate_cipher=NULL WHERE tenant_id=? AND id=?`,
        )
        .bind(await seal(env, recipientLineAad(auth.tenantId, id), user), await hash(user), auth.tenantId, id),
    )
  } else
    statements.push(
      db(env)
        .prepare(
          `UPDATE notification_recipients SET line_cipher=NULL,line_hash=NULL,
    pair_code_hash=NULL,pair_expires_at=NULL,candidate_cipher=NULL WHERE tenant_id=? AND id=?`,
        )
        .bind(auth.tenantId, id),
    )
  statements.push(
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'notification_line_' + input.action,
      result: 'settings',
    }),
  )
  await commit(env, statements)
  return result
}
async function importLegacy(env: ManagedEnv, auth: Auth, raw: unknown) {
  const input = z.object({ expectedRevision: Revision }).strict().parse(raw)
  if (await notificationSettings(env, auth.tenantId)) fail('notification_already_configured', 409)
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) fail('line_account_rejected', 409)
  const response = await fetch('https://api.line.me/v2/bot/info', {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
  })
  if (!response.ok) {
    await response.body?.cancel()
    fail('line_account_rejected', 409)
  }
  const bot = z
    .object({ userId: LineUser, basicId: z.string().regex(/^@[A-Za-z0-9_.-]{1,100}$/) })
    .parse(await readJsonLimited(response, 8000))
  const statements = await revisionStatements(env, auth, input.expectedRevision)
  statements.push(
    db(env)
      .prepare(
        'INSERT INTO tenant_line_accounts(tenant_id,account_key,official_id,credentials_cipher,updated_at) VALUES(?,?,?,?,?)',
      )
      .bind(
        auth.tenantId,
        bot.userId,
        bot.basicId,
        await seal(env, accountAad(auth.tenantId), {
          accessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
          channelSecret: env.LINE_CHANNEL_SECRET ?? '',
        }),
        Date.now(),
      ),
  )
  const rows = await db(env)
    .prepare('SELECT connection_id,line_cipher FROM mailbox_settings WHERE tenant_id=? AND line_cipher IS NOT NULL')
    .bind(auth.tenantId)
    .all<{ connection_id: string; line_cipher: string }>()
  const seen = new Set<string>()
  for (const row of rows.results) {
    const user = LineUser.parse(
      await open(env, `line-recipient:${auth.tenantId}:${row.connection_id}`, row.line_cipher),
    )
    if (seen.has(user)) continue
    seen.add(user)
    const id = crypto.randomUUID()
    statements.push(
      db(env)
        .prepare(
          `INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled,line_cipher,line_hash)
      VALUES(?,?,?,0,1,?,?)`,
        )
        .bind(
          id,
          auth.tenantId,
          await seal(env, recipientAad(auth.tenantId, id), { name: '既存のLINE通知先', email: null }),
          await seal(env, recipientLineAad(auth.tenantId, id), user),
          await hash(user),
        ),
    )
  }
  // Cancel only undelivered legacy messages; the encrypted old recipient is left intact.
  for (const table of ['line_outbox', 'line_followups'])
    statements.push(
      db(env)
        .prepare(`UPDATE ${table} SET state='cancelled',payload_cipher=NULL WHERE tenant_id=? AND state='pending'`)
        .bind(auth.tenantId),
    )
  statements.push(
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'notification_legacy_imported',
      result: 'paused',
    }),
  )
  await commit(env, statements)
}
export async function notificationApi(request: Request, env: ManagedEnv, auth: Auth): Promise<Response | null> {
  const path = new URL(request.url).pathname
  if (!path.startsWith('/api/notifications')) return null
  requireRole(auth, ['owner'])
  if (path === '/api/notifications' && request.method === 'GET') return Response.json(await notificationDto(env, auth))
  const raw: unknown = await readJsonLimited(request, 64000)
  if (path === '/api/notifications' && request.method === 'PUT') await saveSettings(env, auth, raw)
  else if (path === '/api/notifications/line-account' && request.method === 'PUT') await saveAccount(env, auth, raw)
  else if (path === '/api/notifications/import-legacy' && request.method === 'POST') await importLegacy(env, auth, raw)
  else {
    const match = path.match(/^\/api\/notifications\/recipients\/([0-9a-f-]{36})\/line$/)
    if (!match || request.method !== 'POST') fail('not_found', 404)
    return Response.json(await pairRecipient(env, auth, z.uuid().parse(match[1]), raw))
  }
  return Response.json(await notificationDto(env, auth))
}
