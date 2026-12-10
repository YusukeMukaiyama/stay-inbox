import { z } from 'zod'
import { db, auditStatement, quota, requireRole } from './db'
import { hash, open, seal } from './crypto'
import { isOperator } from './assisted-setup'
import { fail, type Auth, type ManagedEnv } from './types'
import type { MemberInvitationDto } from './ui-contracts'

// A member invitation lets one verified Google account join an existing organization as a
// reviewer or viewer. It never creates an owner and never authorizes a Gmail mailbox.
export const MemberInvitationInput = z
  .object({ email: z.email().transform(s => s.toLowerCase()), role: z.enum(['reviewer', 'viewer']) })
  .strict()
const INVITATION_DAYS = 14
const aad = (tenantId: string, emailHash: string) => `member-invitation:${tenantId}:${emailHash}`
// While access is private, only the operator may extend who can sign in.
async function requireInviter(env: ManagedEnv, auth: Auth) {
  requireRole(auth, ['owner'])
  if (env.ACCESS_MODE !== 'public' && !(await isOperator(env, auth.userId))) fail('forbidden', 403)
}
export async function listMemberInvitations(env: ManagedEnv, auth: Auth): Promise<MemberInvitationDto[]> {
  requireRole(auth, ['owner'])
  const rows = await db(env)
    .prepare(
      'SELECT email_hash,email_cipher,role,expires_at,claimed_user_id FROM member_invitations WHERE tenant_id=? ORDER BY created_at DESC LIMIT 50',
    )
    .bind(auth.tenantId)
    .all<{
      email_hash: string
      email_cipher: string
      role: 'reviewer' | 'viewer'
      expires_at: number
      claimed_user_id: string | null
    }>()
  return Promise.all(
    rows.results.map(async r => ({
      id: r.email_hash,
      email: z.email().parse(await open(env, aad(auth.tenantId, r.email_hash), r.email_cipher)),
      role: r.role,
      expiresAt: r.expires_at,
      claimed: r.claimed_user_id !== null,
    })),
  )
}
export async function inviteMember(env: ManagedEnv, auth: Auth, raw: unknown) {
  await requireInviter(env, auth)
  const input = MemberInvitationInput.parse(raw),
    emailHash = await hash(input.email),
    now = Date.now()
  if (!(await quota(env, auth.tenantId, 'member_invite', 20))) fail('rate_limited', 429)
  // A claimed invitation stays as the record of who joined; it is not reissued.
  const result = await db(env).batch([
    db(env)
      .prepare(
        `INSERT INTO member_invitations(tenant_id,email_hash,email_cipher,role,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?,?)
   ON CONFLICT(tenant_id,email_hash) DO UPDATE SET email_cipher=excluded.email_cipher,role=excluded.role,created_by=excluded.created_by,expires_at=excluded.expires_at,created_at=excluded.created_at
   WHERE member_invitations.claimed_user_id IS NULL`,
      )
      .bind(
        auth.tenantId,
        emailHash,
        await seal(env, aad(auth.tenantId, emailHash), input.email),
        input.role,
        auth.userId,
        now + INVITATION_DAYS * 86400000,
        now,
      ),
    auditStatement(env, { tenantId: auth.tenantId, event: 'member_invited', actorId: auth.userId, result: input.role }),
  ])
  if (result[0].meta.changes !== 1) fail('member_invitation_claimed', 409)
  return { invited: true, expiresAt: now + INVITATION_DAYS * 86400000 }
}
export async function revokeMemberInvitation(env: ManagedEnv, auth: Auth, emailHash: string) {
  await requireInviter(env, auth)
  const id = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .parse(emailHash)
  const result = await db(env).batch([
    db(env)
      .prepare('DELETE FROM member_invitations WHERE tenant_id=? AND email_hash=? AND claimed_user_id IS NULL')
      .bind(auth.tenantId, id),
    auditStatement(env, {
      tenantId: auth.tenantId,
      event: 'member_invitation_revoked',
      actorId: auth.userId,
      result: 'revoked',
    }),
  ])
  if (result[0].meta.changes !== 1) fail('member_invitation_not_found', 404)
  return { revoked: true }
}
// Called only after Google proves ownership of this email; never from a request's email field.
export async function claimMemberInvitations(
  env: ManagedEnv,
  userId: string,
  verifiedEmail: string,
): Promise<string | null> {
  const emailHash = await hash(verifiedEmail.toLowerCase()),
    now = Date.now()
  const rows = await db(env)
    .prepare(
      `SELECT i.tenant_id FROM member_invitations i JOIN tenants t ON t.id=i.tenant_id
   WHERE i.email_hash=? AND i.claimed_user_id IS NULL AND i.expires_at>? AND t.status='active' ORDER BY i.created_at DESC LIMIT 20`,
    )
    .bind(emailHash, now)
    .all<{ tenant_id: string }>()
  for (const r of rows.results)
    await db(env).batch([
      // An existing membership keeps its role; the invitation never changes it.
      db(env)
        .prepare(
          `INSERT INTO memberships(tenant_id,user_id,role) SELECT i.tenant_id,?,i.role FROM member_invitations i JOIN tenants t ON t.id=i.tenant_id
     WHERE i.tenant_id=? AND i.email_hash=? AND i.claimed_user_id IS NULL AND i.expires_at>? AND t.status='active' ON CONFLICT DO NOTHING`,
        )
        .bind(userId, r.tenant_id, emailHash, now),
      db(env)
        .prepare(
          'UPDATE member_invitations SET claimed_user_id=? WHERE tenant_id=? AND email_hash=? AND claimed_user_id IS NULL AND EXISTS(SELECT 1 FROM memberships WHERE tenant_id=? AND user_id=?)',
        )
        .bind(userId, r.tenant_id, emailHash, r.tenant_id, userId),
      auditStatement(env, {
        tenantId: r.tenant_id,
        event: 'member_invitation_claimed',
        actorId: userId,
        result: 'joined',
      }),
    ])
  return rows.results[0]?.tenant_id ?? null
}
// Sign-in admission for an invited member: a pending invitation (at sign-in only) or a
// claimed one whose membership still exists. Removing the member revokes access.
export async function memberAdmitted(env: ManagedEnv, emailHash: string, allowPending: boolean): Promise<boolean> {
  return !!(await db(env)
    .prepare(
      `SELECT 1 FROM member_invitations i JOIN tenants t ON t.id=i.tenant_id WHERE i.email_hash=? AND t.status='active'
  AND ((?=1 AND i.claimed_user_id IS NULL AND i.expires_at>?) OR EXISTS(SELECT 1 FROM memberships m WHERE m.tenant_id=i.tenant_id AND m.user_id=i.claimed_user_id)) LIMIT 1`,
    )
    .bind(emailHash, allowPending ? 1 : 0, Date.now())
    .first())
}
