import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { open, seal } from '../src/managed/crypto'
import { cfg, ids, seed } from './fixtures'

beforeEach(async () => {
  await seed('draft_only')
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
it('preserves pending deliveries, retry identity, encryption and tenant foreign keys in migration 0007', async () => {
  const old = env.TEST_MIGRATIONS.find(m => m.name === '0006_line_followups.sql')!
  const upgrade = env.TEST_MIGRATIONS.find(m => m.name === '0007_line_quota_notice.sql')
  expect(upgrade).toBeDefined()
  await env.DB.prepare('DROP TABLE line_followups').run()
  await env.DB.batch(old.queries.map(q => env.DB.prepare(q)))
  const key = crypto.randomUUID(),
    aad = `line-followup:${ids.tenant}:${ids.connection}:${key}`,
    payload = { messages: [{ type: 'text', text: 'synthetic fixed alert' }] }
  await env.DB.prepare(
    "INSERT INTO line_followups(id,tenant_id,connection_id,kind,sequence,dedupe,scope_hash,route_hash,payload_cipher,state,attempts,first_attempt_at,next_attempt_at,created_at,expires_at) VALUES(?,?,?,'gmail_reconnect',1,'gmail_reconnect:1','scope','route',?,'pending',1,100,200,50,300)",
  )
    .bind(key, ids.tenant, ids.connection, await seal(cfg, aad, payload))
    .run()
  const before = await env.DB.prepare('SELECT * FROM line_followups').first()
  await env.DB.batch(upgrade!.queries.map(q => env.DB.prepare(q)))
  expect(await env.DB.prepare('SELECT * FROM line_followups').first()).toEqual(before)
  expect(
    await open(
      cfg,
      aad,
      (await env.DB.prepare('SELECT payload_cipher FROM line_followups').first<{ payload_cipher: string }>())!
        .payload_cipher,
    ),
  ).toEqual(payload)
  expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([])
  await expect(
    env.DB.prepare(
      "INSERT INTO line_followups(id,tenant_id,connection_id,kind,sequence,dedupe,scope_hash,route_hash,created_at,expires_at) VALUES('foreign',?,?,'quota_limit',1,'quota_limit','s','r',1,2)",
    )
      .bind(ids.other, ids.connection)
      .run(),
  ).rejects.toThrow()
  await env.DB.prepare('DELETE FROM connections WHERE id=?').bind(ids.connection).run()
  expect((await env.DB.prepare('SELECT * FROM line_followups').all()).results).toEqual([])
})
