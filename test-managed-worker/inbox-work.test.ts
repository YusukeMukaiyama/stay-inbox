import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import worker from '../src/managed/index'
import type { InboxPageDto } from '../src/managed/ui-contracts'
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
const get = (search: string, session = 'session-owner-00000000000000000000000000000') =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox' + search, { headers: { cookie: '__Host-managed_session=' + session } }),
    cfg,
  )
it('filters before paging so recent records cannot hide an older work item, and never closes records', async () => {
  await seedInbox('review', ids.item, 'work', 1000)
  for (let n = 0; n < 51; n++) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
    await seedInbox('review', id, 'record-' + n, 2000 + n)
    await env.DB.prepare("UPDATE inbox SET reason='no_request_detected' WHERE id=?").bind(id).run()
  }
  const work = (await (await get('?page=1&filter=all')).json()) as InboxPageDto
  expect(work.items.map(i => i.id)).toEqual([ids.item])
  expect(work.next).toBeNull()
  const records = (await (await get('?page=1&filter=records')).json()) as InboxPageDto
  expect(records.items).toHaveLength(50)
  expect(records.items.every(i => i.work?.kind === 'record')).toBe(true)
  const next = (await (
    await get(`?page=1&filter=records&before=${records.next!.time}&beforeId=${records.next!.id}`)
  ).json()) as InboxPageDto
  expect(next.items).toHaveLength(1)
  expect(
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status='review'").first<{ n: number }>())?.n,
  ).toBe(52)
  expect(fetch).not.toHaveBeenCalled()
})
it('keeps urgent non-questions in work and requires the same membership as the existing list', async () => {
  await seedInbox()
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',urgent=1 WHERE id=?").bind(ids.item).run()
  const page = (await (await get('?page=1&filter=all')).json()) as InboxPageDto
  expect(page.items[0].work?.kind).toBe('urgent')
  await env.DB.prepare("UPDATE inbox SET status='closed',reason='human_marked_handled' WHERE id=?").bind(ids.item).run()
  const records = (await (await get('?page=1&filter=records')).json()) as InboxPageDto
  expect(records.items[0]).toMatchObject({ urgent: true, status: 'closed', work: { kind: 'done', label: '対応済み' } })
  expect(((await (await get('?page=1&filter=all')).json()) as InboxPageDto).items).toHaveLength(0)
  expect((await get('?page=1', 'not-a-session')).status).toBe(401)
})

it.each([1, 51])(
  'prioritizes old urgent work across page boundaries without duplicate or missing records: %i urgent',
  async urgentCount => {
    const expected: string[] = []
    for (const [prefix, count, urgent, time] of [
      ['a', 51, 0, 2000],
      ['b', urgentCount, 1, 1000],
    ] as const) {
      for (let n = 0; n < count; n++) {
        const id = `${prefix.repeat(8)}-${prefix.repeat(4)}-4${prefix.repeat(3)}-8${prefix.repeat(3)}-${String(n).padStart(12, '0')}`
        expected.push(id)
        await seedInbox('review', id, id, time)
        if (urgent) await env.DB.prepare('UPDATE inbox SET urgent=1 WHERE id=?').bind(id).run()
      }
    }
    const first = (await (await get('?page=1&filter=all')).json()) as InboxPageDto
    expect(first.items[0].urgent).toBe(true)
    expect(first.items.filter(i => i.urgent)).toHaveLength(Math.min(urgentCount, 50))
    expect(first.next?.urgent).toBe(urgentCount > 50 ? 1 : 0)
    let page = first
    const seen = [...first.items]
    for (let n = 0; page.next && n < 4; n++) {
      const cursor = page.next
      page = (await (
        await get(`?page=1&filter=all&before=${cursor.time}&beforeId=${cursor.id}&beforeUrgent=${cursor.urgent}`)
      ).json()) as InboxPageDto
      expect(page.items.length).toBeLessThanOrEqual(50)
      seen.push(...page.items)
    }
    expect(page.next).toBeNull()
    expect(seen.map(i => i.id).sort()).toEqual(expected.sort())
    expect(new Set(seen.map(i => i.id)).size).toBe(expected.length)
    expect(seen.slice(0, urgentCount).every(i => i.urgent)).toBe(true)
    expect(seen.slice(urgentCount).every(i => !i.urgent)).toBe(true)
    const legacy = (await (await get('')).json()) as InboxPageDto['items']
    expect(Array.isArray(legacy)).toBe(true)
    expect(legacy).toHaveLength(50)
    expect(legacy.every(i => !i.urgent)).toBe(true)
    await seedInbox('closed', ids.item, 'closed-urgent', 3000)
    await env.DB.prepare('UPDATE inbox SET urgent=1 WHERE id=?').bind(ids.item).run()
    const newerDone = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    await seedInbox('closed', newerDone, 'closed-newer', 4000)
    const records = (await (await get('?page=1&filter=records')).json()) as InboxPageDto
    expect(records.items.map(i => i.id)).toEqual([newerDone, ids.item])
    expect(fetch).not.toHaveBeenCalled()
  },
)

it('keeps a translated-first retained draft in the review filter instead of treating it as a ready reply', async () => {
  await seedInbox('draft_only', ids.item, 'retained-source', 1000, {
    body: 'Wi-Fiのパスワードは何ですか？\nWhat is the Wi-Fi password?',
    structure: {
      version: 'airbnb-lines-v1',
      layout: 'airbnb_ja',
      verified: true,
      issues: [],
      warnings: [],
      lineCount: 2,
      segments: [
        { kind: 'guest', start: 0, end: 1 },
        { kind: 'translation', start: 1, end: 2 },
      ],
    },
  })
  const readyId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  await seedInbox('draft_only', readyId, 'ordinary-draft', 2000)
  const all = (await (await get('?page=1&filter=all')).json()) as InboxPageDto
  expect(all.items.find(i => i.id === ids.item)).toMatchObject({
    sourceReviewRequired: true,
    status: 'draft_only',
    work: { kind: 'check' },
  })
  expect(all.items.find(i => i.id === readyId)?.work?.kind).toBe('reply')
  const review = (await (await get('?page=1&filter=review')).json()) as InboxPageDto
  expect(review.items.map(i => i.id)).toEqual([ids.item])
  expect(review.items[0].content?.draft).toBeTruthy()
  expect((await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(ids.item).first())?.status).toBe(
    'draft_only',
  )
  expect(fetch).not.toHaveBeenCalled()
})
