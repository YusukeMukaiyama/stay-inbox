import { z } from 'zod'
import { db, auditStatement, property, faqs, requireRole } from './db'
import { hash, open, seal } from './crypto'
import { FactsSchema, fail, type Auth, type ManagedEnv } from './types'
import { initialNotificationSettings } from './notification-settings'
import type { SetupDto } from './ui-contracts'

export async function isOperator(env: ManagedEnv, userId: string): Promise<boolean> {
  if (!env.OPERATOR_USER_HASHES) return false
  let hashes: string[]
  try {
    hashes = z
      .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
      .min(1)
      .max(10)
      .parse(JSON.parse(env.OPERATOR_USER_HASHES))
  } catch {
    fail('operator_configuration_invalid', 503)
  }
  const row = await db(env)
    .prepare('SELECT email_cipher FROM users WHERE id=?')
    .bind(userId)
    .first<{ email_cipher: string }>()
  if (!row) return false
  return hashes.includes(
    await hash(
      z
        .email()
        .parse(await open(env, `user:${userId}`, row.email_cipher))
        .toLowerCase(),
    ),
  )
}
export async function requireOperator(env: ManagedEnv, auth: Auth) {
  if (!(await isOperator(env, auth.userId))) fail('forbidden', 403)
}
export const CustomerInput = z
  .object({ name: z.string().trim().min(1).max(120), ownerEmail: z.email().transform(s => s.toLowerCase()) })
  .strict()
export async function createCustomer(env: ManagedEnv, auth: Auth, raw: unknown) {
  await requireOperator(env, auth)
  const input = CustomerInput.parse(raw),
    tenantId = crypto.randomUUID(),
    now = Date.now(),
    emailHash = await hash(input.ownerEmail)
  await db(env).batch([
    db(env).prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').bind(tenantId, input.name, now),
    initialNotificationSettings(env, tenantId, now),
    // Explicit provisioning grants this operator access to this customer only.
    db(env).prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')").bind(tenantId, auth.userId),
    db(env)
      .prepare(
        'INSERT INTO customer_invitations(tenant_id,email_hash,email_cipher,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?)',
      )
      .bind(
        tenantId,
        emailHash,
        await seal(env, `invitation:${tenantId}:${emailHash}`, input.ownerEmail),
        auth.userId,
        now + 14 * 86400000,
        now,
      ),
    auditStatement(env, { tenantId, event: 'customer_prepared', actorId: auth.userId, result: 'invitation_pending' }),
  ])
  return { tenantId, setupUrl: env.APP_ORIGIN + '/?view=setup', expiresAt: now + 14 * 86400000 }
}
// Called only after Google proves ownership of this email; never from a request's email field.
export async function claimCustomerInvitations(
  env: ManagedEnv,
  userId: string,
  verifiedEmail: string,
): Promise<string | null> {
  const emailHash = await hash(verifiedEmail.toLowerCase()),
    rows = await db(env)
      .prepare(
        `SELECT i.tenant_id FROM customer_invitations i JOIN tenants t ON t.id=i.tenant_id
  WHERE i.email_hash=? AND i.claimed_user_id IS NULL AND i.expires_at>? AND t.status='active' ORDER BY i.created_at DESC LIMIT 20`,
      )
      .bind(emailHash, Date.now())
      .all<{ tenant_id: string }>()
  for (const r of rows.results) {
    await db(env).batch([
      db(env)
        .prepare(
          `INSERT INTO memberships(tenant_id,user_id,role) SELECT ?,?,'owner' FROM customer_invitations i JOIN tenants t ON t.id=i.tenant_id WHERE i.tenant_id=? AND i.email_hash=? AND i.claimed_user_id IS NULL AND i.expires_at>? AND t.status='active' ON CONFLICT DO NOTHING`,
        )
        .bind(r.tenant_id, userId, r.tenant_id, emailHash, Date.now()),
      db(env)
        .prepare(
          'UPDATE customer_invitations SET claimed_user_id=? WHERE tenant_id=? AND email_hash=? AND claimed_user_id IS NULL AND EXISTS(SELECT 1 FROM memberships WHERE tenant_id=? AND user_id=?)',
        )
        .bind(userId, r.tenant_id, emailHash, r.tenant_id, userId),
      auditStatement(env, {
        tenantId: r.tenant_id,
        event: 'customer_invitation_claimed',
        actorId: userId,
        result: 'owner',
      }),
    ])
  }
  return rows.results[0]?.tenant_id ?? null
}
export async function setupStatus(env: ManagedEnv, auth: Auth): Promise<SetupDto> {
  requireRole(auth, ['owner'])
  const [invitation, ps] = await Promise.all([
    db(env).prepare('SELECT 1 FROM customer_invitations WHERE tenant_id=? LIMIT 1').bind(auth.tenantId).first(),
    db(env)
      .prepare(
        `SELECT p.*,a.config_revision AS approved_revision FROM properties p LEFT JOIN setup_approvals a ON a.tenant_id=p.tenant_id AND a.property_id=p.id AND a.user_id=? WHERE p.tenant_id=? ORDER BY p.name`,
      )
      .bind(auth.userId, auth.tenantId)
      .all<{
        id: string
        name: string
        config_revision: number
        external_listing_id: string | null
        facts_confirmed: number
        faq_revision: number
        approved_revision: number | null
      }>(),
  ])
  const assisted = !!invitation
  return {
    assisted,
    properties: ps.results.map(p => ({
      id: p.id,
      name: p.name,
      revision: p.config_revision,
      ready: !!p.external_listing_id && !!p.facts_confirmed && p.faq_revision > 0,
      confirmed: p.approved_revision === p.config_revision,
    })),
    servicePaused: env.LINE_NOTIFICATIONS_ENABLED !== 'true',
    // The alpha's approved conditions; LINE stays within the Official Account's free 200 a month.
    defaults: { days: 30, maxMessages: 2000, maxJevCalls: 120, maxNotifications: 70 },
  }
}
export async function approveSetup(env: ManagedEnv, auth: Auth, raw: unknown) {
  requireRole(auth, ['owner'])
  const { propertyId, expectedConfigRevision } = z
    .object({ propertyId: z.uuid(), expectedConfigRevision: z.number().int().positive(), confirmed: z.literal(true) })
    .strict()
    .parse(raw)
  const p = await property(env, auth.tenantId, propertyId)
  if (p.config_revision !== expectedConfigRevision) fail('version_conflict', 409)
  if (!p.external_listing_id || !p.facts_confirmed || !p.faq_revision || (await faqs(env, p)).length === 0)
    fail('beta_property_required', 409)
  const row = await db(env)
    .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
    .bind(auth.tenantId, p.id, p.facts_revision)
    .first<{ facts_cipher: string }>()
  if (
    !row ||
    !Object.keys(
      FactsSchema.parse(await open(env, `facts:${auth.tenantId}:${p.id}:${p.facts_revision}`, row.facts_cipher)),
    ).length
  )
    fail('beta_property_required', 409)
  const result = await db(env).batch([
    db(env)
      .prepare(
        `INSERT INTO setup_approvals(tenant_id,property_id,user_id,config_revision,approved_at) SELECT ?,?,?,?,? FROM properties WHERE tenant_id=? AND id=? AND config_revision=? ON CONFLICT(tenant_id,property_id,user_id) DO UPDATE SET config_revision=excluded.config_revision,approved_at=excluded.approved_at`,
      )
      .bind(auth.tenantId, p.id, auth.userId, p.config_revision, Date.now(), auth.tenantId, p.id, p.config_revision),
    auditStatement(env, {
      tenantId: auth.tenantId,
      propertyId: p.id,
      event: 'setup_confirmed',
      actorId: auth.userId,
      result: 'confirmed',
      configRevision: p.config_revision,
    }),
  ])
  if (result[0].meta.changes !== 1) fail('version_conflict', 409)
  return { confirmed: true }
}
// Used inside the coordinator before granting any intake. Prepared customers must
// review every current property; editing facts/FAQs invalidates the earlier approval.
export async function requireSetupConfirmation(env: ManagedEnv, auth: Auth) {
  const s = await setupStatus(env, auth)
  if (s.assisted && (!s.properties.length || s.properties.some(p => !p.ready || !p.confirmed)))
    fail('setup_confirmation_required', 409)
}
