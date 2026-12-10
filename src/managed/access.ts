import { z } from 'zod'
import { hash, open } from './crypto'
import { db } from './db'
import { memberAdmitted } from './member-invitations'
import { fail, type ManagedEnv } from './types'

const Hashes = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
  .min(1)
  .max(100)
  .refine(values => new Set(values).size === values.length)
// Operator configuration, never request data. Removing a user also revokes
// existing sessions at their next request and coordinator mutation.
export function privateUserHashes(env: ManagedEnv): string[] | null {
  if (env.ACCESS_MODE === 'public') return null
  if (env.ACCESS_MODE !== undefined && env.ACCESS_MODE !== 'private') fail('private_access_unconfigured', 503)
  try {
    return Hashes.parse(JSON.parse(env.PRIVATE_USER_HASHES || '[]'))
  } catch {
    fail('private_access_unconfigured', 503)
  }
}
export async function requireAllowedHash(
  env: ManagedEnv,
  emailHash: string,
  allowPending = false,
  tenantId?: string,
): Promise<void> {
  const allowed = privateUserHashes(env)
  if (!allowed || allowed.includes(emailHash)) return
  if (
    tenantId &&
    (await db(env)
      .prepare(
        `SELECT 1 FROM gmail_intake_permissions p JOIN tenants t ON t.id=p.tenant_id
    WHERE p.tenant_id=? AND p.email_hash=? AND t.status='active' AND EXISTS(SELECT 1 FROM member_invitations i
    JOIN memberships m ON m.tenant_id=i.tenant_id AND m.user_id=i.claimed_user_id
    WHERE i.tenant_id=p.tenant_id AND i.email_hash=p.email_hash AND m.role='owner')`,
      )
      .bind(tenantId, emailHash)
      .first())
  )
    return
  const admitted = await db(env)
    .prepare(
      `SELECT 1 FROM customer_invitations i JOIN tenants t ON t.id=i.tenant_id WHERE i.email_hash=? AND t.status='active'
  AND ((?=1 AND i.claimed_user_id IS NULL AND i.expires_at>?) OR EXISTS(SELECT 1 FROM memberships m WHERE m.tenant_id=i.tenant_id AND m.user_id=i.claimed_user_id AND m.role='owner')) LIMIT 1`,
    )
    .bind(emailHash, allowPending ? 1 : 0, Date.now())
    .first()
  if (!admitted) fail('private_access_denied', 403)
}
// A person signing in may also be an invited member (member-invitations.ts). That admits
// the person only: Gmail mailboxes are checked with requireAllowedHash alone.
export async function requireAllowedEmail(env: ManagedEnv, email: string, allowPending = false): Promise<void> {
  const emailHash = await hash(email.toLowerCase()),
    allowed = privateUserHashes(env)
  if (!allowed || allowed.includes(emailHash) || (await memberAdmitted(env, emailHash, allowPending))) return
  await requireAllowedHash(env, emailHash, allowPending)
}
export async function requireAllowedUser(env: ManagedEnv, userId: string): Promise<void> {
  if (privateUserHashes(env) === null) return
  const row = await db(env)
    .prepare('SELECT email_cipher FROM users WHERE id=?')
    .bind(userId)
    .first<{ email_cipher: string }>()
  if (!row) fail('authentication_required', 401)
  const email = z.email().parse(await open(env, `user:${userId}`, row.email_cipher))
  await requireAllowedEmail(env, email)
}
