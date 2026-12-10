import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { cfg, seed, ids, req } from './fixtures'
import { openPendingOAuth } from '../src/managed/auth'
import worker from '../src/managed/index'
import { hash, seal } from '../src/managed/crypto'
import { claimCustomerInvitations, requireSetupConfirmation } from '../src/managed/assisted-setup'
import { requireAllowedEmail, requireAllowedHash } from '../src/managed/access'
import { saveSheetsGrant } from '../src/managed/sheets-import'
import type { ManagedEnv } from '../src/managed/types'
let runtime: ManagedEnv
beforeEach(async () => {
  await seed('draft_only')
  runtime = { ...cfg, OPERATOR_USER_HASHES: JSON.stringify([await hash('owner@example.test')]) }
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
async function operator(path: string, method = 'GET', data?: unknown) {
  return worker.fetch(
    new Request(cfg.APP_ORIGIN + path, {
      method,
      headers: {
        cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': 'csrf-owner',
        'content-type': 'application/json',
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    }),
    runtime,
  )
}
it('only an explicitly configured operator provisions customers; it does not start intake', async () => {
  expect(
    (await req('/api/admin/customers', 'POST', { name: 'Customer', ownerEmail: 'guest@example.test' })).status,
  ).toBe(403)
  const r = await operator('/api/admin/customers', 'POST', { name: 'Customer', ownerEmail: 'guest@example.test' })
  expect(r.status).toBe(200)
  const value = (await r.json()) as { tenantId: string; setupUrl: string }
  expect(value.setupUrl).toBe(cfg.APP_ORIGIN + '/?view=setup')
  expect(
    await env.DB.prepare('SELECT role FROM memberships WHERE tenant_id=? AND user_id=?')
      .bind(value.tenantId, ids.user)
      .first(),
  ).toEqual({ role: 'owner' })
  expect(
    await env.DB.prepare('SELECT revision,enabled FROM notification_settings WHERE tenant_id=?')
      .bind(value.tenantId)
      .first(),
  ).toEqual({ revision: 0, enabled: 0 })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM mailbox_settings WHERE enabled=1').first()).toEqual({ n: 0 })
  const list = await (await operator('/api/admin/customers')).json()
  expect(JSON.stringify(list)).toContain('guest@example.test')
  expect((await req('/api/admin/customers')).status).toBe(403)
})
it('invitations require a matching verified email, expire, and do not authorize a pending mailbox', async () => {
  const privateRuntime = {
    ...runtime,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
  }
  runtime = privateRuntime
  const r = (await (
    await operator('/api/admin/customers', 'POST', { name: 'Customer', ownerEmail: 'viewer@example.test' })
  ).json()) as { tenantId: string }
  await expect(requireAllowedEmail(runtime, 'stranger@example.test', true)).rejects.toThrow('private_access_denied')
  await requireAllowedEmail(runtime, 'viewer@example.test', true)
  await expect(requireAllowedHash(runtime, await hash('viewer@example.test'))).rejects.toThrow('private_access_denied')
  expect(await claimCustomerInvitations(runtime, ids.viewer, 'different@example.test')).toBeNull()
  expect(await claimCustomerInvitations(runtime, ids.viewer, 'viewer@example.test')).toBe(r.tenantId)
  await requireAllowedEmail(runtime, 'viewer@example.test')
  expect(await claimCustomerInvitations(runtime, ids.viewer, 'viewer@example.test')).toBeNull()
  await env.DB.prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?').bind(r.tenantId, ids.viewer).run()
  await expect(requireAllowedEmail(runtime, 'viewer@example.test')).rejects.toThrow('private_access_denied')
  const other = (await (
    await operator('/api/admin/customers', 'POST', { name: 'Expired', ownerEmail: 'expired@example.test' })
  ).json()) as { tenantId: string }
  await env.DB.prepare('UPDATE customer_invitations SET expires_at=0 WHERE tenant_id=?').bind(other.tenantId).run()
  await expect(requireAllowedEmail(runtime, 'expired@example.test', true)).rejects.toThrow('private_access_denied')
})
it('requires current property confirmation for assisted customers and invalidates after an edit', async () => {
  const auth = await seedAuth()
  await env.DB.prepare(
    'INSERT INTO customer_invitations(tenant_id,email_hash,email_cipher,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?)',
  )
    .bind(
      ids.tenant,
      await hash('friend@example.test'),
      await seal(cfg, 'unused', 'friend@example.test'),
      ids.user,
      Date.now() + 100000,
      Date.now(),
    )
    .run()
  await expect(requireSetupConfirmation(cfg, auth)).rejects.toThrow('setup_confirmation_required')
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  expect(
    (await req('/api/setup/confirm', 'POST', { propertyId: ids.property, expectedConfigRevision: 1, confirmed: true }))
      .status,
  ).toBe(200)
  await requireSetupConfirmation(cfg, auth)
  await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
  await expect(requireSetupConfirmation(cfg, auth)).rejects.toThrow('setup_confirmation_required')
  expect(
    (
      await req('/api/setup/confirm', 'POST', {
        propertyId: ids.foreignProperty,
        expectedConfigRevision: 1,
        confirmed: true,
      })
    ).status,
  ).toBe(404)
})
async function seedAuth() {
  return {
    tenantId: ids.tenant,
    userId: ids.user,
    role: 'owner' as const,
    sessionHash: await hash('session-owner-00000000000000000000000000000'),
    csrf: 'csrf-owner',
  }
}
function sheetsProvider(
  facts: unknown[][] = [
    ['key', 'value'],
    ['checkin_time', '16:00'],
  ],
  faqs: unknown[][] = [
    ['id', 'language', 'category', 'patterns', 'template', 'auto_send_ok'],
    ['arrival', 'en', 'checkin', 'arrival|check in', 'From {{checkin_time}}.', 'true'],
  ],
) {
  const mock = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (u.href === 'https://oauth2.googleapis.com/token')
      return Response.json({ access_token: 'synthetic-sheets-only' })
    expect(u.origin).toBe('https://sheets.googleapis.com')
    expect(u.pathname).toContain('/values:batchGet')
    expect(u.searchParams.get('valueRenderOption')).toBe('FORMULA')
    expect(init?.headers).toEqual({ authorization: 'Bearer synthetic-sheets-only' })
    return Response.json({ valueRanges: [{ values: facts }, { values: faqs }] })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}
it('imports private Sheets into a same-user preview, merges without deleting, and publishes atomically', async () => {
  await saveSheetsGrant(cfg, await seedAuth(), 'synthetic-refresh')
  const f = sheetsProvider()
  const url = 'https://docs.google.com/spreadsheets/d/' + 'A'.repeat(44) + '/edit#gid=0'
  const staged = await req('/api/properties/' + ids.property + '/sheets/preview', 'POST', { url })
  expect(staged.status).toBe(200)
  const preview = (await staged.json()) as {
    previewId: string
    faqs: { id: string; autoSendOk: boolean }[]
    changes: unknown
  }
  expect(preview.faqs.map(f => f.id)).toEqual(['wifi', 'arrival'])
  expect(preview.faqs.find(f => f.id === 'arrival')?.autoSendOk).toBe(false)
  expect(await env.DB.prepare('SELECT config_revision FROM properties WHERE id=?').bind(ids.property).first()).toEqual({
    config_revision: 1,
  })
  expect((await req('/api/properties/' + ids.foreignProperty + '/sheets/preview', 'POST', { url })).status).toBe(404)
  const published = await req('/api/properties/' + ids.property + '/sheets/publish', 'POST', {
    previewId: preview.previewId,
    confirmed: true,
  })
  expect(published.status).toBe(200)
  expect(
    await env.DB.prepare('SELECT config_revision,facts_revision,faq_revision FROM properties WHERE id=?')
      .bind(ids.property)
      .first(),
  ).toEqual({ config_revision: 2, facts_revision: 2, faq_revision: 2 })
  const facts = (await (await req('/api/properties/' + ids.property + '/facts')).json()) as { facts: unknown }
  expect(facts.facts).toEqual({ wifi_ssid: 'Guest', wifi_password: 'private-password', checkin_time: '16:00' })
  expect(
    (
      await req('/api/properties/' + ids.property + '/sheets/publish', 'POST', {
        previewId: preview.previewId,
        confirmed: true,
      })
    ).status,
  ).toBe(409)
  expect(f).toHaveBeenCalledTimes(2)
})
it('rejects stale previews after manual edits, replacement, expiry and another owner', async () => {
  await saveSheetsGrant(cfg, await seedAuth(), 'synthetic-refresh')
  sheetsProvider()
  const url = 'https://docs.google.com/spreadsheets/d/' + 'B'.repeat(44) + '/edit',
    path = '/api/properties/' + ids.property + '/sheets'
  const p = (await (await req(path + '/preview', 'POST', { url })).json()) as { previewId: string }
  await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
  expect((await req(path + '/publish', 'POST', { previewId: p.previewId, confirmed: true })).status).toBe(409)
  const p2 = (await (await req(path + '/preview', 'POST', { url })).json()) as { previewId: string }
  expect((await req(path + '/publish', 'POST', { previewId: p.previewId, confirmed: true })).status).toBe(409)
  await env.DB.prepare('UPDATE property_imports SET preview_user_id=? WHERE property_id=?')
    .bind(ids.viewer, ids.property)
    .run()
  expect((await req(path + '/publish', 'POST', { previewId: p2.previewId, confirmed: true })).status).toBe(409)
  await env.DB.prepare('UPDATE property_imports SET preview_user_id=?,preview_expires_at=0 WHERE property_id=?')
    .bind(ids.user, ids.property)
    .run()
  expect((await req(path + '/publish', 'POST', { previewId: p2.previewId, confirmed: true })).status).toBe(409)
  expect(
    await env.DB.prepare('SELECT facts_revision,faq_revision FROM properties WHERE id=?').bind(ids.property).first(),
  ).toEqual({ facts_revision: 1, faq_revision: 1 })
})
it('rejects SSRF before any fetch and never exposes another member’s Sheets token', async () => {
  await saveSheetsGrant(cfg, await seedAuth(), 'secret-refresh')
  const f = vi.mocked(fetch)
  for (const url of [
    'http://localhost/sheet',
    'https://docs.google.com.evil.test/spreadsheets/d/' + 'C'.repeat(44),
    'https://docs.google.com@evil.test/spreadsheets/d/' + 'C'.repeat(44),
  ])
    expect((await req('/api/properties/' + ids.property + '/sheets/preview', 'POST', { url })).status).toBe(400)
  expect(f).not.toHaveBeenCalled()
  expect((await req('/api/sheets/connection', 'GET', undefined, true)).status).toBe(403)
  const r = await req('/api/sheets/connection')
  expect(await r.json()).toEqual({ connected: true })
  expect((await req('/api/sheets/connection', 'DELETE', {})).status).toBe(200)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sheets_connections').first()).toEqual({ n: 0 })
})
it('stores Sheets OAuth separately and requests no Gmail permissions', async () => {
  const r = await req('/api/sheets/connect', 'POST', {})
  expect(r.status).toBe(200)
  const { authorizationUrl } = (await r.json()) as { authorizationUrl: string }
  const url = new URL(authorizationUrl)
  expect(url.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/spreadsheets.readonly')
  const browser = r.headers.get('set-cookie')!.match(/__Host-managed_oauth=([^;]+)/)![1]
  expect(await openPendingOAuth(cfg, browser)).toMatchObject({ purpose: 'sheets', user_id: ids.user })
})
it('an unchanged Sheet refresh preserves approved configuration revisions', async () => {
  await saveSheetsGrant(cfg, await seedAuth(), 'synthetic-refresh')
  sheetsProvider(
    [
      ['key', 'value'],
      ['wifi_ssid', 'Guest'],
    ],
    [
      ['id', 'language', 'category', 'patterns', 'template', 'auto_send_ok'],
      ['wifi', 'en', 'wifi', 'Wi-Fi password|wifi network', 'Wi-Fi: {{wifi_ssid}} / {{wifi_password}}', 'false'],
    ],
  )
  const path = '/api/properties/' + ids.property + '/sheets',
    url = 'https://docs.google.com/spreadsheets/d/' + 'D'.repeat(44) + '/edit'
  const p = (await (await req(path + '/preview', 'POST', { url })).json()) as { previewId: string; changes: unknown }
  expect(p.changes).toEqual({ facts: [], faqs: [] })
  expect((await req(path + '/publish', 'POST', { previewId: p.previewId, confirmed: true })).status).toBe(200)
  expect(
    await env.DB.prepare('SELECT config_revision,facts_revision,faq_revision FROM properties WHERE id=?')
      .bind(ids.property)
      .first(),
  ).toEqual({ config_revision: 1, facts_revision: 1, faq_revision: 1 })
})
it('a pending invitation can be corrected or cancelled, while a claimed invitation cannot be reassigned', async () => {
  runtime = {
    ...runtime,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify([await hash('owner@example.test')]),
  }
  const r = (await (
      await operator('/api/admin/customers', 'POST', { name: 'Correctable', ownerEmail: 'wrong@example.test' })
    ).json()) as { tenantId: string },
    path = '/api/admin/customers/' + r.tenantId + '/invitation'
  expect((await operator(path, 'PUT', { ownerEmail: 'viewer@example.test' })).status).toBe(200)
  await expect(requireAllowedEmail(runtime, 'wrong@example.test', true)).rejects.toThrow('private_access_denied')
  await requireAllowedEmail(runtime, 'viewer@example.test', true)
  expect((await operator(path, 'DELETE', {})).status).toBe(200)
  await expect(requireAllowedEmail(runtime, 'viewer@example.test', true)).rejects.toThrow('private_access_denied')
  expect((await operator(path, 'POST', {})).status).toBe(200)
  await claimCustomerInvitations(runtime, ids.viewer, 'viewer@example.test')
  expect((await operator(path, 'PUT', { ownerEmail: 'another@example.test' })).status).toBe(409)
})
