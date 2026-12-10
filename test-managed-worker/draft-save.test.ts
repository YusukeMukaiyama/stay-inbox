import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cfg, ids, seed, seedInbox } from './fixtures'
import worker from '../src/managed/index'
import { open, inboxAad } from '../src/managed/crypto'
import type { Inbox } from '../src/managed/types'

const local = { ...cfg, GMAIL_ACCESS_MODE: 'readonly', SEND_ENABLED: 'false', AUTO_SEND_ENABLED: 'false' }
function save(body: unknown, options: { viewer?: boolean; csrf?: boolean } = {}) {
  return worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox/' + ids.item + '/draft', {
      method: 'PUT',
      headers: {
        cookie:
          '__Host-managed_session=' +
          (options.viewer
            ? 'session-viewer-0000000000000000000000000000'
            : 'session-owner-00000000000000000000000000000'),
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': options.csrf === false ? 'bad' : 'csrf-' + (options.viewer ? 'viewer' : 'owner'),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    local,
  )
}
beforeEach(async () => {
  await seed('draft_only')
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

it.each(['owner', 'reviewer'])(
  '%s persists an encrypted human draft in draft-only mode without any provider or send claim',
  async role => {
    await env.DB.prepare('UPDATE memberships SET role=? WHERE tenant_id=? AND user_id=?')
      .bind(role, ids.tenant, ids.user)
      .run()
    await seedInbox('auto_ready')
    expect((await save({ body: 'Human draft with private details' })).status).toBe(200)
    await evictDurableObject(env.MAILBOX.getByName(ids.connection))
    const item = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(ids.item).first<Inbox>())!
    expect(item).toMatchObject({ status: 'review', reason: 'human_draft_saved' })
    expect(item.content_cipher).not.toContain('Human draft')
    expect(await open(local, inboxAad(item), item.content_cipher!)).toMatchObject({
      draft: 'Human draft with private details',
      draftSource: 'human',
    })
    const events = await env.DB.prepare("SELECT * FROM audit_events WHERE event='draft_edited'").all()
    expect(events.results).toHaveLength(1)
    expect(events.results[0]).toMatchObject({
      actor_id: ids.user,
      faq_revision: 1,
      config_revision: 1,
      facts_revision: 1,
    })
    expect(JSON.stringify(events)).not.toContain('private details')
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        state.storage.list({ prefix: 'send:' }),
      ),
    ).toEqual(new Map())
    expect(fetch).not.toHaveBeenCalled()
  },
  15000,
)
it('allows an unbound review draft to be saved or cleared without choosing a property or recipient', async () => {
  await seedInbox()
  await env.DB.prepare('UPDATE inbox SET property_id=NULL WHERE id=?').bind(ids.item).run()
  expect((await save({ body: 'Please review this draft' })).status).toBe(200)
  expect((await save({ body: '' })).status).toBe(200)
  const item = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(ids.item).first<Inbox>())!
  expect(item.property_id).toBeNull()
  expect(await open(local, inboxAad(item), item.content_cipher!)).toMatchObject({ draft: '', draftSource: 'none' })
  expect(fetch).not.toHaveBeenCalled()
})
it('enforces role, CSRF, tenant ownership, and a body-only schema', async () => {
  await seedInbox()
  expect((await save({ body: 'draft' }, { viewer: true })).status).toBe(403)
  expect((await save({ body: 'draft' }, { csrf: false })).status).toBe(403)
  for (const body of [
    { body: 'draft', to: 'someone@example.test' },
    { body: 'draft', confirm: true },
    { body: 'x'.repeat(4001) },
  ])
    expect((await save(body)).status).toBe(400)
  await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'reviewer')")
    .bind(ids.other, ids.user)
    .run()
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
  expect((await save({ body: 'cross-tenant draft' })).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})
it('rolls back the draft when its audit record cannot be written', async () => {
  await seedInbox()
  const before = await env.DB.prepare('SELECT content_cipher,status,reason FROM inbox WHERE id=?')
    .bind(ids.item)
    .first()
  await env.DB.exec(
    "CREATE TRIGGER deny_draft_audit BEFORE INSERT ON audit_events WHEN NEW.event='draft_edited' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
  )
  expect((await save({ body: 'Replacement draft' })).status).toBe(503)
  expect(
    await env.DB.prepare('SELECT content_cipher,status,reason FROM inbox WHERE id=?').bind(ids.item).first(),
  ).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})
it('never changes a sent, uncertain, locked, expired or content-free item', async () => {
  await seedInbox()
  for (const status of ['sent', 'sending', 'send_unknown', 'closed']) {
    await env.DB.prepare('UPDATE inbox SET status=? WHERE id=?').bind(status, ids.item).run()
    expect((await save({ body: 'replacement' })).status).toBe(409)
  }
  await env.DB.prepare("UPDATE inbox SET status='review',expires_at=1 WHERE id=?").bind(ids.item).run()
  expect((await save({ body: 'replacement' })).status).toBe(409)
  await env.DB.prepare('UPDATE inbox SET expires_at=?,content_cipher=NULL WHERE id=?')
    .bind(Date.now() + 10000, ids.item)
    .run()
  expect((await save({ body: 'replacement' })).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})
