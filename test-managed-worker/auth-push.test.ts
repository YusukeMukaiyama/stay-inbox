import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair, exportJWK, SignJWT, type CryptoKey } from 'jose'
import { cfg, ids, seed } from './fixtures'
import worker from '../src/managed/index'
import { base64url, hash } from '../src/managed/crypto'
import { GMAIL_SCOPES, openPendingOAuth } from '../src/managed/auth'
import type { ManagedEnv } from '../src/managed/types'

let privateKey: CryptoKey, publicJwk: Record<string, unknown>
beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  privateKey = pair.privateKey
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'local-synthetic-key', alg: 'RS256', use: 'sig' }
})
beforeEach(async () => {
  await seed()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
async function signed(payload: Record<string, unknown>, audience = cfg.GOOGLE_CLIENT_ID) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'local-synthetic-key' })
    .setIssuer('https://accounts.google.com')
    .setAudience(typeof payload.aud === 'string' ? payload.aud : audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey)
}
async function start(kind: 'login' | 'gmail' = 'gmail', runtime = cfg) {
  const response =
    kind === 'gmail'
      ? await worker.fetch(
          new Request(cfg.APP_ORIGIN + '/api/gmail/connect', {
            method: 'POST',
            headers: {
              cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
              origin: cfg.APP_ORIGIN,
              'x-csrf-token': 'csrf-owner',
            },
          }),
          runtime,
        )
      : await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), runtime)
  const location =
    kind === 'gmail'
      ? ((await response.json()) as { authorizationUrl: string }).authorizationUrl
      : response.headers.get('location')!
  const url = new URL(location),
    state = url.searchParams.get('state')!,
    browser = response.headers.get('set-cookie')!.match(/__Host-managed_oauth=([^;]+)/)![1]
  return {
    url,
    state,
    browser,
    nonce: url.searchParams.get('nonce')!,
    request: () =>
      new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic-code&state=' + state, {
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000; __Host-managed_oauth=' + browser,
        },
      }),
  }
}
async function oidcProvider(nonce: string, override: Record<string, unknown> = {}, scopes = GMAIL_SCOPES.join(' ')) {
  const idToken = await signed({
    sub: 'mail-sub',
    email: 'host@example.test',
    email_verified: true,
    nonce,
    ...override,
  })
  return vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init),
        url = new URL(request.url)
      if (url.pathname === '/oauth2/v3/certs')
        return Response.json({ keys: [publicJwk] }, { headers: { 'cache-control': 'max-age=0' } })
      if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token')
        return Response.json({
          access_token: 'synthetic',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'synthetic-new-refresh',
          scope: scopes,
          id_token: idToken,
        })
      if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: 'host@example.test' })
      throw new Error('unexpected_external_request')
    }),
  )
}
describe('OAuth code flow and current authorization', () => {
  it('rejects non-invited Google login before creating any user, tenant or session', async () => {
    const runtime = {
      ...cfg,
      ACCESS_MODE: 'private',
      PRIVATE_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
      DELIVERY_MODE: 'draft_only',
    }
    const before = await env.DB.prepare(
      'SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM tenants) AS tenants,(SELECT COUNT(*) FROM sessions) AS sessions',
    ).first()
    const s = await start('login', runtime)
    await oidcProvider(s.nonce, { sub: 'outsider', email: 'outsider@example.test' })
    const response = await worker.fetch(s.request(), runtime)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'private_access_denied' })
    expect(
      await env.DB.prepare(
        'SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM tenants) AS tenants,(SELECT COUNT(*) FROM sessions) AS sessions',
      ).first(),
    ).toEqual(before)
  })
  it('joins a pre-provisioned customer on verified Google login, without creating a duplicate organization', async () => {
    const email = 'invited@example.test',
      tenant = crypto.randomUUID(),
      runtime = {
        ...cfg,
        ACCESS_MODE: 'private',
        PRIVATE_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
      }
    const { seal } = await import('../src/managed/crypto')
    await env.DB.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)')
      .bind(tenant, 'Prepared', Date.now())
      .run()
    await env.DB.prepare(
      'INSERT INTO customer_invitations(tenant_id,email_hash,email_cipher,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?)',
    )
      .bind(
        tenant,
        await hash(email),
        await seal(cfg, `invitation:${tenant}:${await hash(email)}`, email),
        ids.user,
        Date.now() + 86400000,
        Date.now(),
      )
      .run()
    const s = await start('login', runtime)
    await oidcProvider(s.nonce, { sub: 'new-invited-sub', email })
    const r = await worker.fetch(s.request(), runtime)
    expect(r.status).toBe(303)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tenants').first()).toEqual({ n: 3 })
    const session = r.headers.get('set-cookie')!.match(/__Host-managed_session=([^;]+)/)![1]
    expect(
      await env.DB.prepare('SELECT tenant_id FROM sessions WHERE token_hash=?')
        .bind(await hash(session))
        .first(),
    ).toEqual({ tenant_id: tenant })
  })
  it('stores a Sheets-only grant for the current identity without changing any Gmail token', async () => {
    const response = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/api/sheets/connect', {
        method: 'POST',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
        },
      }),
      cfg,
    )
    const { authorizationUrl } = (await response.json()) as { authorizationUrl: string },
      u = new URL(authorizationUrl),
      state = u.searchParams.get('state')!,
      browser = response.headers.get('set-cookie')!.match(/__Host-managed_oauth=([^;]+)/)![1]
    const nonce = u.searchParams.get('nonce')!
    const before = await env.DB.prepare('SELECT token_cipher FROM connections WHERE id=?').bind(ids.connection).first()
    await oidcProvider(
      nonce,
      { sub: 'user-sub', email: 'owner@example.test' },
      'openid email https://www.googleapis.com/auth/spreadsheets.readonly',
    )
    const r = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic&state=' + state, {
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000; __Host-managed_oauth=' + browser,
        },
      }),
      cfg,
    )
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toContain('?view=properties')
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM sheets_connections WHERE tenant_id=? AND user_id=?')
        .bind(ids.tenant, ids.user)
        .first(),
    ).toEqual({ n: 1 })
    expect(
      await env.DB.prepare('SELECT token_cipher FROM connections WHERE id=?').bind(ids.connection).first(),
    ).toEqual(before)
  })
  it('requests only read access in draft-only delivery mode despite open legacy send flags', async () => {
    const runtime = { ...cfg, DELIVERY_MODE: 'draft_only' },
      s = await start('gmail', runtime)
    expect(s.url.searchParams.get('scope')!.split(' ')).toEqual(['openid', 'email', GMAIL_SCOPES[0]])
  })
  it('connects a read-only Gmail grant without requesting or requiring send permission', async () => {
    const runtime = { ...cfg, GMAIL_ACCESS_MODE: 'readonly', SEND_ENABLED: 'false' }
    const s = await start('gmail', runtime)
    expect(s.url.searchParams.get('scope')!.split(' ')).toEqual([
      'openid',
      'email',
      'https://www.googleapis.com/auth/gmail.readonly',
    ])
    await oidcProvider(s.nonce, {}, 'openid email https://www.googleapis.com/auth/gmail.readonly')
    expect((await worker.fetch(s.request(), runtime)).status).toBe(303)
  })
  it('does not request write scopes when the access mode is missing, unknown, or send is stopped', async () => {
    for (const runtime of [
      { ...cfg, GMAIL_ACCESS_MODE: '' },
      { ...cfg, GMAIL_ACCESS_MODE: 'unknown' },
      { ...cfg, GMAIL_ACCESS_MODE: 'send', SEND_ENABLED: 'false' },
    ]) {
      const s = await start('gmail', runtime)
      expect(s.url.searchParams.get('scope')).not.toContain('gmail.send')
    }
  })
  it.each([
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://mail.google.com/',
  ])('rejects excess Gmail privilege in a read-only pilot: %s', async excess => {
    const runtime = { ...cfg, GMAIL_ACCESS_MODE: 'readonly' },
      s = await start('gmail', runtime)
    const before = await env.DB.prepare('SELECT token_cipher FROM connections WHERE id=?').bind(ids.connection).first()
    await oidcProvider(s.nonce, {}, 'https://www.googleapis.com/auth/gmail.readonly ' + excess)
    const response = await worker.fetch(s.request(), runtime)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'gmail_permission_excessive' })
    expect(
      await env.DB.prepare('SELECT token_cipher FROM connections WHERE id=?').bind(ids.connection).first(),
    ).toEqual(before)
  })
  it('creates one-time browser-bound state, nonce and PKCE with minimal Gmail scopes', async () => {
    const s = await start(),
      params = s.url.searchParams
    expect(params.get('code_challenge_method')).toBe('S256')
    expect(params.get('access_type')).toBe('offline')
    expect(params.get('scope')!.split(' ')).toEqual(['openid', 'email', ...GMAIL_SCOPES])
    expect(params.get('scope')).not.toMatch(/gmail\.(compose|modify)/)
    // The pending state lives only in the sealed browser cookie; nothing shared is written.
    const pending = await openPendingOAuth(cfg, s.browser)
    expect(pending).toMatchObject({
      state_hash: await hash(s.state),
      kind: 'gmail',
      tenant_id: ids.tenant,
      user_id: ids.user,
      nonce: s.nonce,
    })
    expect(params.get('code_challenge')).toBe(await hash(pending!.verifier))
    expect(s.browser).not.toContain(s.nonce)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).toEqual({ n: 0 })
  })
  it('rejects a sealed cookie from another start, or one that has expired, before any token exchange', async () => {
    const first = await start('login'),
      second = await start('login'),
      f = vi.fn<typeof fetch>(async () => {
        throw new Error('must_not_exchange')
      })
    vi.stubGlobal('fetch', f)
    const swapped = new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic-code&state=' + first.state, {
      headers: { cookie: '__Host-managed_oauth=' + second.browser },
    })
    expect((await worker.fetch(swapped, cfg)).status).toBe(401)
    vi.useFakeTimers({ now: Date.now() + 601000, toFake: ['Date'] })
    try {
      expect((await worker.fetch(first.request(), cfg)).status).toBe(401)
    } finally {
      vi.useRealTimers()
    }
    expect(f).not.toHaveBeenCalled()
  })
  it('rejects wrong browser before exchanging any token', async () => {
    const s = await start(),
      f = vi.fn<typeof fetch>(async () => {
        throw new Error('must_not_exchange')
      })
    vi.stubGlobal('fetch', f)
    const r = await worker.fetch(
      new Request(s.request(), {
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000; __Host-managed_oauth=wrong',
        },
      }),
      cfg,
    )
    expect(r.status).toBe(401)
    expect(f).not.toHaveBeenCalled()
  })
  it('rechecks owner role at callback before token exchange', async () => {
    const s = await start()
    await env.DB.prepare("UPDATE memberships SET role='viewer' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.user)
      .run()
    const f = vi.fn<typeof fetch>(async () => {
      throw new Error('must_not_exchange')
    })
    vi.stubGlobal('fetch', f)
    expect((await worker.fetch(s.request(), cfg)).status).toBe(403)
    expect(f).not.toHaveBeenCalled()
  })
  it('reconnects authenticated mailbox through the serialized coordinator', async () => {
    const s = await start()
    await oidcProvider(s.nonce)
    expect((await worker.fetch(s.request(), cfg)).status).toBe(303)
    expect((await worker.fetch(s.request(), cfg)).status).toBe(401)
    expect(
      await env.DB.prepare('SELECT status,token_cipher FROM connections WHERE id=?').bind(ids.connection).first(),
    ).toMatchObject({ status: 'active' })
  })
  it.each([{ nonce: 'wrong-nonce' }, { email_verified: false }, { email: 'different@example.test' }])(
    'rejects identity mismatch %j',
    async override => {
      const s = await start()
      await oidcProvider(s.nonce, override)
      expect((await worker.fetch(s.request(), cfg)).status).toBeGreaterThanOrEqual(400)
      expect((await worker.fetch(s.request(), cfg)).status).toBe(401)
    },
  )
  it('rejects connecting a mailbox already owned by another organization', async () => {
    const s = await start()
    await env.DB.prepare('DELETE FROM thread_bindings').run()
    await env.DB.prepare('UPDATE connections SET tenant_id=? WHERE id=?').bind(ids.other, ids.connection).run()
    await oidcProvider(s.nonce)
    const r = await worker.fetch(s.request(), cfg)
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'gmail_already_connected' })
  })
  it('an invited member joins the existing organization with the invited role and no organization of their own', async () => {
    const email = 'friend@example.test',
      runtime = {
        ...cfg,
        ACCESS_MODE: 'private',
        PRIVATE_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
      }
    const { seal } = await import('../src/managed/crypto')
    await env.DB.prepare(
      'INSERT INTO member_invitations(tenant_id,email_hash,email_cipher,role,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
    )
      .bind(
        ids.tenant,
        await hash(email),
        await seal(cfg, `member-invitation:${ids.tenant}:${await hash(email)}`, email),
        'reviewer',
        ids.user,
        Date.now() + 86400000,
        Date.now(),
      )
      .run()
    const tenants = await env.DB.prepare('SELECT COUNT(*) AS n FROM tenants').first()
    const s = await start('login', runtime)
    await oidcProvider(s.nonce, { sub: 'friend-sub', email })
    const r = await worker.fetch(s.request(), runtime)
    expect(r.status).toBe(303)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tenants').first()).toEqual(tenants)
    const session = r.headers.get('set-cookie')!.match(/__Host-managed_session=([^;]+)/)![1]
    const joined = await env.DB.prepare(
      'SELECT s.tenant_id,m.role FROM sessions s JOIN memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id WHERE s.token_hash=?',
    )
      .bind(await hash(session))
      .first()
    expect(joined).toEqual({ tenant_id: ids.tenant, role: 'reviewer' })
    // The invitation admits the person only, never the person's Gmail for intake.
    const { requireAllowedHash } = await import('../src/managed/access')
    await expect(requireAllowedHash(runtime, await hash(email))).rejects.toThrow('private_access_denied')
  })
  it('signs in with the browser Google session and shows the account chooser only when asked', async () => {
    expect((await start('login')).url.searchParams.has('prompt')).toBe(false)
    const chooser = await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login?account=choose'), cfg)
    expect(new URL(chooser.headers.get('location')!).searchParams.get('prompt')).toBe('select_account')
    // Granting Gmail always shows Google's consent screen.
    expect((await start('gmail')).url.searchParams.get('prompt')).toBe('consent')
  })
  it('login creates owner organization and secure hashed session', async () => {
    const s = await start('login')
    await oidcProvider(s.nonce, { sub: 'new-person', email: 'new@example.test' })
    const r = await worker.fetch(s.request(), cfg)
    expect(r.status).toBe(303)
    const cookies = r.headers.get('set-cookie')!
    expect(cookies).toContain('Secure')
    expect(cookies).toContain('HttpOnly')
    expect(cookies).toContain('SameSite=Lax')
    // Thirty days, so a LINE notification opens without signing in each day.
    expect(cookies).toContain('__Host-managed_session=')
    expect(cookies).toMatch(/__Host-managed_session=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000/)
    const token = cookies.match(/__Host-managed_session=([^;]+)/)![1]
    const saved = await env.DB.prepare('SELECT expires_at,tenant_id FROM sessions WHERE token_hash=?')
      .bind(await hash(token))
      .first<{ expires_at: number; tenant_id: string }>()
    expect(saved!.expires_at - Date.now()).toBeGreaterThan(29.9 * 86400000)
    expect(saved!.expires_at - Date.now()).toBeLessThanOrEqual(30 * 86400000)
    expect(
      await env.DB.prepare('SELECT revision,enabled FROM notification_settings WHERE tenant_id=?')
        .bind(saved!.tenant_id)
        .first(),
    ).toEqual({ revision: 0, enabled: 0 })
    expect(
      await env.DB.prepare('SELECT token_hash FROM sessions WHERE token_hash=?')
        .bind(await hash(token))
        .first(),
    ).toBeTruthy()
    expect(await env.DB.prepare('SELECT token_hash FROM sessions WHERE token_hash=?').bind(token).first()).toBeNull()
  })
})
describe('signed Pub/Sub trust boundary', () => {
  async function push(
    override: Record<string, unknown> = {},
    subscription = cfg.PUBSUB_SUBSCRIPTION,
    email = 'host@example.test',
    queueFails = false,
    payloadOverride: Record<string, unknown> = {},
  ) {
    const token = await signed(
      { sub: 'push-service', email: cfg.PUBSUB_SERVICE_ACCOUNT, email_verified: true, ...override },
      cfg.PUBSUB_AUDIENCE,
    )
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({ keys: [publicJwk] }, { headers: { 'cache-control': 'max-age=0' } }),
      ),
    )
    const send = vi.fn(async () => {
      if (queueFails) throw new Error('queue_unavailable')
    })
    const local = { ...cfg, JOBS: { send } as unknown as Queue } satisfies ManagedEnv
    const body = {
      subscription,
      message: {
        messageId: 'notification',
        publishTime: '2026-10-01T00:00:00Z',
        data: base64url(
          new TextEncoder().encode(
            JSON.stringify({
              emailAddress: email,
              historyId: '999',
              tenantId: ids.other,
              to: 'evil@example.test',
              ...payloadOverride,
            }),
          ),
        ),
      },
    }
    const response = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/webhooks/gmail', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      local,
    )
    return { response, send }
  }
  it('enqueues registered connection only and never trusts injected tenant/history/destination', async () => {
    const { response, send } = await push()
    expect(response.status).toBe(204)
    expect(send).toHaveBeenCalledExactlyOnceWith({ connectionId: ids.connection })
  })
  it('logs publication-to-accept timing only after a verified push has durably queued', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { response } = await push()
    expect(response.status).toBe(204)
    const rows = log.mock.calls.map(a => JSON.parse(String(a[0]))).filter(r => r.event === 'managed_pipeline')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      stage: 'push_accepted',
      mailboxRef: await hash(ids.connection),
      publishedAtMs: Date.parse('2026-10-01T00:00:00Z'),
      atMs: expect.any(Number),
      publishToAcceptMs: expect.any(Number),
    })
    expect(rows[0].receivedAtMs).toBeUndefined()
    expect(JSON.stringify(rows)).not.toMatch(/host@example|evil@example|Bearer|"pubsubMessageId"|"historyId"/)
    log.mockClear()
    expect((await push({}, undefined, undefined, true)).response.status).toBe(503)
    expect(log).not.toHaveBeenCalled()
    expect((await push({ email_verified: false })).response.status).toBe(401)
    expect(log).not.toHaveBeenCalled()
  })
  it('accepts a signed integer history ID while keeping the verified mailbox as the only routing identity', async () => {
    const { response, send } = await push({}, undefined, 'host@example.test', false, { historyId: 9876543210 })
    expect(response.status).toBe(204)
    expect(send).toHaveBeenCalledExactlyOnceWith({ connectionId: ids.connection })
  })
  it.each([
    { email: 'wrong@test.iam.gserviceaccount.com' },
    { email_verified: false },
    { aud: 'https://evil.example' },
  ])('rejects signed wrong identity %j', async override => {
    const { response, send } = await push(override)
    expect(response.status).toBe(401)
    expect(send).not.toHaveBeenCalled()
  })
  it('rejects unrelated subscription even with valid signature', async () => {
    const { response, send } = await push({}, 'projects/test/subscriptions/other')
    expect(response.status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })
  it('acknowledges unconnected mailboxes without exposing their existence or creating work', async () => {
    const { response, send } = await push({}, undefined, 'other@example.test')
    expect(response.status).toBe(204)
    expect(send).not.toHaveBeenCalled()
  })
  it('does not acknowledge notification when durable enqueue fails', async () => {
    const { response } = await push({}, undefined, undefined, true)
    expect(response.status).toBe(503)
  })
  it('identifies a rejected notification field without logging its value, mailbox or credentials', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { response, send } = await push({}, undefined, 'host@example.test', false, {
      historyId: 'private-invalid-history',
    })
    expect(response.status).toBe(400)
    expect(send).not.toHaveBeenCalled()
    const lines = warn.mock.calls.map(args => JSON.parse(String(args[0])))
    expect(lines).toContainEqual({
      event: 'managed_push_format_rejected',
      issues: [{ field: 'historyId', code: 'invalid_format' }],
    })
    const log = JSON.stringify(lines)
    for (const privateValue of ['private-invalid-history', 'host@example.test', 'Bearer', 'evil@example.test'])
      expect(log).not.toContain(privateValue)
  })
})

it('reissues only the remaining server-side session lifetime and never revives an expired session', async () => {
  const expiry = Date.now() + 23 * 86400000
  await env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?')
    .bind(expiry, await hash('session-owner-00000000000000000000000000000'))
    .run()
  const request = () =>
    worker.fetch(
      new Request(cfg.APP_ORIGIN + '/api/me', {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      cfg,
    )
  const response = await request()
  expect(response.status).toBe(200)
  const age = Number(response.headers.get('set-cookie')!.match(/Max-Age=(\d+)/)![1])
  expect(age).toBeGreaterThan(22.9 * 86400)
  expect(age).toBeLessThanOrEqual(23 * 86400)
  expect(
    (await env.DB.prepare('SELECT expires_at FROM sessions WHERE token_hash=?')
      .bind(await hash('session-owner-00000000000000000000000000000'))
      .first<{ expires_at: number }>())!.expires_at,
  ).toBe(expiry)
  await env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?')
    .bind(Date.now() - 1, await hash('session-owner-00000000000000000000000000000'))
    .run()
  const expired = await request()
  expect(expired.status).toBe(401)
  expect(expired.headers.has('set-cookie')).toBe(false)
})
