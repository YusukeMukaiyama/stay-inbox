import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cfg, ids, seed, mockProviders, req, seedInbox } from './fixtures'
import worker, { maintenance } from '../src/managed/index'
import { historySlice, SCAN_KEY, MAX_MESSAGES_PER_SLICE } from '../src/managed/history'
import { GmailClient } from '../src/managed/gmail'
import { reserveSend } from '../src/managed/send-ledger'

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const box = () => env.MAILBOX.getByName(ids.connection)
async function cursor() {
  return runInDurableObject(box(), (_obj, state) => state.storage.get<string>('history'))
}
async function slice(
  process: (id: string, recovery: boolean) => Promise<void> = async () => {},
  recoveryAudit: () => Promise<void> = async () => {},
) {
  return runInDurableObject(box(), (_obj, state) =>
    historySlice(state.storage, new GmailClient('synthetic'), {
      cursor: '100',
      topic: cfg.PUBSUB_TOPIC,
      process,
      recoveryAudit,
    }),
  )
}

describe('bounded, durable Gmail history continuation', () => {
  beforeEach(async () => {
    await runInDurableObject(box(), (_obj, state) => state.storage.put('history', '100'))
  })
  it('finishes 21 pages without advancing the cursor early and survives eviction', async () => {
    const tokens: string[] = [],
      processed: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = new URL(new Request(input).url),
          token = url.searchParams.get('pageToken') ?? '0'
        expect(url.searchParams.get('startHistoryId')).toBe('100')
        tokens.push(token)
        const page = Number(token)
        return Response.json({
          historyId: '999',
          ...(page < 20 ? { nextPageToken: String(page + 1) } : {}),
          history: [
            {
              messagesAdded: Array.from({ length: 6 }, (_, i) => ({
                message: { id: `m-${page}-${i}`, threadId: 'thread' },
              })),
            },
          ],
        })
      }),
    )
    expect(
      await slice(async id => {
        processed.push(id)
      }),
    ).toBe(false)
    expect(processed).toHaveLength(MAX_MESSAGES_PER_SLICE)
    expect(await cursor()).toBe('100')
    await evictDurableObject(box())
    let done = false
    for (let i = 0; i < 40 && !done; i++)
      done = await slice(async id => {
        processed.push(id)
      })
    expect(done).toBe(true)
    expect(processed).toHaveLength(126)
    expect(new Set(processed).size).toBe(126)
    expect(tokens).toEqual(Array.from({ length: 21 }, (_, i) => String(i)))
    expect(await cursor()).toBe('999')
    expect(await runInDurableObject(box(), (_obj, state) => state.storage.get(SCAN_KEY))).toBeUndefined()
  }, 20000)
  it('resumes a failed page without refetching completed pages', async () => {
    const calls: string[] = []
    let failed = false
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const token = new URL(new Request(input).url).searchParams.get('pageToken') ?? '0'
        calls.push(token)
        if (token === '2' && !failed) {
          failed = true
          return new Response('', { status: 503 })
        }
        return Response.json({
          historyId: '900',
          history: [],
          ...(token === '2' ? {} : { nextPageToken: String(Number(token) + 1) }),
        })
      }),
    )
    await expect(slice()).rejects.toThrow('gmail_api_failed')
    expect(await cursor()).toBe('100')
    expect(await slice()).toBe(true)
    expect(calls).toEqual(['0', '1', '2', '2'])
    expect(await cursor()).toBe('900')
  })
  it('a crash after a send claim replays the message without a second claim', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          historyId: '900',
          history: [{ messagesAdded: [{ message: { id: 'source', threadId: 'thread' } }] }],
        }),
      ),
    )
    let claims = 0,
      crash = true
    const process = async () =>
      runInDurableObject(box(), async (_obj, state) => {
        if (await reserveSend(state.storage, 'source', 'thread', 'fixed')) claims++
        if (crash) {
          crash = false
          throw new Error('simulated_crash')
        }
      })
    await expect(slice(process)).rejects.toThrow('simulated_crash')
    expect(await cursor()).toBe('100')
    expect(await slice(process)).toBe(true)
    expect(claims).toBe(1)
  })
  it('invalidates only the pagination token and keeps the original history baseline', async () => {
    let invalid = true
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = new URL(new Request(input).url),
          token = url.searchParams.get('pageToken') ?? '0'
        calls.push(token)
        expect(url.searchParams.get('startHistoryId')).toBe('100')
        if (token === 'next' && invalid) {
          invalid = false
          return Response.json({ error: { message: 'Invalid page token' } }, { status: 400 })
        }
        return Response.json({ historyId: '900', history: [], ...(token === '0' ? { nextPageToken: 'next' } : {}) })
      }),
    )
    expect(await slice()).toBe(false)
    expect(await cursor()).toBe('100')
    expect(await slice()).toBe(true)
    expect(calls).toEqual(['0', 'next', '0', 'next'])
  })
  it('keeps its checkpoint when a paginated Gmail 400 lacks evidence of a rejected page token', async () => {
    const calls: string[] = []
    let reject = true
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const token = new URL(new Request(input).url).searchParams.get('pageToken') ?? '0'
        calls.push(token)
        if (token === 'next' && reject)
          return Response.json(
            { error: { message: 'Invalid label', errors: [{ location: 'labelId' }] } },
            { status: 400 },
          )
        return Response.json({ historyId: '900', history: [], ...(token === '0' ? { nextPageToken: 'next' } : {}) })
      }),
    )
    await expect(slice()).rejects.toThrow('gmail_api_failed')
    expect(await cursor()).toBe('100')
    reject = false
    expect(await slice()).toBe(true)
    expect(calls).toEqual(['0', 'next', 'next'])
    expect(await cursor()).toBe('900')
  })
  it('recovery crosses 21 pages with a fixed date window and remains review-only', async () => {
    const modes: boolean[] = [],
      windows: string[] = []
    let watches = 0,
      audits = 0
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = new URL(new Request(input).url)
        if (url.pathname.endsWith('/history')) return new Response('', { status: 404 })
        if (url.pathname.endsWith('/watch')) {
          watches++
          return Response.json({ historyId: '900', expiration: String(Date.now() + 86400000) })
        }
        const p = Number(url.searchParams.get('pageToken') ?? 0)
        windows.push(url.searchParams.get('q')!)
        return Response.json({
          messages: [{ id: 'recovered-' + p, threadId: 'thread' }],
          ...(p < 20 ? { nextPageToken: String(p + 1) } : {}),
        })
      }),
    )
    const process = async (_id: string, recovery: boolean) => {
        modes.push(recovery)
      },
      audit = async () => {
        audits++
      }
    expect(await slice(process, audit)).toBe(false)
    expect(await cursor()).toBe('100')
    await evictDurableObject(box())
    let done = false
    for (let i = 0; i < 10 && !done; i++) done = await slice(process, audit)
    expect(done).toBe(true)
    expect(modes).toEqual(Array(21).fill(true))
    expect(new Set(windows).size).toBe(1)
    expect(windows[0]).toMatch(/^after:\d+ before:\d+/)
    expect(watches).toBe(1)
    expect(audits).toBe(1)
    expect(await cursor()).toBe('900')
  }, 20000)
  it('audit failure during recovery completion keeps the scan and cursor recoverable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = new URL(new Request(input).url)
        if (url.pathname.endsWith('/history')) return new Response('', { status: 404 })
        if (url.pathname.endsWith('/watch'))
          return Response.json({ historyId: '900', expiration: String(Date.now() + 86400000) })
        return Response.json({ messages: [] })
      }),
    )
    await expect(
      slice(
        async () => {},
        async () => {
          throw new Error('audit_unavailable')
        },
      ),
    ).rejects.toThrow('audit_unavailable')
    expect(await cursor()).toBe('100')
    expect(await slice()).toBe(true)
    expect(await cursor()).toBe('900')
  })
})

describe('urgent reviews independent of property and history status', () => {
  beforeEach(async () => {
    await seed()
  })
  it.each([false, true])('preserves urgency on unbound lost-key mail; recovery=%s', async recovery => {
    await env.DB.prepare('DELETE FROM thread_bindings').run()
    const providers = mockProviders({
      body: '鍵をなくしました。今夜入れません',
      historyExpired: recovery,
      historyMessage: true,
    })
    expect(await box().sync(ids.connection)).toEqual({ ok: true })
    expect(await env.DB.prepare('SELECT status,reason,urgent,property_id FROM inbox').first()).toEqual({
      status: 'review',
      reason: 'danger_tripwire',
      urgent: 1,
      property_id: null,
    })
    expect(providers.requests.filter(r => r.url.startsWith('https://api.typesafe.ai'))).toHaveLength(0)
    expect(providers.sends).toHaveLength(0)
  })
  it('applies the message admission budget to unbound mail and leaves the cursor pending', async () => {
    await env.DB.prepare('DELETE FROM thread_bindings').run()
    await env.DB.prepare('INSERT INTO usage VALUES(?,?,?,?)')
      .bind(ids.tenant, new Date().toISOString().slice(0, 10), 'messages', 500)
      .run()
    const providers = mockProviders({ historyMessage: true })
    expect(await box().sync(ids.connection)).toEqual({ ok: false, code: 'inbox_quota_exhausted', status: 503 })
    expect(await cursor()).toBe('100')
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
    expect(providers.sends).toHaveLength(0)
  })
})

async function populate(count: number, legacy = false) {
  await env.DB.prepare('DELETE FROM thread_bindings').run()
  await env.DB.prepare('DELETE FROM connections').run()
  if (legacy) {
    await env.DB.prepare('DROP TRIGGER connection_capacity_insert').run()
  }
  if (count)
    await env.DB.batch(
      Array.from({ length: count }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at) VALUES(?,?,?,?,?,'active',?)",
        ).bind(String(i).padStart(4, '0'), ids.tenant, 'sub-' + i, 'hash-' + i, 'synthetic', Date.now()),
      ),
    )
}
describe('scheduler boundaries and database admission', () => {
  beforeEach(async () => {
    await seed()
  })
  it.each([0, 99, 100])('has no idle wrap cycle for %i connections', async count => {
    await populate(count)
    const send = vi.fn(async () => {})
    const local = {
      ...cfg,
      JOBS: new Proxy(cfg.JOBS, { get: (target, key) => (key === 'send' ? send : Reflect.get(target, key, target)) }),
    }
    await maintenance(local)
    expect(send).toHaveBeenCalledTimes(count)
    await maintenance(local)
    expect(send).toHaveBeenCalledTimes(count * 2)
  })
  it.each([101, 200])('legacy %i connections all receive work without an empty cycle', async count => {
    await populate(count, true)
    const sent: string[] = [],
      send = vi.fn(async (body: { connectionId: string }) => {
        sent.push(body.connectionId)
      })
    const local = {
      ...cfg,
      JOBS: new Proxy(cfg.JOBS, { get: (target, key) => (key === 'send' ? send : Reflect.get(target, key, target)) }),
    }
    await maintenance(local)
    expect(sent).toHaveLength(100)
    await maintenance(local)
    expect(sent).toHaveLength(count)
    expect(new Set(sent).size).toBe(count)
    await maintenance(local)
    expect(sent).toHaveLength(count + 100)
  })
  it('wraps a stale cursor within the same invocation', async () => {
    await env.DB.prepare("INSERT INTO scheduler_state VALUES('connections','zzzz')").run()
    const send = vi.fn(async () => {}),
      local = { ...cfg, JOBS: new Proxy(cfg.JOBS, { get: (t, k) => (k === 'send' ? send : Reflect.get(t, k, t)) }) }
    await maintenance(local)
    expect(send).toHaveBeenCalledExactlyOnceWith({ connectionId: ids.connection, kind: 'maintenance' })
  })
  it('caps concurrent inserts and disconnected mailbox reconnects at 100', async () => {
    await populate(99)
    const insert = (id: string, status = 'active') =>
      env.DB.prepare(
        'INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at) VALUES(?,?,?,?,?,?,?)',
      )
        .bind(id, ids.tenant, id, id, 'synthetic', status, Date.now())
        .run()
    const results = await Promise.allSettled([insert('a'), insert('b')])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    await insert('disconnected', 'disconnected')
    await expect(
      env.DB.prepare("UPDATE connections SET status='active' WHERE id='disconnected'").run(),
    ).rejects.toThrow('connection_capacity_exceeded')
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM connections WHERE status<>'disconnected'").first()).toEqual({
      n: 100,
    })
  })
  it('uses the expiry indexes for global deletion candidates', async () => {
    for (const [table, column, index] of [
      ['inbox', 'expires_at', 'inbox_expiry'],
      ['audit_events', 'created_at', 'audit_expiry'],
      ['usage', 'bucket', 'usage_expiry'],
    ]) {
      const plan = await env.DB.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE ${column}<? ORDER BY ${column} LIMIT 1000`,
      )
        .bind(0)
        .all()
      expect(JSON.stringify(plan.results)).toContain(index)
    }
  })
  it('purges more than a single deletion page while preserving live rows', async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<1499)
      INSERT INTO audit_events(id,tenant_id,event,actor_id,result,created_at) SELECT 'old-'||x,?,'test','system','old',0 FROM n`,
    )
      .bind(ids.tenant)
      .run()
    await env.DB.prepare(
      "INSERT INTO audit_events(id,tenant_id,event,actor_id,result,created_at) VALUES('live',?,'test','system','live',?)",
    )
      .bind(ids.tenant, Date.now())
      .run()
    const local = {
      ...cfg,
      JOBS: new Proxy(cfg.JOBS, { get: (t, k) => (k === 'send' ? async () => {} : Reflect.get(t, k, t)) }),
    }
    await maintenance(local)
    expect(await env.DB.prepare('SELECT id FROM audit_events').all()).toMatchObject({ results: [{ id: 'live' }] })
  })
})

describe('private operational visibility and browser assets', () => {
  beforeEach(async () => {
    await seed()
  })
  it('limits operational status to the owner and current tenant, without content or secrets', async () => {
    await seedInbox('send_unknown')
    await env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at) VALUES('foreign',?,'foreign','foreign','secret','reconnect_required',?)",
    )
      .bind(ids.other, Date.now())
      .run()
    expect((await req('/api/operations', 'GET', undefined, true)).status).toBe(403)
    const response = await req('/api/operations'),
      data = await response.json()
    expect(data).toMatchObject({ connections: { active: 1, reconnectRequired: 0 }, inbox: { sendUnknown: 1 } })
    expect(JSON.stringify(data)).not.toMatch(/host@example|private-password|synthetic-refresh|What is the Wi-Fi|secret/)
  })
  it('serves separate CSS and compiled JS under a self-only CSP', async () => {
    const response = await worker.fetch(new Request(cfg.APP_ORIGIN + '/'), cfg)
    expect(response.headers.get('content-security-policy')).toContain("style-src 'self'")
    expect(response.headers.get('content-security-policy')).not.toContain('unsafe-inline')
    expect(await response.text()).toContain('href="/app.css"')
    const css = await worker.fetch(new Request(cfg.APP_ORIGIN + '/app.css'), cfg)
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
    const js = await worker.fetch(new Request(cfg.APP_ORIGIN + '/app.js'), cfg)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('text/javascript')
  })
})

describe('anonymous ingress admission', () => {
  beforeEach(async () => {
    await seed()
  })
  it('rejects OAuth before state writes and token exchange when IP or aggregate budget is exhausted', async () => {
    for (const binding of ['AUTH_INGRESS', 'INGRESS_GLOBAL'] as const) {
      const local = { ...cfg, [binding]: { limit: async () => ({ success: false }) } }
      const response = await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), local)
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('60')
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).toEqual({ n: 0 })
      expect(fetch).not.toHaveBeenCalled()
    }
  })
  it('rejects callback and push before JWT/provider work when admission is exhausted', async () => {
    const local = {
      ...cfg,
      AUTH_INGRESS: { limit: async () => ({ success: false }) },
      PUSH_INGRESS: { limit: async () => ({ success: false }) },
    }
    expect((await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic'), local)).status).toBe(429)
    expect(
      (await worker.fetch(new Request(cfg.APP_ORIGIN + '/webhooks/gmail', { method: 'POST' }), local)).status,
    ).toBe(429)
    // An organization's LINE webhook is admitted before its account is read or decrypted.
    const prepare = vi.spyOn(env.DB, 'prepare')
    expect(
      (await worker.fetch(new Request(cfg.APP_ORIGIN + '/webhooks/line/' + ids.tenant, { method: 'POST' }), local))
        .status,
    ).toBe(429)
    expect(prepare).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
  it('fails closed with missing admission binding', async () => {
    const local = { ...cfg }
    Reflect.deleteProperty(local, 'AUTH_INGRESS')
    expect((await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), local)).status).toBe(503)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).toEqual({ n: 0 })
  })
  it('hashes the platform IP and shares a bucket when IP is unavailable', async () => {
    const limit = vi.fn(async () => ({ success: false })),
      local = { ...cfg, AUTH_INGRESS: { limit } }
    await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/auth/login', { headers: { 'cf-connecting-ip': '203.0.113.5' } }),
      local,
    )
    expect(JSON.stringify(limit.mock.calls)).not.toContain('203.0.113.5')
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), local)
    await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), local)
    expect(limit.mock.calls[1]).toEqual(limit.mock.calls[2])
  })
  it('keys IPv6 by /64 so one prefix flooding sign-in cannot stop another person starting it', async () => {
    const real = { ...cfg, AUTH_INGRESS: env.AUTH_INGRESS, INGRESS_GLOBAL: env.INGRESS_GLOBAL },
      site = Math.floor(Math.random() * 0xffff),
      subnet = Math.floor(Math.random() * 0xfffe),
      prefix = `2001:db8:${site.toString(16)}:${subnet.toString(16)}`,
      login = (ip: string) =>
        worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login', { headers: { 'cf-connecting-ip': ip } }), real)
    // A full table from the former shared-state design no longer matters either.
    await env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<1999)
      INSERT INTO oauth_states(state_hash,browser_hash,kind,nonce,verifier_cipher,expires_at)
      SELECT 'seed-'||x,'browser','login','nonce','synthetic',? FROM n`,
    )
      .bind(Date.now() + 600000)
      .run()
    const flood: number[] = []
    for (let i = 0; i < 40; i++) flood.push((await login(`${prefix}:${i.toString(16)}:1:2:3`)).status)
    expect(flood.filter(s => s === 303).length).toBeLessThanOrEqual(20)
    expect(flood.slice(-5)).toEqual([429, 429, 429, 429, 429])
    // Another /64 under the same /48, and an IPv4 client, still start sign-in.
    expect((await login(`2001:db8:${site.toString(16)}:${(subnet + 1).toString(16)}::1`)).status).toBe(303)
    expect((await login(`198.51.100.${Math.floor(Math.random() * 250)}`)).status).toBe(303)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).toEqual({ n: 2000 })
  })
  it('gives sign-in, Gmail push and LINE webhooks separate aggregate buckets', async () => {
    const keys: string[] = []
    const local = {
      ...cfg,
      INGRESS_GLOBAL: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key)
          return { success: key !== 'gmail' }
        },
      },
    }
    expect(
      (await worker.fetch(new Request(cfg.APP_ORIGIN + '/webhooks/gmail', { method: 'POST' }), local)).status,
    ).toBe(429)
    // The LINE webhook passes its own aggregate admission and only then looks for the organization.
    const line = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/webhooks/line/' + crypto.randomUUID(), { method: 'POST' }),
      local,
    )
    expect(line.status).toBe(503)
    expect((await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login'), local)).status).toBe(303)
    expect(keys).toEqual(['gmail', 'line', 'oauth'])
  })
  it('exercises the actual local Cloudflare rate binding', async () => {
    const key = 'nfr-' + crypto.randomUUID(),
      outcomes = []
    for (let i = 0; i < 25; i++) outcomes.push(await env.AUTH_INGRESS.limit({ key }))
    expect(outcomes.some(x => x.success)).toBe(true)
    expect(outcomes.some(x => !x.success)).toBe(true)
  })
})
