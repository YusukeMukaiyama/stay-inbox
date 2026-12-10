import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cfg, ids, seed } from './fixtures'
import { maintenance } from '../src/managed/index'
import { Operations } from '../src/managed/operator'
import type { ManagedEnv } from '../src/managed/types'

// D1 bills rows scanned, not rows returned (free plan: 5,000,000 rows_read per day for the account).
// These tests meter the D1 batches of the real code paths and require the read count to be independent of how
// many unrelated rows the tables hold. Migration 0023 added the indexes behind this.
beforeEach(async () => {
  await seed()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await reset()
})

/** The same environment, except that every D1 batch adds the engine's rows_read to the counter. */
function metered(): { env: ManagedEnv; reads: () => number } {
  let total = 0
  const database = new Proxy(env.DB, {
    get(target, key) {
      if (key !== 'withSession') return Reflect.get(target, key, target)
      return (...args: Parameters<D1Database['withSession']>) => {
        const session = target.withSession(...args)
        return new Proxy(session, {
          get(inner, name) {
            if (name === 'batch')
              return async (statements: D1PreparedStatement[]) => {
                const results = await inner.batch(statements)
                for (const result of results) total += result.meta.rows_read ?? 0
                return results
              }
            const value = Reflect.get(inner, name, inner)
            return typeof value === 'function' ? value.bind(inner) : value
          },
        })
      }
    },
  })
  const wrapped = new Proxy(cfg, { get: (target, key) => (key === 'DB' ? database : Reflect.get(target, key, target)) })
  return { env: wrapped, reads: () => total }
}

/** Inbox rows with the child rows that the purge cascades to. Expired rows are due for the hourly purge. */
async function bulkInbox(prefix: string, count: number, expiresAt: number, urgent = 0, status = 'draft_only') {
  const statements: D1PreparedStatement[] = []
  for (let k = 0; k < count; k++) {
    const id = `${prefix}-${k}`
    statements.push(
      env.DB.prepare(
        'INSERT INTO inbox(id,tenant_id,connection_id,message_id,thread_id,status,reason,urgent,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).bind(id, ids.tenant, ids.connection, `m-${id}`, `t-${id}`, status, 'test', urgent, Date.now(), expiresAt),
      env.DB.prepare(
        'INSERT INTO inquiry_identities(tenant_id,identity_hash,claim_id,inbox_id,expires_at) VALUES(?,?,?,?,?)',
      ).bind(ids.tenant, `h-${id}`, `c-${id}`, id, expiresAt),
      env.DB.prepare(
        'INSERT INTO inquiry_sources(tenant_id,connection_id,message_id,thread_id,inbox_id,created_at) VALUES(?,?,?,?,?,?)',
      ).bind(ids.tenant, ids.connection, `s-${id}`, `t-${id}`, id, Date.now()),
    )
    for (const speaker of ['guest', 'host'])
      statements.push(
        env.DB.prepare(
          'INSERT INTO airbnb_message_links(id,tenant_id,connection_id,message_id,inbox_id,speaker,received_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',
        ).bind(
          `l-${id}-${speaker}`,
          ids.tenant,
          ids.connection,
          `lm-${id}-${speaker}`,
          id,
          speaker,
          Date.now(),
          expiresAt,
        ),
      )
  }
  for (let i = 0; i < statements.length; i += 200) await env.DB.batch(statements.slice(i, i + 200))
}
const count = async (table: string, where = '1=1') =>
  Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>())!.n)

it('purges expired inbox rows without scanning unrelated rows in the cascade child tables', async () => {
  const day = 86400000
  async function run(liveRows: number) {
    await reset()
    await seed()
    await bulkInbox('expired', 10, 1)
    await bulkInbox('live', liveRows, Date.now() + 30 * day)
    const probe = metered()
    await maintenance(probe.env)
    // The purge did its work and the cascade removed the children of expired rows only.
    expect(await count('inbox', "id LIKE 'expired-%'")).toBe(0)
    expect(await count('airbnb_message_links', "inbox_id LIKE 'expired-%'")).toBe(0)
    expect(await count('inquiry_identities', "inbox_id LIKE 'expired-%'")).toBe(0)
    expect(await count('inquiry_sources', "inbox_id LIKE 'expired-%'")).toBe(0)
    expect(await count('inbox', "id LIKE 'live-%'")).toBe(liveRows)
    expect(await count('airbnb_message_links', "inbox_id LIKE 'live-%'")).toBe(liveRows * 2)
    return probe.reads()
  }
  const small = await run(100)
  const large = await run(400)
  // Before 0023 every purged inbox row scanned airbnb_message_links, inquiry_identities and inquiry_sources in full:
  // 4x the live rows meant 4x the reads (8,652 and 32,952 for these sizes; 254 and 254 with the indexes).
  expect(small).toBeGreaterThan(0) // the meter sees the engine's rows_read
  expect(large).toBeLessThanOrEqual(small + 100)
  expect(large).toBeLessThan(1000)
})

it('keeps the operator snapshot independent of how many non-urgent inbox rows exist', async () => {
  const day = 86400000
  async function run(otherRows: number) {
    await reset()
    await seed()
    await bulkInbox('urgent', 3, Date.now() + day, 1, 'review')
    await bulkInbox('other', otherRows, Date.now() + 30 * day)
    const probe = metered()
    // snapshot() reads only this.env, so it can run without the Workers entrypoint wrapper.
    const snapshot = await Operations.prototype.snapshot.call({ env: probe.env } as unknown as Operations)
    expect(snapshot.signals).toContainEqual({ code: 'urgent_review', count: 3 })
    return probe.reads()
  }
  const small = await run(100)
  const large = await run(500)
  // Before 0023 this counted every review/draft_only row (via inbox_ambiguous): 5x the rows meant 5x the reads
  // (112 and 512 for these sizes; 12 and 12 with the index).
  expect(small).toBeGreaterThan(0)
  expect(large).toBeLessThanOrEqual(small + 5)
  expect(large).toBeLessThan(40)
})

it('finds a guest message without scanning other inquiries in the same mailbox', async () => {
  await bulkInbox('live', 400, Date.now() + 86400000)
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('listing', ids.property).run()
  await env.DB.prepare('UPDATE airbnb_message_links SET listing_id=?,sent_at=? WHERE id=?')
    .bind('listing', Date.now(), 'l-live-0-guest')
    .run()
  const result = await env.DB.prepare(
    `SELECT g.id FROM airbnb_message_links g
    JOIN properties p ON p.tenant_id=g.tenant_id AND p.id=? AND p.external_listing_id=g.listing_id
    JOIN connections c ON c.tenant_id=g.tenant_id AND c.id=g.connection_id AND c.status='active'
    WHERE g.tenant_id=? AND g.inbox_id=? AND g.connection_id=? AND g.speaker='guest'
    AND g.sent_at IS NOT NULL AND g.expires_at>? ORDER BY g.sent_at DESC,g.id DESC LIMIT 1`,
  )
    .bind(ids.property, ids.tenant, 'live-0', ids.connection, Date.now())
    .all<{ id: string }>()
  expect(result.results).toEqual([{ id: 'l-live-0-guest' }])
  expect(result.meta.rows_read).toBeLessThan(20)
})
