import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { OpsMonitor, type OpsEnv } from '../src/operations/index'
import type { Operations } from '../src/managed/operator'
import { ids, seed, seedInbox, req } from './fixtures'
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MONITOR: DurableObjectNamespace<OpsMonitor>
      CONTROL: Service<Operations>
    }
  }
}
beforeEach(async () => {
  await seed()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  )
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await reset()
})
const monitor = () => env.TEST_MONITOR.getByName('test')
function settings(overrides: Partial<OpsEnv> = {}): OpsEnv {
  return {
    MONITOR_ENABLED: 'true',
    ROTATION_ENABLED: 'false',
    ALERTS: env.TEST_MONITOR,
    OPS_ALERT_URL: 'https://alerts.example.com/operator',
    CONTROL: {
      snapshot: async () => ({ observedAt: Date.now(), signals: [{ code: 'urgent_review', count: 1 }] }),
      rotateKeys: vi.fn(),
      keyInventory: vi.fn(),
    } as unknown as OpsEnv['CONTROL'],
    ...overrides,
  }
}
async function check(options: OpsEnv = settings()) {
  await runInDurableObject(monitor(), (_o, s) => new OpsMonitor(s, options).check())
}
it('is silent when disabled and exposes neither public monitoring nor key-rotation HTTP routes', async () => {
  await check(settings({ MONITOR_ENABLED: 'false' }))
  expect(fetch).not.toHaveBeenCalled()
  expect((await req('/operator/rotate', 'POST', {})).status).toBe(404)
  expect((await req('/api/operator/snapshot')).status).toBe(404)
})
it('delivers only aggregate allowlisted signals, suppresses duplicates across eviction, and notifies recovery once', async () => {
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_i, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 204 })
    }),
  )
  await seedInbox()
  await env.DB.prepare('UPDATE inbox SET urgent=1').run()
  await env.DB.prepare('UPDATE connections SET last_sync_at=?').bind(Date.now()).run()
  await monitor().check()
  await evictDurableObject(monitor())
  await monitor().check()
  expect(sent).toEqual([
    {
      event: 'managed_operations',
      state: 'firing',
      signals: [{ code: 'urgent_review', count: 1 }],
      observedAt: expect.any(Number),
    },
  ])
  await env.DB.prepare('UPDATE inbox SET urgent=0').run()
  await monitor().check()
  await monitor().check()
  expect(sent).toHaveLength(2)
  expect(sent[1]).toMatchObject({ state: 'resolved', signals: [] })
})
it('retries a failed delivery on the next check and does not follow redirects', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com' } })),
  )
  await expect(check()).rejects.toThrow('monitor_delivery_failed')
  vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }))
  await check()
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(vi.mocked(fetch).mock.calls[0][1]?.redirect).toBe('manual')
})
it('concurrent checks send once and an unresolved incident is reminded after an hour', async () => {
  await runInDurableObject(monitor(), async (_o, s) => {
    const instance = new OpsMonitor(s, settings())
    await Promise.all([instance.check(), instance.check()])
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  await runInDurableObject(monitor(), async (_o, s) => {
    const d = await s.storage.get<{ fingerprint: string; deliveredAt: number }>('delivery')
    await s.storage.put('delivery', { ...d, deliveredAt: Date.now() - 3600001 })
  })
  await check()
  expect(fetch).toHaveBeenCalledTimes(2)
})
it.each(['failure', 'unexpected_data', 'stale'])(
  'reports application_unavailable without leaking RPC data: %s',
  async kind => {
    const options = settings()
    Object.assign(options.CONTROL, {
      snapshot: vi.fn(async () => {
        if (kind === 'failure') throw new Error('token-and-private-address')
        return kind === 'stale'
          ? { observedAt: 1, signals: [] }
          : ({ observedAt: Date.now(), signals: [{ code: 'urgent_review', count: 1, body: 'private' }] } as never)
      }),
    })
    await check(options)
    const body = String(vi.mocked(fetch).mock.calls[0][1]?.body)
    expect(JSON.parse(body)).toMatchObject({ signals: [{ code: 'application_unavailable', count: 1 }] })
    expect(body).not.toMatch(/token|private/)
  },
)
it('counts cross-tenant problems only through the private entrypoint, without content or identifiers', async () => {
  await seedInbox('send_unknown')
  await env.DB.prepare("UPDATE inbox SET urgent=1,status='review'").run()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=1').run()
  const snapshot = await env.CONTROL.snapshot()
  expect(snapshot.signals).toEqual(
    expect.arrayContaining([
      { code: 'sync_stale', count: 1 },
      { code: 'urgent_review', count: 1 },
    ]),
  )
  expect(JSON.stringify(snapshot)).not.toMatch(new RegExp(`${ids.tenant}|${ids.connection}|private|@`))
})
it('keeps rotation off by default, bounds enabled work, and reports a closed rotation gate', async () => {
  const options = settings()
  const rotate = vi.fn(async () => ({ table: 'users', scanned: 25, changed: 25, sweepComplete: false }))
  Object.assign(options.CONTROL, { rotateKeys: rotate })
  await check(options)
  expect(rotate).not.toHaveBeenCalled()
  options.ROTATION_ENABLED = 'true'
  await check(options)
  expect(rotate).toHaveBeenCalledTimes(4)
  rotate.mockRejectedValue(new Error('rotation_requires_send_stop'))
  await check(options)
  expect(String(vi.mocked(fetch).mock.calls.at(-1)![1]?.body)).toContain('key_rotation_failed')
})
it('reports a hung application after the deadline instead of waiting indefinitely', async () => {
  vi.useFakeTimers()
  const options = settings()
  Object.assign(options.CONTROL, { snapshot: vi.fn(() => new Promise(() => {})) })
  await runInDurableObject(monitor(), async (_o, s) => {
    const task = new OpsMonitor(s, options).check()
    await vi.advanceTimersByTimeAsync(10001)
    await task
  })
  expect(String(vi.mocked(fetch).mock.calls[0][1]?.body)).toContain('application_unavailable')
})
it.each(['rotateKeys', 'keyInventory'] as const)(
  'a hung %s cannot suppress urgent notification or the next monitor check',
  async method => {
    vi.useFakeTimers()
    const options = settings({ ROTATION_ENABLED: 'true' })
    const rotate = vi.fn(async () => ({ sweepComplete: true })),
      inventory = vi.fn(async () => ({ fields: 0, oldKeyFields: 0 }))
    Object.assign(options.CONTROL, {
      rotateKeys: rotate,
      keyInventory: inventory,
      [method]: vi.fn(() => new Promise(() => {})),
    })
    await runInDurableObject(monitor(), async (_o, s) => {
      const instance = new OpsMonitor(s, options)
      for (let i = 0; i < 2; i++) {
        const task = instance.check()
        await vi.advanceTimersByTimeAsync(10001)
        await task
      }
    })
    expect(fetch).toHaveBeenCalledTimes(1) // same incident is suppressed, both checks completed
    const body = String(vi.mocked(fetch).mock.calls[0][1]?.body)
    expect(body).toContain('urgent_review')
    expect(body).toContain('key_rotation_failed')
    expect(options.CONTROL[method]).toHaveBeenCalledTimes(2)
  },
)
