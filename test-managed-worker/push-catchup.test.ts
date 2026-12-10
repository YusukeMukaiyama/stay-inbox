import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import worker, { maintenance } from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { cfg, ids, seed, betaEnv, lineProviders, mockProviders, intakeScope, updateIntake } from './fixtures'
import { liveScopeKey, reserveLive } from '../src/managed/live-review'
import type { GmailMessage } from '../src/managed/gmail'
import type { ManagedEnv } from '../src/managed/types'

beforeEach(() => seed('draft_only'))
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
const catchup = (local: ManagedEnv) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).catchUp(ids.connection),
  )
it('schedules a catch-up only for the active approved mailbox and keeps other maintenance separate', async () => {
  const local = await betaEnv(),
    jobs: unknown[] = []
  await maintenance({
    ...local,
    JOBS: new Proxy(local.JOBS, {
      get: (target, key) =>
        key === 'send'
          ? async (body: unknown) => {
              jobs.push(body)
            }
          : Reflect.get(target, key, target),
    }),
  })
  expect(jobs).toEqual([{ connectionId: ids.connection, kind: 'catchup' }])
})
it('recovers a new inquiry after a lost push, saves one draft, and never sends guest mail', async () => {
  const local = { ...(await betaEnv()), LINE_NOTIFICATIONS_ENABLED: 'false' },
    p = lineProviders()
  expect(await catchup(local)).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(1)
  expect(await env.DB.prepare('SELECT status FROM inbox').first('status')).toBe('draft_only')
  const calls = p.requests.filter(r => r.url.includes('api.typesafe')).length
  expect(await catchup(local)).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(1)
  expect(p.requests.filter(r => r.url.includes('api.typesafe'))).toHaveLength(calls)
  expect(p.sends).toEqual([])
  expect(p.line).toEqual([])
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='reads'").first('value')).toBe(1)
})
it.each(['expired', 'future', 'unconfigured', 'limit'] as const)(
  'does no discovery outside its admitted scope: %s',
  async kind => {
    const local = kind === 'unconfigured' ? cfg : await betaEnv(),
      now = Math.floor(Date.now() / 1000)
    if (kind === 'expired') await updateIntake({ after: now - 90, before: now - 30 })
    if (kind === 'future') await updateIntake({ after: now + 60, before: now + 120 })
    if (kind === 'limit') for (let i = 0; i < 10; i++) await reserveLive(local, await intakeScope(local), 'reads')
    const p = mockProviders({ historyMessage: true })
    expect(await catchup({ ...local, LINE_NOTIFICATIONS_ENABLED: 'false' })).toEqual({ ok: true })
    expect(p.requests).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(0)
  },
)
it('retries provider failure without advancing the completed-sync time, then resumes once', async () => {
  const local = { ...(await betaEnv()), LINE_NOTIFICATIONS_ENABLED: 'false' }
  await env.DB.prepare('UPDATE connections SET last_sync_at=123').run()
  lineProviders({ gmailFailure: true })
  expect((await catchup(local)).ok).toBe(false)
  expect(await env.DB.prepare('SELECT last_sync_at FROM connections').first('last_sync_at')).toBe(123)
  const p = lineProviders()
  expect(await catchup(local)).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT last_sync_at FROM connections').first('last_sync_at')).toBeGreaterThan(123)
  expect(p.sends).toEqual([])
})
it('does not call a partly processed page a completed sync and resumes its saved offset', async () => {
  const local = { ...(await betaEnv()), LINE_NOTIFICATIONS_ENABLED: 'false' },
    p = lineProviders(),
    original = p.mock.getMockImplementation()!
  const names = Array.from({ length: 6 }, (_, i) => 'gmail-message-' + i)
  await env.DB.prepare('UPDATE connections SET last_sync_at=123').run()
  const key = await liveScopeKey(await intakeScope(local))
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    state.storage.put('live:' + key + ':history', '100'),
  )
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.pathname.endsWith('/history'))
      return Response.json({
        historyId: '101',
        history: names.map(id => ({ messagesAdded: [{ message: { id, threadId: 'gmail-thread' } }] })),
      })
    const name = names.find(id => url.pathname.endsWith('/messages/' + id))
    if (name) {
      url.pathname = url.pathname.replace(name, 'gmail-message')
      const r = await original(new Request(url, request))
      const m = await r.json<GmailMessage>()
      m.id = name
      m.payload!.headers!.find(header => header.name === 'Message-ID')!.value = `<${name}@airbnb.com>`
      return Response.json(m)
    }
    return original(input, init)
  })
  expect(await catchup(local)).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(5)
  expect(await env.DB.prepare('SELECT last_sync_at FROM connections').first('last_sync_at')).toBe(123)
  expect(await catchup(local)).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(6)
  expect(await env.DB.prepare('SELECT last_sync_at FROM connections').first('last_sync_at')).toBeGreaterThan(123)
  expect(p.sends).toEqual([])
  expect(p.line).toEqual([])
})
it('keeps a queued catchup inert when its deployed binding has no approved window', async () => {
  const local = { ...(await betaEnv()), LINE_NOTIFICATIONS_ENABLED: 'false' },
    p = lineProviders(),
    ack = vi.fn(),
    retry = vi.fn()
  await worker.queue(
    {
      queue: 'managed-jobs',
      messages: [{ id: 'catchup-test', body: { connectionId: ids.connection, kind: 'catchup' }, ack, retry }],
    } as unknown as MessageBatch,
    local,
  )
  expect(ack).toHaveBeenCalledOnce()
  expect(retry).not.toHaveBeenCalled()
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(0)
  expect(p.requests).toEqual([])
  expect(p.sends).toEqual([])
  expect(p.line).toEqual([])
})
