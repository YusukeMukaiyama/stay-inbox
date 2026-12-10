import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { ids, cfg, seed, mockProviders } from './fixtures'
import { MailboxCoordinator } from '../src/managed/mailbox'
beforeEach(async () => {
  await seed('auto')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
const box = () => env.MAILBOX.getByName(ids.connection)
it('a D1 rollback and history replay cannot resend while the durable send claim is retained', async () => {
  const providers = mockProviders({ historyMessage: true })
  expect(await box().sync(ids.connection)).toEqual({ ok: true })
  expect(providers.sends).toHaveLength(1)
  // Restore an earlier inbox/history snapshot while preserving the authoritative send ledger.
  await env.DB.prepare('DELETE FROM inbox').run()
  await runInDurableObject(box(), async (_o, s) => {
    await s.storage.put('history', '100')
  })
  await evictDurableObject(box())
  expect(await box().sync(ids.connection)).toEqual({ ok: true })
  expect(providers.sends).toHaveLength(1)
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'send_already_claimed',
  })
}, 20000)
it('a restore with lost ledger integrity is kept send-stopped and replay only creates drafts', async () => {
  const providers = mockProviders({ historyMessage: true })
  expect(await box().sync(ids.connection)).toEqual({ ok: true })
  expect(providers.sends).toHaveLength(1)
  await env.DB.prepare('DELETE FROM inbox').run()
  await runInDurableObject(box(), async (_o, s) => {
    await s.storage.deleteAll()
    await s.storage.put('history', '100')
  })
  // A restore cannot prove lost claims. Deploy the closed gates BEFORE restoring or resuming queues.
  const stopped = { ...cfg, SEND_ENABLED: 'false', AUTO_SEND_ENABLED: 'false', EXCEPTION_DRAFTS_ENABLED: 'false' }
  expect(await runInDurableObject(box(), (_o, s) => new MailboxCoordinator(s, stopped).sync(ids.connection))).toEqual({
    ok: true,
  })
  expect(providers.sends).toHaveLength(1)
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'release_gate_closed',
  })
})
