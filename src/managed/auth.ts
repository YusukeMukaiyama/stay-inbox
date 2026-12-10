import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { readJsonLimited } from '../http'
import { base64url, randomToken, hash, open, seal, unbase64 } from './crypto'
import { auditStatement, db, quota, requireRole } from './db'
import { admitIngress } from './ingress'
import { claimCustomerInvitations } from './assisted-setup'
import { claimMemberInvitations } from './member-invitations'
import { SHEETS_SCOPE, saveSheetsGrant } from './sheets-import'
import { UAT_SHEET_SCOPE, requireUatSheetAccess, uatSheetCoordinator } from './uat-sheets'
import { privateUserHashes, requireAllowedEmail } from './access'
import { initialNotificationSettings } from './notification-settings'
import { fail, Role, rpcOutcome, sendReleased, type ManagedEnv, type Auth } from './types'

const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), { timeoutDuration: 8000 })
const SESSION = '__Host-managed_session'
// Thirty days, so opening a LINE notification rarely needs a new sign-in. The session stays
// server-side: logout, member removal and the access list end it at the next request.
const SESSION_SECONDS = 30 * 86400
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/
const BROWSER = '__Host-managed_oauth'
const OAUTH_SECONDS = 600
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
]
function gmailScopes(env: ManagedEnv): string[] {
  return sendReleased(env) ? GMAIL_SCOPES : [GMAIL_SCOPES[0]]
}
export const Tokens = z.object({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  scope: z.string().optional(),
})
// A started sign-in or grant lives only in the browser that started it, sealed with the server
// keyring. Starting one writes nothing to shared storage, so no number of unauthenticated
// starts can fill a common table and block another person's sign-in.
const PendingOAuth = z
  .object({
    state_hash: z.string().length(43),
    kind: z.enum(['login', 'gmail']),
    tenant_id: z.string().max(64).nullable(),
    user_id: z.string().max(64).nullable(),
    session_hash: z.string().length(43).nullable(),
    purpose: z.literal('sheets').nullable(),
    uat_sheet: z.union([z.literal(0), z.literal(1)]),
    nonce: z.string().length(43),
    verifier: z.string().length(43),
    expires_at: z.number().int(),
  })
  .strict()
type PendingOAuth = z.infer<typeof PendingOAuth>
const PENDING_OAUTH_AAD = 'oauth-pending-v1'
const PENDING_OAUTH_MAX = 2048
async function sealPendingOAuth(env: ManagedEnv, pending: PendingOAuth): Promise<string> {
  return base64url(new TextEncoder().encode(await seal(env, PENDING_OAUTH_AAD, pending)))
}
// Null for anything this server did not seal, or that has expired.
export async function openPendingOAuth(env: ManagedEnv, value: string | null): Promise<PendingOAuth | null> {
  if (!value || value.length > PENDING_OAUTH_MAX || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  try {
    const pending = PendingOAuth.parse(await open(env, PENDING_OAUTH_AAD, new TextDecoder().decode(unbase64(value))))
    return pending.expires_at > Date.now() ? pending : null
  } catch {
    return null
  }
}
export function cookie(request: Request, name: string): string | null {
  return (
    request.headers
      .get('cookie')
      ?.split(';')
      .map(c => c.trim())
      .find(c => c.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? null
  )
}
function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}
export async function authenticate(
  request: Request,
  env: ManagedEnv,
  mutate = false,
  allowDeleting = false,
): Promise<Auth> {
  const token = cookie(request, SESSION)
  // Only the shape this server issues (randomToken) reaches the database.
  if (!token || !SESSION_TOKEN.test(token)) fail('authentication_required', 401)
  const sessionHash = await hash(token)
  const row = await db(env)
    .prepare(
      `SELECT s.tenant_id,s.user_id,s.csrf,m.role,u.email_cipher FROM sessions s
    JOIN memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id
    JOIN tenants t ON t.id=s.tenant_id
    JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND (t.status='active' OR (?=1 AND t.status='deleting' AND m.role='owner'))`,
    )
    .bind(sessionHash, Date.now(), allowDeleting ? 1 : 0)
    .first<{ tenant_id: string; user_id: string; csrf: string; role: string; email_cipher: string }>()
  if (!row) fail('authentication_required', 401)
  if (privateUserHashes(env) !== null)
    await requireAllowedEmail(env, z.email().parse(await open(env, `user:${row.user_id}`, row.email_cipher)))
  const auth: Auth = {
    tenantId: row.tenant_id,
    userId: row.user_id,
    csrf: row.csrf,
    role: Role.parse(row.role),
    sessionHash,
  }
  if (mutate && (request.headers.get('origin') !== env.APP_ORIGIN || request.headers.get('x-csrf-token') !== auth.csrf))
    fail('csrf_rejected', 403)
  if (!(await quota(env, auth.tenantId, `api:${auth.userId}`, 60, 1, new Date().toISOString().slice(0, 16))))
    fail('rate_limited', 429)
  return auth
}
// Reissue the cookie for the remaining server-side lifetime after a finite
// operator extension. This never renews the session in the database.
export async function remainingSessionCookie(request: Request, env: ManagedEnv, auth: Auth): Promise<string> {
  const token = cookie(request, SESSION)
  const row = await db(env)
    .prepare('SELECT expires_at FROM sessions WHERE token_hash=? AND user_id=? AND tenant_id=? AND expires_at>?')
    .bind(auth.sessionHash, auth.userId, auth.tenantId, Date.now())
    .first<{ expires_at: number }>()
  if (!token || !row) fail('authentication_required', 401)
  return setCookie(
    SESSION,
    token,
    Math.max(0, Math.min(SESSION_SECONDS, Math.floor((row.expires_at - Date.now()) / 1000))),
  )
}
export async function beginOAuth(
  request: Request,
  env: ManagedEnv,
  kind: 'login' | 'gmail' | 'sheets' | 'uat-sheet',
  auth?: Auth,
): Promise<Response> {
  if (
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.TOKEN_KEYRING ||
    !/^https:\/\//.test(env.APP_ORIGIN) ||
    env.APP_ORIGIN.includes('.invalid')
  )
    fail('oauth_not_configured', 503)
  privateUserHashes(env)
  if (kind !== 'login') {
    if (!auth) fail('authentication_required', 401)
    requireRole(auth, ['owner'])
    if (kind === 'uat-sheet') await requireUatSheetAccess(env, auth)
  }
  await admitIngress(request, env, 'oauth')
  const state = randomToken(),
    nonce = randomToken(),
    verifier = randomToken()
  const browser = await sealPendingOAuth(env, {
    state_hash: await hash(state),
    kind: kind === 'sheets' || kind === 'uat-sheet' ? 'gmail' : kind,
    tenant_id: auth?.tenantId ?? null,
    user_id: auth?.userId ?? null,
    session_hash: auth?.sessionHash ?? null,
    purpose: kind === 'sheets' || kind === 'uat-sheet' ? 'sheets' : null,
    uat_sheet: kind === 'uat-sheet' ? 1 : 0,
    nonce,
    verifier,
    expires_at: Date.now() + OAUTH_SECONDS * 1000,
  })
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  const scopes = [
    'openid',
    'email',
    ...(kind === 'gmail'
      ? gmailScopes(env)
      : kind === 'sheets'
        ? [SHEETS_SCOPE]
        : kind === 'uat-sheet'
          ? [UAT_SHEET_SCOPE]
          : []),
  ]
  const params: Record<string, string> = {
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.APP_ORIGIN}/auth/callback`,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    nonce,
    code_challenge: await hash(verifier),
    code_challenge_method: 'S256',
    // Sign-in reuses the browser's Google session; the account chooser appears when asked
    // for (or when several accounts are signed in). Mailbox grants always ask for consent.
    ...(kind !== 'login'
      ? { prompt: 'consent' }
      : new URL(request.url).searchParams.get('account') === 'choose'
        ? { prompt: 'select_account' }
        : {}),
  }
  if (kind !== 'login') params.access_type = 'offline'
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return new Response(null, {
    status: 303,
    headers: {
      location: url.toString(),
      'set-cookie': setCookie(BROWSER, browser, OAUTH_SECONDS),
      'cache-control': 'no-store',
    },
  })
}
export async function verifyGoogleIdentity(idToken: string, clientId: string, nonce: string) {
  const { payload } = await jwtVerify(idToken, JWKS, {
    audience: clientId,
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    algorithms: ['RS256'],
    maxTokenAge: '10m',
  })
  if (payload.nonce !== nonce || payload.email_verified !== true || typeof payload.email !== 'string' || !payload.sub)
    fail('oidc_identity_rejected', 401)
  return { sub: payload.sub, email: z.email().parse(payload.email).toLowerCase() }
}
export async function callback(request: Request, env: ManagedEnv): Promise<Response> {
  const url = new URL(request.url),
    state = url.searchParams.get('state'),
    code = url.searchParams.get('code'),
    browser = cookie(request, BROWSER)
  if (!state || state.length > 100 || !browser || !code || code.length > 4096 || url.searchParams.has('error'))
    fail('oauth_callback_rejected', 400)
  const stateHash = await hash(state)
  const row = await openPendingOAuth(env, browser)
  if (!row || row.state_hash !== stateHash) fail('oauth_state_rejected', 401)
  let auth: Auth | undefined
  if (row.kind === 'gmail') {
    auth = await authenticate(request, env)
    requireRole(auth, ['owner'])
    if (row.session_hash !== auth.sessionHash || row.user_id !== auth.userId || row.tenant_id !== auth.tenantId)
      fail('oauth_session_mismatch', 403)
  }
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
      code,
      code_verifier: row.verifier,
      grant_type: 'authorization_code',
      redirect_uri: `${env.APP_ORIGIN}/auth/callback`,
    }),
  })
  if (!response.ok) fail('oauth_exchange_failed', 503)
  // Each state is redeemed once. Only a code Google accepted reaches this write, so an
  // unauthenticated caller cannot add rows without completing a real Google sign-in.
  const redeemed = await db(env)
    .prepare('INSERT INTO oauth_redeemed_states(state_hash,expires_at) VALUES(?,?) ON CONFLICT DO NOTHING')
    .bind(stateHash, row.expires_at)
    .run()
  if (redeemed.meta.changes !== 1) fail('oauth_state_rejected', 401)
  const tokens = Tokens.parse(await readJsonLimited(response, 24000))
  if (!tokens.id_token) fail('oidc_token_missing', 401)
  const identity = await verifyGoogleIdentity(tokens.id_token, env.GOOGLE_CLIENT_ID, row.nonce)
  await requireAllowedEmail(env, identity.email, row.kind === 'login')
  if (row.kind === 'login') return login(env, identity)
  if (!auth) fail('authentication_required', 401)
  const granted = tokens.scope?.split(' ') ?? []
  if (row.purpose === 'sheets') {
    if (!granted.includes(row.uat_sheet ? UAT_SHEET_SCOPE : SHEETS_SCOPE) || !tokens.refresh_token)
      fail('sheets_permission_incomplete', 400)
    // Bind the grant to the authenticated identity, not another account chosen in Google.
    const user = await db(env)
      .prepare('SELECT google_sub FROM users WHERE id=?')
      .bind(auth.userId)
      .first<{ google_sub: string }>()
    if (user?.google_sub !== identity.sub) fail('sheets_identity_mismatch', 403)
    if (row.uat_sheet) {
      await requireUatSheetAccess(env, auth)
      rpcOutcome(await uatSheetCoordinator(env, auth.tenantId).configureUatSheet(auth, 'connect', tokens.refresh_token))
    } else await saveSheetsGrant(env, auth, tokens.refresh_token)
    return new Response(null, {
      status: 303,
      headers: {
        location: env.APP_ORIGIN + (row.uat_sheet ? '/?view=connections' : '/?view=properties'),
        'set-cookie': setCookie(BROWSER, '', 0),
      },
    })
  }
  if (!tokens.refresh_token || !gmailScopes(env).every(s => granted.includes(s)))
    fail('gmail_permission_incomplete', 400)
  // A prior broad grant must be revoked and reconnected, never silently retained in a read-only pilot.
  if (
    !sendReleased(env) &&
    granted.some(
      s =>
        (s.startsWith('https://www.googleapis.com/auth/gmail.') && s !== GMAIL_SCOPES[0]) ||
        s === 'https://mail.google.com/',
    )
  )
    fail('gmail_permission_excessive', 400)
  // Gmail profile proves that the authenticated identity corresponds to the granted mailbox.
  const profileResponse = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: `Bearer ${tokens.access_token}` },
    signal: AbortSignal.timeout(10000),
    redirect: 'manual',
  })
  if (!profileResponse.ok) fail('gmail_profile_failed', 503)
  const profile = z.object({ emailAddress: z.email() }).parse(await readJsonLimited(profileResponse, 4000))
  if (profile.emailAddress.toLowerCase() !== identity.email) fail('gmail_identity_mismatch', 403)
  const existing = await db(env)
    .prepare('SELECT id,tenant_id,status FROM connections WHERE google_sub=? OR email_hash=?')
    .bind(identity.sub, await hash(identity.email))
    .first<{ id: string; tenant_id: string; status: string }>()
  if (existing && existing.tenant_id !== auth.tenantId) fail('gmail_already_connected', 409)
  if (existing) {
    // All token replacements go through the same mailbox coordinator as sends/refreshes.
    rpcOutcome(
      await env.MAILBOX.getByName(existing.id, { locationHint: 'apac-ne' }).reconnect(
        auth,
        tokens.refresh_token,
        identity.email,
      ),
    )
  } else {
    const id = crypto.randomUUID()
    const cipher = await seal(env, `token:${auth.tenantId}:${id}`, { refresh_token: tokens.refresh_token })
    const emailCipher = await seal(env, `email:${auth.tenantId}:${id}`, identity.email)
    const inserted = await db(env).batch([
      db(env)
        .prepare(
          `INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,created_at)
        SELECT ?,?,?,?,?,?,'active',? FROM tenants WHERE id=? AND status='active'`,
        )
        .bind(
          id,
          auth.tenantId,
          identity.sub,
          await hash(identity.email),
          emailCipher,
          cipher,
          Date.now(),
          auth.tenantId,
        ),
      auditStatement(env, {
        tenantId: auth.tenantId,
        connectionId: id,
        event: 'gmail_connected',
        actorId: auth.userId,
        result: 'active',
      }),
    ])
    if (inserted[0].meta.changes !== 1) fail('organization_unavailable', 409)
    await env.JOBS.send({ connectionId: id })
  }
  return new Response(null, {
    status: 303,
    headers: { location: `${env.APP_ORIGIN}/`, 'set-cookie': setCookie(BROWSER, '', 0) },
  })
}
async function login(env: ManagedEnv, identity: { sub: string; email: string }): Promise<Response> {
  let user = await db(env).prepare('SELECT id FROM users WHERE google_sub=?').bind(identity.sub).first<{ id: string }>()
  if (!user) {
    const id = crypto.randomUUID()
    await db(env)
      .prepare('INSERT INTO users(id,google_sub,email_cipher,created_at) VALUES(?,?,?,?)')
      .bind(id, identity.sub, await seal(env, `user:${id}`, identity.email), Date.now())
      .run()
    user = { id }
  }
  // Both kinds are claimed; the session opens the organization the person was invited to.
  const customerTenant = await claimCustomerInvitations(env, user.id, identity.email),
    memberTenant = await claimMemberInvitations(env, user.id, identity.email),
    invitedTenant = customerTenant ?? memberTenant
  if (!(await db(env).prepare('SELECT 1 FROM memberships WHERE user_id=? LIMIT 1').bind(user.id).first())) {
    const tenant = crypto.randomUUID(),
      now = Date.now()
    await db(env).batch([
      db(env).prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').bind(tenant, 'My organization', now),
      db(env).prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')").bind(tenant, user.id),
      initialNotificationSettings(env, tenant, now),
    ])
  }
  const membership = await db(env)
    .prepare(
      "SELECT m.tenant_id FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.user_id=? AND t.status='active' ORDER BY CASE WHEN m.tenant_id=? THEN 0 ELSE 1 END,m.tenant_id LIMIT 1",
    )
    .bind(user.id, invitedTenant ?? '')
    .first<{ tenant_id: string }>()
  if (!membership) fail('membership_required', 403)
  const token = randomToken()
  await db(env)
    .prepare('INSERT INTO sessions(token_hash,user_id,tenant_id,csrf,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(token), user.id, membership.tenant_id, randomToken(), Date.now() + SESSION_SECONDS * 1000)
    .run()
  const headers = new Headers({ location: `${env.APP_ORIGIN}/` })
  headers.append('set-cookie', setCookie(SESSION, token, SESSION_SECONDS))
  headers.append('set-cookie', setCookie(BROWSER, '', 0))
  return new Response(null, { status: 303, headers })
}
export async function logout(env: ManagedEnv, auth: Auth): Promise<Response> {
  await db(env).prepare('DELETE FROM sessions WHERE token_hash=?').bind(auth.sessionHash).run()
  return new Response(null, { status: 204, headers: { 'set-cookie': setCookie(SESSION, '', 0) } })
}
