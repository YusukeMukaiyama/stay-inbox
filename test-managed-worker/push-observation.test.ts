import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker, { maintenance } from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import {
  cfg,
  ids,
  seed,
  mockProviders,
  betaEnv,
  lineProviders,
  req,
  seedRoutedLine,
  dispatchRoutedLine,
} from './fixtures'
import { hash } from '../src/managed/crypto'
import { flushTenantNotifications } from '../src/managed/notification-delivery'
import type { ManagedEnv } from '../src/managed/types'

beforeEach(async () => {
  await seed('draft_only')
  await env.DB.prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=?')
    .bind(Date.now() + 7 * 86400000, Date.now())
    .run()
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
const maintain = (local: ManagedEnv) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).maintain(ids.connection),
  )
// Record the wake requested by maintenance. The test invokes the synthetic delivery separately.
function useSyntheticNotificationBindings(local: ManagedEnv) {
  const mailbox = local.MAILBOX
  const scheduleNotifications = vi.fn(async () => ({ ok: true }))
  local.MAILBOX = new Proxy(mailbox, {
    get(target, key) {
      if (key !== 'getByName') {
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (name: string) => {
        const stub = target.getByName(name)
        if (name !== 'notifications:' + ids.tenant) return stub
        return { scheduleNotifications }
      }
    },
  })
  return async () => {
    await vi.waitFor(() => expect(scheduleNotifications).toHaveBeenCalledWith(ids.tenant))
    await flushTenantNotifications(local, ids.tenant)
  }
}

it('schedules maintenance explicitly instead of asking the hourly job to discover new mail', async () => {
  const jobs: unknown[] = []
  await maintenance({
    ...cfg,
    JOBS: {
      send: async (body: unknown) => {
        jobs.push(body)
      },
    } as unknown as Queue,
  })
  expect(jobs).toEqual([{ connectionId: ids.connection, kind: 'maintenance' }])
})
it('does no Gmail or AI discovery during maintenance when the watch is fresh', async () => {
  const p = mockProviders({ historyMessage: true })
  expect(await maintain(cfg)).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
})
it('does not call a quiet mailbox stalled merely because no mail arrived for three hours', async () => {
  const local = await betaEnv()
  await env.DB.prepare('UPDATE connections SET last_sync_at=?')
    .bind(Date.now() - 3 * 3600000)
    .run()
  const p = lineProviders()
  expect(await maintain(local)).toEqual({ ok: true })
  expect(p.line).toEqual([])
  expect(p.requests).toEqual([])
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM line_followups WHERE kind='sync_stalled'").first()).toEqual({
    n: 0,
  })
  expect(
    ((await (await req('/api/operations')).json()) as { connections: { syncStale: number } }).connections.syncStale,
  ).toBe(0)
  expect((await env.CONTROL.snapshot()).signals.some(s => s.code === 'sync_stale')).toBe(false)
})
it('renews an expiring watch without listing history or messages and without advancing its cursor', async () => {
  await env.DB.prepare('UPDATE connections SET watch_expires_at=1').run()
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.put('history', '100'))
  const p = mockProviders({ historyMessage: true })
  expect(await maintain(cfg)).toEqual({ ok: true })
  expect(p.requests.filter(r => r.url.includes('gmail.googleapis.com')).map(r => new URL(r.url).pathname)).toEqual([
    '/gmail/v1/users/me/watch',
  ])
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
  ).toBe('100')
  expect(p.sends).toEqual([])
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
})
it('dispatches a maintenance queue message to maintenance rather than mail synchronization', async () => {
  await env.DB.prepare('UPDATE connections SET watch_expires_at=1').run()
  const p = mockProviders({ historyMessage: true }),
    ack = vi.fn(),
    retry = vi.fn()
  await worker.queue(
    {
      queue: 'managed-jobs',
      messages: [{ id: 'queue-1', body: { connectionId: ids.connection, kind: 'maintenance' }, ack, retry }],
    } as unknown as MessageBatch,
    cfg,
  )
  expect(ack).toHaveBeenCalledOnce()
  expect(retry).not.toHaveBeenCalled()
  expect(p.requests.filter(r => r.url.includes('gmail.googleapis.com')).map(r => new URL(r.url).pathname)).toEqual([
    '/gmail/v1/users/me/watch',
  ])
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
})
it('retries a known push in the next quota hour instead of acknowledging and losing its last notification', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const now = Date.now()
  vi.setSystemTime(now)
  await env.DB.prepare('INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,60)')
    .bind(ids.tenant, new Date().toISOString().slice(0, 13), 'sync:' + ids.connection)
    .run()
  const p = mockProviders({ historyMessage: true }),
    ack = vi.fn(),
    retry = vi.fn()
  const batch = {
    queue: 'managed-jobs',
    messages: [{ id: 'quota-push', body: { connectionId: ids.connection }, ack, retry }],
  } as unknown as MessageBatch
  await worker.queue(batch, cfg)
  expect(ack).not.toHaveBeenCalled()
  expect(retry).toHaveBeenCalledOnce()
  const delay = retry.mock.calls[0][0].delaySeconds
  expect(delay).toBeGreaterThan(0)
  expect(delay).toBeLessThanOrEqual(3601)
  expect(p.requests).toEqual([])
  vi.setSystemTime(now + delay * 1000)
  ack.mockClear()
  retry.mockClear()
  await worker.queue(batch, cfg)
  expect(ack).toHaveBeenCalledOnce()
  expect(retry).not.toHaveBeenCalled()
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 1 })
  const judgments = p.requests.filter(r => r.url.includes('api.typesafe.ai')).length
  await worker.queue(batch, cfg)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 1 })
  expect(p.requests.filter(r => r.url.includes('api.typesafe.ai'))).toHaveLength(judgments)
  expect(p.sends).toEqual([])
})
it('retries the existing LINE notice through maintenance without rediscovering mail or calling Jev', async () => {
  const local = await betaEnv(),
    first = lineProviders({ lineStatus: 503 })
  await seedRoutedLine(local)
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    ),
  ).toEqual({ ok: true })
  await dispatchRoutedLine(local)
  expect(first.line).toHaveLength(1)
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE channel='line'").run()
  const second = lineProviders()
  const runDelivery = useSyntheticNotificationBindings(local)
  expect(await maintain(local)).toEqual({ ok: true })
  expect(second.line).toEqual([])
  await runDelivery()
  expect(second.line).toEqual(first.line)
  expect(second.requests.filter(r => !r.url.includes('api.line.me'))).toEqual([])
  expect(second.sends).toEqual([])
})
it.each(['failure', 'revoked', 'already_revoked'])(
  'delivers an already saved notification independently of Gmail %s',
  async kind => {
    const local = await betaEnv(),
      first = lineProviders({ lineStatus: 503 })
    await seedRoutedLine(local)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, local).sync(ids.connection),
      ),
    ).toEqual({ ok: true })
    await dispatchRoutedLine(local)
    expect(first.line).toHaveLength(1)
    await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE channel='line'").run()
    await env.DB.prepare('UPDATE connections SET watch_expires_at=1').run()
    if (kind === 'already_revoked')
      await env.DB.prepare("UPDATE connections SET status='reconnect_required',token_cipher=NULL").run()
    const second = lineProviders({ gmailFailure: kind === 'failure', revoke: kind === 'revoked' })
    const runDelivery = useSyntheticNotificationBindings(local)
    expect((await maintain(local)).ok).toBe(kind === 'already_revoked')
    expect(second.line).toEqual([])
    await runDelivery()
    expect(second.line.filter(r => r.key === first.line[0].key)).toEqual(first.line)
    expect(await env.DB.prepare("SELECT state FROM notification_batches WHERE channel='line'").first()).toEqual({
      state: 'accepted',
    })
    expect(second.requests.filter(r => /\/history|\/messages|api\.typesafe/.test(r.url))).toEqual([])
    expect(second.sends).toEqual([])
  },
)
it('records receipt-to-save and receipt-to-LINE timing without logging message text or identifiers', async () => {
  const local = await betaEnv(),
    p = lineProviders(),
    log = vi.spyOn(console, 'info').mockImplementation(() => {})
  await seedRoutedLine(local)
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  await dispatchRoutedLine(local)
  const rows = log.mock.calls.map(args => JSON.parse(String(args[0]))).filter(r => r.event === 'managed_pipeline')
  const saved = rows.find(r => r.stage === 'mail_saved'),
    accepted = rows.find(r => r.stage === 'line_accepted')
  expect(saved).toMatchObject({
    mailboxRef: await hash(ids.connection),
    mailRef: await hash(JSON.stringify([ids.tenant, ids.connection, 'gmail-message'])),
    route: 'draft_and_notify',
    receivedAtMs: expect.any(Number),
    atMs: expect.any(Number),
    elapsedMs: expect.any(Number),
  })
  expect(accepted).toMatchObject({
    mailboxRef: saved.mailboxRef,
    mailRef: saved.mailRef,
    atMs: expect.any(Number),
    elapsedMs: expect.any(Number),
  })
  expect(saved.elapsedMs).toBeGreaterThanOrEqual(0)
  expect(accepted.elapsedMs).toBeGreaterThanOrEqual(saved.elapsedMs)
  expect(JSON.stringify(rows)).not.toMatch(
    /GuestName|private-password|synthetic-|gmail-message|host@example|reply\.airbnb|Bearer/,
  )
  expect(p.sends).toEqual([])
})
