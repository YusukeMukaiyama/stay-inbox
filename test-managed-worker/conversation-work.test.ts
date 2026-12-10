import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { seed, seedInbox, ids, cfg, metadata, verifiedNotification } from './fixtures'
import worker from '../src/managed/index'
import { connection, inbox } from '../src/managed/db'
import { guestMessageLink } from '../src/managed/host-replies'
import { parseNotification, GmailClient } from '../src/managed/gmail'
import { mockProviders } from './fixtures'
beforeEach(async () => {
  await seed('draft_only')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
it('counts one pending conversation for two saved copies while preserving all records and unrelated unknown mail', async () => {
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  const c = await connection(cfg, ids.connection)
  mockProviders({ html: verifiedNotification('Can you prepare a cot?') })
  const parsed = await parseNotification(new GmailClient('synthetic'), metadata())
  for (const [id, message] of [
    [ids.item, 'first'],
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'second'],
  ]) {
    const content = await seedInbox('review', id, message, Date.now(), parsed.content)
    const row = await inbox(cfg, ids.tenant, id)
    const link = await guestMessageLink(cfg, c, row, content, metadata(message))
    expect(link).toBeTruthy()
    await env.DB.batch([link!])
  }
  await seedInbox('review', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'unknown')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
  const r = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/status', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    cfg,
  )
  expect(r.status).toBe(200)
  expect(((await r.json()) as { inbox: unknown }).inbox).toMatchObject({ open: 3, openConversations: 2 })
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status='review'").first()).toEqual({ n: 3 })
  expect(fetch).not.toHaveBeenCalled()
  // Expired evidence and a changed property binding must never collapse records.
  await env.DB.prepare('UPDATE airbnb_message_links SET expires_at=0 WHERE inbox_id=?').bind(ids.item).run()
  const expired = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/status', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    cfg,
  )
  expect(((await expired.json()) as { inbox: unknown }).inbox).toMatchObject({ open: 3, openConversations: 3 })
  await env.DB.prepare('UPDATE airbnb_message_links SET expires_at=?,listing_id=? WHERE inbox_id=?')
    .bind(Date.now() + 86400000, 'different-listing', ids.item)
    .run()
  const mismatched = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/status', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    cfg,
  )
  expect(((await mismatched.json()) as { inbox: unknown }).inbox).toMatchObject({ open: 3, openConversations: 3 })
})
