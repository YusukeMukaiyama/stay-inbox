import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import worker from '../src/managed/index'
import type { ConversationContextDto } from '../src/managed/ui-contracts'
const old = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  older = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  future = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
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
  await reset()
})
const get = (id = ids.item, session = 'session-owner-00000000000000000000000000000') =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox/' + id + '/conversation', {
      headers: { cookie: '__Host-managed_session=' + session },
    }),
    cfg,
  )
it('keeps prior text separate from later received records of the same bound conversation', async () => {
  await seedInbox('review', ids.item, 'current', Date.now(), { internalDate: 3000, body: 'それより早くは？' })
  await seedInbox('closed', old, 'previous', Date.now() + 10, {
    internalDate: 2000,
    body: '荷物を預けられますか？',
    draft: '保存しただけの案',
  })
  await seedInbox('review', older, 'older', Date.now() + 20, { internalDate: 1000, body: '前の通知' })
  await seedInbox('review', future, 'future', Date.now() - 10, { internalDate: 4000, body: '未来の発言' })
  const r = await get()
  expect(r.status).toBe(200)
  const data = (await r.json()) as ConversationContextDto
  expect(data.entries.map(e => e.id)).toEqual([old, older])
  expect(data.newer).toEqual([{ id: future, receivedAt: 4000, status: 'review' }])
  expect((await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(future).first())?.status).toBe('review')
  expect(data.entries[0]).toMatchObject({
    text: '荷物を預けられますか？',
    savedDraft: '保存しただけの案',
    textSource: 'notification',
    propertyVersionsMatch: true,
  })
  expect(fetch).not.toHaveBeenCalled()
})
it('excludes another thread, another property version binding, and expired records', async () => {
  await seedInbox('review', ids.item, 'current', Date.now(), { internalDate: 3000 })
  for (const [id, column, value] of [
    [old, 'thread_id', 'different-thread'],
    [older, 'property_id', null],
    [future, 'expires_at', 1],
  ] as const) {
    await seedInbox('closed', id, id, Date.now(), { internalDate: 2000 })
    await env.DB.prepare('UPDATE inbox SET ' + column + '=? WHERE id=?')
      .bind(value, id)
      .run()
  }
  expect(await (await get()).json()).toEqual({ entries: [], truncated: false, unreadable: 0 })
  expect(fetch).not.toHaveBeenCalled()
})
it('shows stale versions as historical and skips unreadable content without breaking the page', async () => {
  await seedInbox('review', ids.item, 'current', Date.now(), { internalDate: 3000 })
  await seedInbox('closed', old, 'old', Date.now(), { internalDate: 2000 })
  await env.DB.prepare('UPDATE inbox SET facts_revision=99 WHERE id=?').bind(old).run()
  await seedInbox('review', older, 'broken', Date.now(), { internalDate: 1000 })
  await env.DB.prepare("UPDATE inbox SET content_cipher='invalid' WHERE id=?").bind(older).run()
  const data = (await (await get()).json()) as ConversationContextDto
  expect(data.entries).toHaveLength(1)
  expect(data.entries[0].propertyVersionsMatch).toBe(false)
  expect(data.unreadable).toBe(1)
})
it('requires authentication, tenant ownership and a retained current item', async () => {
  await seedInbox()
  expect((await get(ids.item, 'not-a-session')).status).toBe(401)
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.viewer).run()
  expect((await get(ids.item, 'session-viewer-0000000000000000000000000000')).status).toBe(404)
  await env.DB.prepare('UPDATE inbox SET expires_at=1 WHERE id=?').bind(ids.item).run()
  expect((await get()).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})
it('keeps the three most recent prior records and explicitly marks an incomplete history', async () => {
  await seedInbox('review', ids.item, 'current', Date.now(), { internalDate: 9000 })
  for (let n = 0; n < 4; n++)
    await seedInbox('closed', `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`, 'p' + n, Date.now() + n, {
      internalDate: 1000 + n,
    })
  const data = (await (await get()).json()) as ConversationContextDto
  expect(data.entries.map(e => e.receivedAt)).toEqual([1003, 1002, 1001])
  expect(data.truncated).toBe(true)
})

it("compares historical sources with today's property versions even when the open inquiry is also old", async () => {
  await seedInbox('review', ids.item, 'current', Date.now(), { internalDate: 3000 })
  await seedInbox('closed', old, 'previous', Date.now(), { internalDate: 2000 })
  await env.DB.prepare('UPDATE properties SET facts_revision=2 WHERE id=?').bind(ids.property).run()
  const data = (await (await get()).json()) as ConversationContextDto
  expect(data.entries[0].propertyVersionsMatch).toBe(false)
})
