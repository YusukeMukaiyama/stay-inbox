import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it } from 'vitest'
import { GmailClient } from '../src/managed/gmail'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { betaEnv, cfg, ids, seed } from './fixtures'

afterEach(async () => {
  await reset()
})

it('uses the native workerd fetch for Gmail watch without an invalid receiver', async () => {
  const gmail = new GmailClient('synthetic-native-access')
  expect(await gmail.watch(cfg.PUBSUB_TOPIC)).toMatchObject({ historyId: '300' })
})

it('completes the first read-only beta intake sync with native fetch and no external network', async () => {
  await seed()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=NULL,watch_renewed_at=NULL WHERE id=?')
    .bind(ids.connection)
    .run()
  const box = env.MAILBOX.getByName(ids.connection),
    local = await betaEnv()
  const result = await runInDurableObject(box, async (_obj, state) => {
    await state.storage.deleteAll()
    return new MailboxCoordinator(state, local).sync(ids.connection)
  })
  expect(result).toEqual({ ok: true })
  const connection = await env.DB.prepare('SELECT status,watch_expires_at,last_sync_at FROM connections WHERE id=?')
    .bind(ids.connection)
    .first<{ status: string; watch_expires_at: number; last_sync_at: number }>()
  expect(connection?.status).toBe('active')
  expect(connection?.watch_expires_at).toBeGreaterThan(Date.now())
  expect(connection?.last_sync_at).toBeGreaterThan(0)
  expect(await env.DB.prepare("SELECT result FROM audit_events WHERE event='live_review_catchup'").first()).toEqual({
    result: 'draft_only',
  })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
})
