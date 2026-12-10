import { env } from 'cloudflare:workers'
import {
  reset,
  runInDurableObject,
  evictDurableObject,
  createMessageBatch,
  createExecutionContext,
  getQueueResult,
} from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cfg, ids, seed, seedInbox, req, mockProviders, assessment, faq } from './fixtures'
import { quota } from '../src/managed/db'
import { reserveSend, finishSend } from '../src/managed/send-ledger'
import worker from '../src/managed/index'
import { seal, inboxAad } from '../src/managed/crypto'
import { exceptionDraft } from '../src/managed/drafts'
import type { ManagedEnv } from '../src/managed/types'

beforeEach(async () => {
  await seed()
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

describe('real D1 tenant and approval boundaries', () => {
  it('ignores spoofed tenant headers and returns only session organization data', async () => {
    const r = await worker.fetch(
      new Request('https://app.example.test/api/properties', {
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          'x-tenant-id': ids.other,
        },
      }),
      cfg,
    )
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject([{ id: ids.property, tenant_id: ids.tenant }])
  })
  it('rejects foreign property reads and mutations', async () => {
    expect((await req('/api/properties/' + ids.foreignProperty + '/facts')).status).toBe(404)
    expect(
      (
        await req('/api/properties/' + ids.foreignProperty + '/mode', 'PUT', {
          mode: 'auto',
          consent: true,
          expectedConfigRevision: 1,
        })
      ).status,
    ).toBe(404)
  })
  it('requires authenticated session, CSRF, origin and current membership', async () => {
    expect((await worker.fetch(new Request('https://app.example.test/api/me'), cfg)).status).toBe(401)
    expect((await req('/api/properties', 'POST', { name: 'test' }, false, false)).status).toBe(403)
    expect((await req('/api/properties', 'POST', { name: 'test' }, false, true, 'https://evil.example')).status).toBe(
      403,
    )
    await env.DB.prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?').bind(ids.tenant, ids.user).run()
    expect((await req('/api/me')).status).toBe(401)
  })
  it('prevents viewer configuration changes and tenant switches without membership', async () => {
    expect((await req('/api/properties', 'POST', { name: 'test' }, true)).status).toBe(403)
    expect((await req('/api/tenant', 'PATCH', { tenantId: ids.other })).status).toBe(403)
  })
  it('creates property in draft-only and ignores no client-provided mode', async () => {
    const r = await req('/api/properties', 'POST', { name: 'New House' })
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ mode: 'draft_only' })
    expect((await req('/api/properties', 'POST', { name: 'Unsafe', mode: 'auto' })).status).toBe(400)
  })
  it('database rejects cross-tenant property/connection relationships', async () => {
    await expect(
      env.DB.prepare(
        'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?)',
      )
        .bind(ids.tenant, ids.connection, 'bad-thread', ids.foreignProperty, ids.user, Date.now())
        .run(),
    ).rejects.toThrow()
  })
  it('concurrent settings edits create only one immutable config version', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        req('/api/properties/' + ids.property + '/facts', 'PUT', {
          facts: { wifi_password: 'replacement' },
          confirmed: true,
          expectedConfigRevision: 1,
        }),
      ),
    )
    expect(results.filter(r => r.status === 200)).toHaveLength(1)
    expect(
      await env.DB.prepare('SELECT config_revision,facts_revision FROM properties WHERE id=?')
        .bind(ids.property)
        .first(),
    ).toMatchObject({ config_revision: 2, facts_revision: 2 })
  })
  it('atomic tenant quota never exceeds the ceiling', async () => {
    const claims = await Promise.all(Array.from({ length: 20 }, () => quota(cfg, ids.tenant, 'test', 5)))
    expect(claims.filter(Boolean)).toHaveLength(5)
  })
  it('initial operator gate blocks mode changes even if owner asks', async () => {
    const local = { ...cfg, SEND_ENABLED: 'false' }
    const r = await worker.fetch(
      new Request('https://app.example.test/api/properties/' + ids.property + '/mode', {
        method: 'PUT',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'auto', consent: true, expectedConfigRevision: 1 }),
      }),
      local,
    )
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'send_release_closed' })
  })
  it('read-only Gmail mode blocks enabling sends and reports the effective gate when send flags are open', async () => {
    const local = { ...cfg, GMAIL_ACCESS_MODE: 'readonly' }
    const request = (path: string, method = 'GET', body?: unknown) =>
      new Request(cfg.APP_ORIGIN + path, {
        method,
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    expect(await (await worker.fetch(request('/api/me'), local)).json()).toMatchObject({
      sendEnabled: false,
      autoReleased: false,
    })
    expect(await (await worker.fetch(request('/health'), local)).json()).toMatchObject({ sendEnabled: false })
    const response = await worker.fetch(
      request('/api/properties/' + ids.property + '/mode', 'PUT', {
        mode: 'manual',
        consent: true,
        expectedConfigRevision: 1,
      }),
      local,
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'send_release_closed' })
  })
  it('audit excludes guest bodies, property secrets and OAuth tokens', async () => {
    await seedInbox()
    const r = await req('/api/inbox')
    expect(r.status).toBe(200)
    const audit = JSON.stringify(await (await req('/api/audit')).json())
    expect(audit).toContain('inbox_viewed')
    for (const privateValue of ['private-password', 'What is the Wi-Fi', 'synthetic-refresh', 'host@example.test'])
      expect(audit).not.toContain(privateValue)
  })
  it('review pagination keeps timestamp ties and excludes resolved items', async () => {
    const stamp = Date.now() - 1000,
      second = '99999999-9999-4999-8999-999999999999',
      sent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await seedInbox('review', ids.item, 'first', stamp)
    await seedInbox('review', second, 'second', stamp)
    await seedInbox('sent', sent, 'sent', stamp)
    const page = (await (await req('/api/inbox')).json()) as { id: string }[]
    expect(page.map(r => r.id)).toEqual([second, ids.item])
    const older = (await (await req('/api/inbox?before=' + stamp + '&beforeId=' + second)).json()) as { id: string }[]
    expect(older.map(r => r.id)).toEqual([ids.item])
  })
  it('a failed organization deletion can resume while all normal access stays stopped', async () => {
    await env.DB.prepare("UPDATE tenants SET status='deleting' WHERE id=?").bind(ids.tenant).run()
    mockProviders()
    expect((await req('/api/me')).status).toBe(401)
    expect((await req('/api/properties', 'POST', { name: 'Blocked' })).status).toBe(401)
    expect((await req('/api/tenant', 'DELETE', { confirm: 'DELETE' })).status).toBe(200)
    expect(await env.DB.prepare('SELECT id FROM tenants WHERE id=?').bind(ids.tenant).first()).toBeNull()
    expect(await env.DB.prepare('SELECT id FROM users WHERE id=?').bind(ids.user).first()).toBeNull()
  })
})
describe('persistent send ledger in workerd', () => {
  it('parallel claims for the same source message have only one winner', async () => {
    const box = env.MAILBOX.getByName(ids.connection)
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        runInDurableObject(box, (_obj, state) => reserveSend(state.storage, 'same', 'thread', 'stable')),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    await evictDurableObject(box)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        reserveSend(state.storage, 'same', 'thread', 'stable'),
      ),
    ).toBe(false)
  })
  it('unknown attempts block different messages in the same thread without TTL release', async () => {
    const box = env.MAILBOX.getByName(ids.connection)
    await runInDurableObject(box, async (_obj, state) => {
      expect(await reserveSend(state.storage, 'first', 'thread', 'one')).toBe(true)
      await finishSend(state.storage, 'first', 'thread', 'unknown')
    })
    await evictDurableObject(box)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        reserveSend(state.storage, 'second', 'thread', 'two'),
      ),
    ).toBe(false)
  })
})
describe('manual and automatic sends share the same one-attempt boundary', () => {
  it('double-click approval makes exactly one Gmail send', async () => {
    await seedInbox()
    const providers = mockProviders()
    await Promise.all([
      req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true }),
      req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true }),
    ])
    expect(providers.sends).toHaveLength(1)
    expect(await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      status: 'sent',
    })
  })
  it('Gmail failure stays unknown across approval retry and eviction', async () => {
    await seedInbox()
    const providers = mockProviders({ sendFailure: true })
    await (await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })).text()
    expect(await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      status: 'send_unknown',
    })
    await evictDurableObject(env.MAILBOX.getByName(ids.connection))
    await (await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })).text()
    expect(providers.sends).toHaveLength(1)
  }, 15000) // workerd eviction drains outstanding RPC capabilities before returning.
  it('rejects approval when source thread changed', async () => {
    await seedInbox()
    const providers = mockProviders({ newer: true })
    await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })
    expect(providers.sends).toHaveLength(0)
    expect(await env.DB.prepare('SELECT reason FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      reason: 'thread_changed',
    })
  })
  it('draft-only blocks both approval and arbitrary destination fields', async () => {
    await seedInbox()
    await env.DB.prepare("UPDATE properties SET mode='draft_only' WHERE id=?").bind(ids.property).run()
    const providers = mockProviders()
    expect((await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })).status).toBe(409)
    expect(
      (await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true, to: 'evil@example.com' })).status,
    ).toBe(400)
    expect(providers.sends).toHaveLength(0)
  })
  it('changed facts invalidate stale approval', async () => {
    await seedInbox()
    await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
    const providers = mockProviders()
    await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })
    expect(providers.sends).toHaveLength(0)
    expect(await env.DB.prepare('SELECT reason FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      reason: 'version_changed',
    })
  })
  it('failed audit write prevents send attempt', async () => {
    await seedInbox()
    const providers = mockProviders()
    await env.DB.exec(
      "CREATE TRIGGER deny_send_audit BEFORE INSERT ON audit_events WHEN NEW.event='send_authorized' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )
    expect((await req('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true })).status).toBe(503)
    expect(providers.sends).toHaveLength(0)
  })
})
describe('Gmail sync and safe queue failure', () => {
  it('generated draft can never use the automatic send path', async () => {
    const content = await seedInbox('auto_ready')
    content.draftSource = 'generated'
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(cfg, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: ids.item }), content),
        ids.item,
      )
      .run()
    await env.DB.prepare("UPDATE properties SET mode='auto' WHERE id=?").bind(ids.property).run()
    const providers = mockProviders({ historyMessage: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.sends).toHaveLength(0)
    expect(await env.DB.prepare('SELECT status,reason FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      status: 'review',
      reason: 'auto_not_eligible',
    })
  })
  it('optional generation outage returns empty draft and never retries', async () => {
    const run = vi.fn(async () => {
        throw new Error('model_unavailable')
      }),
      local = { ...cfg, EXCEPTION_DRAFTS_ENABLED: 'true', AI: { run } as unknown as Ai } satisfies ManagedEnv
    expect(
      await exceptionDraft(local, ids.tenant, 'wifi setup question', assessment(), [faq], {
        wifi_ssid: 'Synthetic',
        wifi_password: 'synthetic',
      }),
    ).toBe('')
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('danger and missing Jev block generation before any model call', async () => {
    const run = vi.fn(),
      local = { ...cfg, EXCEPTION_DRAFTS_ENABLED: 'true', AI: { run } as unknown as Ai } satisfies ManagedEnv
    expect(await exceptionDraft(local, ids.tenant, 'refund and wifi', assessment(), [faq], {})).toBe('')
    expect(await exceptionDraft(local, ids.tenant, 'wifi', null, [faq], {})).toBe('')
    const a = assessment()
    a.nouls.safety = 0.1
    expect(await exceptionDraft(local, ids.tenant, 'wifi', a, [faq], {})).toBe('')
    expect(run).not.toHaveBeenCalled()
  })
  it('safe scoped FAQ sends approved template once despite duplicate sync', async () => {
    await env.DB.prepare("UPDATE properties SET mode='auto' WHERE id=?").bind(ids.property).run()
    const providers = mockProviders({ historyMessage: true })
    const box = env.MAILBOX.getByName(ids.connection)
    await Promise.all([box.sync(ids.connection), box.sync(ids.connection)])
    expect(providers.sends).toHaveLength(1)
    const calls = providers.requests.filter(r => r.url.includes('typesafe'))
    // The draft judgment and the separate, unchanged send judgment each use two calls.
    expect(calls.map(c => Object.keys(JSON.parse(c.body).questions).includes('category'))).toEqual([
      false,
      false,
      true,
      false,
    ])
    expect(JSON.stringify(calls)).not.toContain('private-password')
    expect(
      await env.DB.prepare('SELECT status,reason FROM inbox WHERE message_id=?').bind('gmail-message').first(),
    ).toEqual({ status: 'sent', reason: 'gmail_sent' })
  })
  it('Jev outage leaves a durable review even when the FAQ is otherwise answerable', async () => {
    await env.DB.prepare("UPDATE properties SET mode='auto' WHERE id=?").bind(ids.property).run()
    const providers = mockProviders({ historyMessage: true, jevFailure: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.sends).toHaveLength(0)
    expect(await env.DB.prepare('SELECT status FROM inbox WHERE message_id=?').bind('gmail-message').first()).toEqual({
      status: 'review',
    })
  })
  it('history expiry reviews recovered messages and establishes fresh cursor', async () => {
    await env.DB.prepare("UPDATE properties SET mode='auto' WHERE id=?").bind(ids.property).run()
    const providers = mockProviders({ historyExpired: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(await env.DB.prepare('SELECT reason FROM inbox WHERE message_id=?').bind('gmail-message').first()).toEqual({
      reason: 'history_recovery',
    })
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
    ).toBe('200')
  })
  it('watch renewal does not overwrite existing history cursor', async () => {
    await env.DB.prepare('UPDATE connections SET watch_expires_at=1 WHERE id=?').bind(ids.connection).run()
    mockProviders()
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
    ).toBe('101')
  })
  it('revoked token is removed and requires reconnect', async () => {
    mockProviders({ revoke: true })
    expect(await env.MAILBOX.getByName(ids.connection).sync(ids.connection)).toMatchObject({
      ok: false,
      code: 'gmail_refresh_failed',
    })
    expect(
      await env.DB.prepare('SELECT status,token_cipher FROM connections WHERE id=?').bind(ids.connection).first(),
    ).toEqual({ status: 'reconnect_required', token_cipher: null })
  })
  it('mail body cannot choose a property without approved binding', async () => {
    await env.DB.prepare('DELETE FROM thread_bindings').run()
    const providers = mockProviders({ historyMessage: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(
      await env.DB.prepare('SELECT property_id,reason FROM inbox WHERE message_id=?').bind('gmail-message').first(),
    ).toEqual({ property_id: null, reason: 'property_confirmation_required' })
  })
  it('rejects DO identity mismatch even via private binding', async () => {
    expect(await env.MAILBOX.getByName(ids.other).sync(ids.connection)).toMatchObject({
      ok: false,
      code: 'mailbox_identity_mismatch',
    })
  })
  it('malformed queue jobs cannot inject tenant or destinations', async () => {
    const batch = createMessageBatch('managed-jobs', [
      {
        id: 'bad',
        timestamp: Date.now(),
        attempts: 1,
        body: { connectionId: ids.connection, tenantId: ids.other, to: 'evil@example.com' },
      },
    ])
    await worker.queue(batch, cfg)
    const result = await getQueueResult(batch, createExecutionContext())
    expect(result.explicitAcks).toContain('bad')
    expect(result.retryMessages).toHaveLength(0)
  })
  it('retry keeps history cursor and DLQ records degraded without sending', async () => {
    const providers = mockProviders({ revoke: true }),
      message = { id: 'retry', timestamp: Date.now(), attempts: 1, body: { connectionId: ids.connection } }
    const batch = createMessageBatch('managed-gmail', [message])
    await worker.queue(batch, cfg)
    expect((await getQueueResult(batch, createExecutionContext())).retryMessages).toHaveLength(1)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
    ).toBe('100')
    await env.DB.prepare("UPDATE connections SET status='active' WHERE id=?").bind(ids.connection).run()
    const dlq = createMessageBatch('managed-gmail-dlq', [{ ...message, id: 'exhausted' }])
    await worker.queue(dlq, cfg)
    expect((await getQueueResult(dlq, createExecutionContext())).explicitAcks).toContain('exhausted')
    expect(
      await env.DB.prepare('SELECT status,last_error FROM connections WHERE id=?').bind(ids.connection).first(),
    ).toEqual({ status: 'degraded', last_error: 'queue_exhausted' })
    expect(providers.sends).toHaveLength(0)
  })
})
