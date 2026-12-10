import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { cfg, ids, seed, seedInbox, mockProviders, faq } from './fixtures'
import { open, seal, inboxAad } from '../src/managed/crypto'
import type { Inbox } from '../src/managed/types'

const local = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
  TYPESAFE_API_KEY: undefined,
}
const call = (id: string, method = 'GET', body?: unknown, viewer = false) =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox/' + id + '/templates', {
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
beforeEach(async () => {
  await seed('draft_only')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

it('receives one synthetic message, binds its property and persists an approved template then a human edit with zero AI/send/draft HTTP calls', async () => {
  await env.DB.prepare('DELETE FROM thread_bindings').run()
  const providers = mockProviders({ historyMessage: true })
  for (let i = 0; i < 2; i++)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, local).sync(ids.connection),
      ),
    ).toEqual({ ok: true })
  const items = await env.DB.prepare('SELECT * FROM inbox').all<Inbox>()
  expect(items.results).toHaveLength(1)
  const id = items.results[0].id
  expect((await call(id)).status).toBe(409)
  const session = await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id=?')
    .bind(ids.user)
    .first<{ token_hash: string }>()
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).bindProperty(
        { tenantId: ids.tenant, userId: ids.user, role: 'owner', sessionHash: session!.token_hash, csrf: 'csrf-owner' },
        id,
        ids.property,
      ),
    ),
  ).toEqual({ ok: true })
  const preview = await call(id)
  expect(preview.status).toBe(200)
  expect(await preview.json()).toMatchObject({
    propertyId: ids.property,
    configRevision: 1,
    faqRevision: 1,
    factsRevision: 1,
    templates: [{ faqId: 'wifi', preview: 'Wi-Fi: Guest / private-password' }],
    humanReviewRequired: true,
  })
  expect((await call(id, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(200)
  await evictDurableObject(env.MAILBOX.getByName(ids.connection))
  const item = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(id).first<Inbox>())!
  expect(item).toMatchObject({
    status: 'review',
    reason: 'human_template_selected',
    faq_id: 'wifi',
    decision_json: null,
  })
  expect(await open(local, inboxAad(item), item.content_cipher!)).toMatchObject({
    draft: 'Wi-Fi: Guest / private-password',
    draftSource: 'template',
  })
  expect(item.content_cipher).not.toContain('private-password')
  const edited = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox/' + id + '/draft', {
      method: 'PUT',
      headers: {
        cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': 'csrf-owner',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ body: 'Reviewed by the host' }),
    }),
    local,
  )
  expect(edited.status).toBe(200)
  const reopened = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
  expect(await reopened.json()).toMatchObject([{ content: { draft: 'Reviewed by the host' } }])
  const audit = await env.DB.prepare("SELECT * FROM audit_events WHERE event='template_draft_saved'").all()
  expect(audit.results).toHaveLength(1)
  expect(audit.results[0]).toMatchObject({ actor_id: ids.user, faq_revision: 1, facts_revision: 1, config_revision: 1 })
  expect(JSON.stringify(audit)).not.toContain('private-password')
  expect(providers.requests.filter(r => r.url.includes('typesafe') || /\/messages\/send|\/drafts/.test(r.url))).toEqual(
    [],
  )
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      state.storage.list({ prefix: 'send:' }),
    ),
  ).toEqual(new Map())
}, 15000)
it('uses only current same-property approved FAQs, requires confirmation of revisions and refuses missing values', async () => {
  await env.DB.prepare(
    'INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,?,?,?,?,0,?,?)',
  )
    .bind(
      ids.other,
      ids.foreignProperty,
      'foreign_faq',
      'en',
      'wifi',
      JSON.stringify(faq.patterns),
      'Do not expose this foreign answer',
      ids.viewer,
      Date.now(),
    )
    .run()
  await seedInbox()
  expect((await call(ids.item, 'POST', { faqId: 'foreign_faq', expectedConfigRevision: 1 })).status).toBe(404)
  expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 2 })).status).toBe(409)
  await env.DB.prepare('UPDATE property_versions SET facts_cipher=? WHERE property_id=? AND revision=1')
    .bind(await seal(local, `facts:${ids.tenant}:${ids.property}:1`, { wifi_ssid: 'Guest' }), ids.property)
    .run()
  expect(await (await call(ids.item)).json()).toMatchObject({ templates: [] })
  expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})
it('requires a current property confirmation and never offers a template for a known dangerous or service-failure message', async () => {
  const content = await seedInbox()
  for (const body of ['Wi-Fi and a refund please', 'Wi-Fi is not working']) {
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(local, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: ids.item }), {
          ...content,
          body,
        }),
        ids.item,
      )
      .run()
    expect((await call(ids.item)).status).toBe(409)
    expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(409)
  }
  await env.DB.prepare('UPDATE inbox SET property_id=NULL WHERE id=?').bind(ids.item).run()
  expect((await call(ids.item)).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects viewer, cross-tenant, extra recipient, stale configuration and locked states without modifying content', async () => {
  await seedInbox()
  expect((await call(ids.item, 'GET', undefined, true)).status).toBe(403)
  expect(
    (await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1, to: 'outside@example.test' })).status,
  ).toBe(400)
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.viewer).run()
  expect((await call(ids.item, 'GET', undefined, true)).status).toBe(404)
  await env.DB.prepare('UPDATE inbox SET config_revision=0 WHERE id=?').bind(ids.item).run()
  expect((await call(ids.item)).status).toBe(409)
  await env.DB.prepare("UPDATE inbox SET config_revision=1,status='send_unknown' WHERE id=?").bind(ids.item).run()
  expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})
it('rolls back template changes if the required audit cannot be written', async () => {
  await seedInbox()
  const before = await env.DB.prepare('SELECT content_cipher,status,faq_id,decision_json FROM inbox WHERE id=?')
    .bind(ids.item)
    .first()
  await env.DB.exec(
    "CREATE TRIGGER deny_template_audit BEFORE INSERT ON audit_events WHEN NEW.event='template_draft_saved' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
  )
  expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(503)
  expect(
    await env.DB.prepare('SELECT content_cipher,status,faq_id,decision_json FROM inbox WHERE id=?')
      .bind(ids.item)
      .first(),
  ).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})
it('refuses a FAQ save when property settings change after preview validation but before persistence', async () => {
  await seedInbox()
  const before = await env.DB.prepare('SELECT content_cipher,faq_id,decision_json FROM inbox WHERE id=?')
    .bind(ids.item)
    .first()
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
    await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
    return encrypt(...args)
  })
  expect((await call(ids.item, 'POST', { faqId: 'wifi', expectedConfigRevision: 1 })).status).toBe(409)
  expect(
    await env.DB.prepare('SELECT content_cipher,faq_id,decision_json FROM inbox WHERE id=?').bind(ids.item).first(),
  ).toEqual(before)
  expect(
    (await env.DB.prepare("SELECT id FROM audit_events WHERE event='template_draft_saved'").all()).results,
  ).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
})
it.each(['unavailable', 'timeout', 'transport', 'interrupted body', 'invalid JSON'] as const)(
  'retains the cursor and existing draft on Gmail %s, then recovers into one review',
  async failure => {
    await seedInbox('review', ids.item, 'older-message')
    const providers = mockProviders({ historyMessage: true }),
      normal = providers.mock.getMockImplementation()!
    let fail = true
    providers.mock.mockImplementation(async (input, init) => {
      if (fail && String(input).includes('format=raw')) {
        if (failure === 'timeout') throw new DOMException('timed out', 'TimeoutError')
        if (failure === 'transport') throw new TypeError('connection lost')
        if (failure === 'invalid JSON') return new Response('{')
        if (failure === 'interrupted body') {
          return new Response(new ReadableStream({ start: ctrl => ctrl.error(new TypeError('connection lost')) }))
        }
        return new Response('', { status: 503 })
      }
      return normal(input, init)
    })
    const sync = () =>
      runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, local).sync(ids.connection),
      )
    expect(await sync()).toMatchObject({ ok: false, code: 'gmail_api_failed' })
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
    ).toBe('100')
    fail = false
    expect(await sync()).toEqual({ ok: true })
    expect(await sync()).toEqual({ ok: true })
    expect((await env.DB.prepare('SELECT * FROM inbox').all()).results).toHaveLength(2)
    expect(
      await (
        await worker.fetch(
          new Request(cfg.APP_ORIGIN + '/api/inbox', {
            headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
          }),
          local,
        )
      ).json(),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: ids.item,
          content: expect.objectContaining({ draft: 'Wi-Fi: Guest / private-password' }),
        }),
      ]),
    )
    expect(
      providers.requests.filter(r => r.url.includes('typesafe') || /\/messages\/send|\/drafts/.test(r.url)),
    ).toEqual([])
  },
)
it('requires reconnection after revocation while preserving the saved app draft and never fetching mail', async () => {
  await seedInbox()
  const before = await env.DB.prepare('SELECT content_cipher FROM inbox WHERE id=?').bind(ids.item).first()
  const providers = mockProviders({ revoke: true })
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    ),
  ).toMatchObject({ ok: false, code: 'gmail_refresh_failed' })
  expect(
    await env.DB.prepare('SELECT status,token_cipher FROM connections WHERE id=?').bind(ids.connection).first(),
  ).toEqual({ status: 'reconnect_required', token_cipher: null })
  expect(await env.DB.prepare('SELECT content_cipher FROM inbox WHERE id=?').bind(ids.item).first()).toEqual(before)
  expect(providers.requests).toHaveLength(1)
  expect(providers.requests[0].url).toBe('https://oauth2.googleapis.com/token')
})
