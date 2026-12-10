import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi, describe } from 'vitest'
import { cfg, ids, seed, seedInbox, seedRoutedLine } from './fixtures'
import worker from '../src/managed/index'
import { hash } from '../src/managed/crypto'
import { requireAllowedEmail } from '../src/managed/access'
import { claimMemberInvitations } from '../src/managed/member-invitations'
import type { ManagedEnv } from '../src/managed/types'
import type { MemberDto, MemberInvitationDto, StatusDto, ConnectionDto } from '../src/managed/ui-contracts'

// The friend alpha: the operator invites the property owner into the existing organization,
// and every member can see whether intake is running without seeing addresses or recipients.
let runtime: ManagedEnv
beforeEach(async () => {
  await seed('draft_only')
  runtime = {
    ...cfg,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(await Promise.all(['owner@example.test', 'viewer@example.test'].map(hash))),
    OPERATOR_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
async function call(path: string, method = 'GET', body?: unknown, viewer = false, local = runtime) {
  return worker.fetch(
    new Request(cfg.APP_ORIGIN + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  )
}
describe('member invitations', () => {
  it('lets only the operator invite while access is private, and never as an owner', async () => {
    expect(
      (await call('/api/members/invitations', 'POST', { email: 'friend@example.test', role: 'reviewer' }, true)).status,
    ).toBe(403)
    const notOperator = { ...runtime, OPERATOR_USER_HASHES: JSON.stringify([await hash('someone@example.test')]) }
    expect(
      (
        await call(
          '/api/members/invitations',
          'POST',
          { email: 'friend@example.test', role: 'reviewer' },
          false,
          notOperator,
        )
      ).status,
    ).toBe(403)
    expect(
      (await call('/api/members/invitations', 'POST', { email: 'friend@example.test', role: 'owner' })).status,
    ).toBe(400)
    const r = await call('/api/members/invitations', 'POST', { email: 'Friend@Example.test', role: 'reviewer' })
    expect(r.status).toBe(200)
    const list = (await (await call('/api/members/invitations')).json()) as MemberInvitationDto[]
    expect(list).toMatchObject([{ email: 'friend@example.test', role: 'reviewer', claimed: false }])
    expect(list[0].id).toBe(await hash('friend@example.test'))
    expect((await call('/api/members/invitations', 'GET', undefined, true)).status).toBe(403)
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='member_invited'").first()).toEqual(
      { n: 1 },
    )
  })
  it('admits a pending invitation only at sign-in, then only while the membership exists', async () => {
    await call('/api/members/invitations', 'POST', { email: 'friend@example.test', role: 'reviewer' })
    await requireAllowedEmail(runtime, 'friend@example.test', true)
    await expect(requireAllowedEmail(runtime, 'friend@example.test')).rejects.toThrow('private_access_denied')
    await expect(requireAllowedEmail(runtime, 'stranger@example.test', true)).rejects.toThrow('private_access_denied')
    const friend = crypto.randomUUID()
    await env.DB.prepare('INSERT INTO users(id,google_sub,email_cipher,created_at) VALUES(?,?,?,?)')
      .bind(friend, 'friend-sub', 'unused', Date.now())
      .run()
    expect(await claimMemberInvitations(runtime, friend, 'other@example.test')).toBeNull()
    expect(await claimMemberInvitations(runtime, friend, 'friend@example.test')).toBe(ids.tenant)
    expect(
      await env.DB.prepare('SELECT role FROM memberships WHERE tenant_id=? AND user_id=?')
        .bind(ids.tenant, friend)
        .first(),
    ).toEqual({ role: 'reviewer' })
    await requireAllowedEmail(runtime, 'friend@example.test')
    // A claimed invitation is not reissued or revoked; removing the member ends access.
    expect(
      (await call('/api/members/invitations', 'POST', { email: 'friend@example.test', role: 'viewer' })).status,
    ).toBe(409)
    expect((await call('/api/members/invitations/' + (await hash('friend@example.test')), 'DELETE', {})).status).toBe(
      404,
    )
    expect((await call('/api/members/' + friend, 'DELETE', {})).status).toBe(200)
    await expect(requireAllowedEmail(runtime, 'friend@example.test')).rejects.toThrow('private_access_denied')
    // The person can be invited again afterwards.
    expect(
      (await call('/api/members/invitations', 'POST', { email: 'friend@example.test', role: 'viewer' })).status,
    ).toBe(200)
  })
  it('expires and revokes unclaimed invitations', async () => {
    await call('/api/members/invitations', 'POST', { email: 'late@example.test', role: 'viewer' })
    await env.DB.prepare('UPDATE member_invitations SET expires_at=1').run()
    await expect(requireAllowedEmail(runtime, 'late@example.test', true)).rejects.toThrow('private_access_denied')
    await call('/api/members/invitations', 'POST', { email: 'revoked@example.test', role: 'viewer' })
    expect((await call('/api/members/invitations/' + (await hash('revoked@example.test')), 'DELETE', {})).status).toBe(
      200,
    )
    await expect(requireAllowedEmail(runtime, 'revoked@example.test', true)).rejects.toThrow('private_access_denied')
  })
  it('changes the role of a current member only; anyone else joins through an invitation', async () => {
    // Another person who has signed in to the service, but is not a member of this organization.
    const outsider = crypto.randomUUID()
    await env.DB.prepare('INSERT INTO users(id,google_sub,email_cipher,created_at) VALUES(?,?,?,?)')
      .bind(outsider, 'outsider-sub', 'unused', Date.now())
      .run()
    for (const role of ['viewer', 'reviewer', 'owner']) {
      const r = await call('/api/members', 'POST', { userId: outsider, role })
      expect(r.status).toBe(404)
      expect(await r.json()).toEqual({ error: 'member_invitation_required' })
    }
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM memberships WHERE user_id=?').bind(outsider).first(),
    ).toEqual({ n: 0 })
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='member_changed'").first()).toEqual(
      { n: 0 },
    )
    expect((await call('/api/members', 'POST', { userId: ids.viewer, role: 'reviewer' })).status).toBe(200)
    expect(
      await env.DB.prepare('SELECT role FROM memberships WHERE tenant_id=? AND user_id=?')
        .bind(ids.tenant, ids.viewer)
        .first(),
    ).toEqual({ role: 'reviewer' })
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='member_changed'").first()).toEqual(
      { n: 1 },
    )
  })
  it('shows member addresses to owners only', async () => {
    const owner = (await (await call('/api/members')).json()) as MemberDto[]
    expect(owner.find(m => m.user_id === ids.viewer)?.email).toBe('viewer@example.test')
    const viewer = (await (await call('/api/members', 'GET', undefined, true)).json()) as MemberDto[]
    expect(JSON.stringify(viewer)).not.toContain('@example.test')
  })
})
describe('intake status for every member', () => {
  it('tells a viewer the intake state and counts without addresses, recipients or the LINE account usage', async () => {
    await seedInbox('draft_only')
    const r = await call('/api/status', 'GET', undefined, true)
    expect(r.status).toBe(200)
    const s = (await r.json()) as StatusDto
    expect(s).toMatchObject({ gmail: 'ok', inbox: { open: 1, urgent: 0, drafts: 1 } })
    expect(s.lineMonth).toBeUndefined()
    const text = JSON.stringify(s)
    for (const hidden of ['@example.test', 'Guest', 'private-password', ids.connection])
      expect(text).not.toContain(hidden)
  })
  it('names a running window with its end, and a reconnect when Google withdrew access', async () => {
    const beta = {
      ...runtime,
      BETA_ENABLED: 'true',
      SEMANTIC_FAQ_ENABLED: 'true',
      DELIVERY_MODE: 'draft_only',
      GMAIL_ACCESS_MODE: 'readonly',
      SEND_ENABLED: 'false',
      AUTO_SEND_ENABLED: 'false',
      EXCEPTION_DRAFTS_ENABLED: 'false',
      LINE_NOTIFICATIONS_ENABLED: 'true',
      LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-line',
    }
    const now = Math.floor(Date.now() / 1000)
    await seedRoutedLine(beta)
    await env.DB.prepare('DELETE FROM notification_recipients WHERE tenant_id=?').bind(ids.tenant).run()
    await env.DB.prepare(
      'INSERT INTO mailbox_settings(tenant_id,connection_id,revision,enabled,run_id,started_at,ends_at,max_reads,max_jev,max_line) VALUES(?,?,1,1,?,?,?,30,120,70)',
    )
      .bind(ids.tenant, ids.connection, crypto.randomUUID(), now - 60, now + 3 * 86400)
      .run()
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        expect(new Request(input, init).headers.get('Authorization')).toBe('Bearer synthetic-routed-line')
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.href === 'https://api.line.me/v2/bot/message/quota')
          return Response.json({ type: 'limited', value: 200 })
        if (url.href === 'https://api.line.me/v2/bot/message/quota/consumption')
          return Response.json({ totalUsage: 57 })
        throw Error('unexpected_external_request')
      }),
    )
    const s = (await (await call('/api/status', 'GET', undefined, false, beta)).json()) as StatusDto
    expect(s).toMatchObject({
      intake: 'active',
      gmail: 'ok',
      // Not linked to a LINE recipient yet.
      line: 'not_linked',
      limits: { reads: 30, jev: 120, line: 70 },
      lineMonth: { used: 57, limit: 200 },
    })
    expect(s.endsAt! - Date.now()).toBeGreaterThan(2.9 * 86400000)
    await env.DB.prepare("UPDATE connections SET status='reconnect_required' WHERE id=?").bind(ids.connection).run()
    const reconnect = (await (await call('/api/status', 'GET', undefined, true, beta)).json()) as StatusDto
    expect(reconnect).toMatchObject({ intake: 'gmail_reconnect', gmail: 'reconnect_required' })
    expect(reconnect.lineMonth).toBeUndefined()
  })
})
it('shows the connected Gmail address to owners and only a masked form to other members', async () => {
  const owner = (await (await call('/api/connections')).json()) as ConnectionDto[]
  expect(owner[0].email).toBe('host@example.test')
  const viewer = (await (await call('/api/connections', 'GET', undefined, true)).json()) as ConnectionDto[]
  expect(viewer[0].email).toBe('h***@example.test')
})
it('counts an inquiry as opened when its own view opens, not when the list loads', async () => {
  await seedInbox('draft_only')
  expect((await call('/api/inbox')).status).toBe(200)
  expect(
    await env.DB.prepare('SELECT first_opened_at FROM inbox_metrics WHERE inbox_id=?').bind(ids.item).first(),
  ).toBeNull()
  expect((await call('/api/inbox/' + ids.item)).status).toBe(200)
  expect(
    await env.DB.prepare('SELECT first_opened_at IS NOT NULL AS opened FROM inbox_metrics WHERE inbox_id=?')
      .bind(ids.item)
      .first(),
  ).toEqual({ opened: 1 })
})
it('sends the same protective headers on the page, the API, errors and webhooks', async () => {
  const responses = [
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/'), runtime),
    await call('/api/status'),
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/api/inbox'), runtime),
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/webhooks/line', { method: 'POST', body: '{}' }), runtime),
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/missing'), runtime),
  ]
  expect(responses.map(r => r.status)).toEqual([200, 200, 401, 503, 404])
  for (const r of responses) {
    const csp = r.headers.get('content-security-policy')!
    for (const directive of ["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"])
      expect(csp).toContain(directive)
    expect(r.headers.get('strict-transport-security')).toContain('max-age=31536000')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('referrer-policy')).toBe('no-referrer')
    expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(r.headers.get('x-frame-options')).toBe('DENY')
    expect(r.headers.get('cache-control')).toBe('no-store')
  }
})
