import { inquiryLineReportStatements } from '../src/managed/line-delivery-reports'
import { auditTenant } from '../src/managed/daily-audit'
import { findingAad } from '../src/managed/daily-audit-store'
import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import worker, { maintenance } from '../src/managed/index'
import { ids, seed, seedInbox, betaEnv, metadata, mockProviders, verifiedNotification } from './fixtures'
import { hash, open, seal, inboxAad } from '../src/managed/crypto'
import { connection, inbox } from '../src/managed/db'
import { runtimeScope } from '../src/managed/beta-mailbox'
import { liveScopeKey } from '../src/managed/live-review'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { notificationStatements, flushTenantNotifications } from '../src/managed/notification-delivery'
import {
  accountAad,
  initialNotificationSettings,
  notificationMonth,
  recipientLineAad,
} from '../src/managed/notification-settings'
import { InquiryDedup } from '../src/managed/inquiry-dedup'
import { PARTIAL_ARRIVAL_NOTE } from '../src/managed/line-presentation'
import { guestMessageLink, saveHostNotice } from '../src/managed/host-replies'
import { matchStoredHostReplies } from '../src/managed/host-reply-matching'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { assessNotificationIntent } from '../src/managed/notification-intent'
import { parseAirbnbEmail } from '../src/parser'
import { requireAllowedHash } from '../src/managed/access'
import { parseNotification, GmailClient } from '../src/managed/gmail'
import type { ManagedEnv, Content } from '../src/managed/types'

const people = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: '共同ホストA',
    email: 'host-a@example.test',
    lineEnabled: true,
    emailEnabled: false,
    operator: false,
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: '共同ホストB',
    email: 'host-b@example.test',
    lineEnabled: true,
    emailEnabled: false,
    operator: false,
  },
  {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    name: '運営担当',
    email: 'operator@example.test',
    lineEnabled: false,
    emailEnabled: true,
    operator: true,
  },
]
const accountKey = 'U' + 'f'.repeat(32)
const users = ['U' + '1'.repeat(32), 'U' + '2'.repeat(32)]
let local: ManagedEnv,
  now: number,
  providerUsed: number,
  quotaUnavailable: boolean,
  pushes: { key: string; to: string; messages: unknown[]; bearer: string }[]
const mail = vi.fn(async (_message: unknown) => ({ messageId: 'synthetic-mail-id' }))
const provider = vi.fn<typeof fetch>()
async function request(path: string, method = 'GET', body?: unknown, viewer = false, csrf = true, config = local) {
  return worker.fetch(
    new Request('https://app.example.test' + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: 'https://app.example.test',
        'content-type': 'application/json',
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    config,
  )
}
async function configure() {
  expect(
    (
      await request('/api/notifications/line-account', 'PUT', {
        expectedRevision: 0,
        accessToken: 'synthetic-line-access-token',
        channelSecret: 'a'.repeat(32),
      })
    ).status,
  ).toBe(200)
  expect(
    (await request('/api/notifications', 'PUT', { expectedRevision: 1, enabled: true, recipients: people })).status,
  ).toBe(200)
  for (let i = 0; i < 2; i++)
    await env.DB.prepare('UPDATE notification_recipients SET line_cipher=?,line_hash=? WHERE id=?')
      .bind(await seal(local, recipientLineAad(ids.tenant, people[i].id), users[i]), await hash(users[i]), people[i].id)
      .run()
}
async function event(n = 0, urgent = false, reason?: string, extra: Partial<Content> = {}) {
  const id = `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`
  const parsed = parseAirbnbEmail({ html: verifiedNotification('What is the Wi-Fi password?') }, { strict: true })
  const body = parsed.contextText!
  const content = await seedInbox('draft_only', id, 'event-' + n, now + n, {
    body,
    structure: structureNotification(body.split('\n'), parsed.warnings),
    internalDate: now + n,
    ...extra,
  })
  if (urgent) await env.DB.prepare('UPDATE inbox SET urgent=1 WHERE id=?').bind(id).run()
  if (reason) await env.DB.prepare("UPDATE inbox SET reason=?,status='review' WHERE id=?").bind(reason, id).run()
  const item = await inbox(local, ids.tenant, id)
  const statements = await notificationStatements(local, await connection(local, ids.connection), item, content)
  if (statements.length) await env.DB.batch(statements)
  return id
}
beforeEach(async () => {
  now = Date.parse('2026-10-30T03:00:00Z')
  vi.spyOn(Date, 'now').mockReturnValue(now)
  await seed('draft_only')
  providerUsed = 60
  quotaUnavailable = false
  pushes = []
  local = {
    ...(await betaEnv({ maxNotifications: 70, before: Math.floor(now / 1000) + 7200 })),
    NOTIFICATION_EMAIL: { send: mail },
    NOTIFICATION_EMAIL_FROM: 'notify@verified.example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify(people.map(p => p.email)),
  }
  mail.mockClear()
  provider.mockReset().mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.pathname === '/v2/bot/info') return Response.json({ userId: accountKey, basicId: '@synthetic' })
    if (url.pathname === '/v2/bot/message/quota')
      return quotaUnavailable ? new Response(null, { status: 503 }) : Response.json({ type: 'limited', value: 200 })
    if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: providerUsed })
    if (url.pathname === '/v2/bot/message/push') {
      pushes.push({
        ...((await request.json()) as { to: string; messages: unknown[] }),
        key: request.headers.get('x-line-retry-key')!,
        bearer: request.headers.get('authorization')!,
      })
      return Response.json({})
    }
    throw new Error('external_network_disabled')
  })
  vi.stubGlobal('fetch', provider)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})

it('saves Gmail progress and durable notification work even when the notification coordinator is unavailable', async () => {
  await configure()
  const gmail = mockProviders({ body: '玄関から水漏れしています。', historyMessage: true })
  const fetchGmail = gmail.mock.getMockImplementation()!
  gmail.mock.mockImplementation(async (input, init) => {
    const url = new URL(new Request(input).url)
    if (url.hostname === 'api.line.me') return provider(input, init)
    const response = await fetchGmail(input, init)
    if (!url.pathname.endsWith('/messages/gmail-message') || url.searchParams.get('format') !== 'metadata')
      return response
    const message = (await response.json()) as ReturnType<typeof metadata>
    return Response.json({ ...message, internalDate: String(now) })
  })
  const unavailable = vi.fn(async () => ({ ok: false, code: 'operation_failed', status: 503 }))
  const namespace = local.MAILBOX
  const isolated = {
    ...local,
    MAILBOX: new Proxy(namespace, {
      get(target, key) {
        if (key === 'getByName')
          return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
            name === 'notifications:' + ids.tenant
              ? { flushNotifications: unavailable, scheduleNotifications: unavailable }
              : namespace.getByName(name, options)
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }),
  }
  const box = env.MAILBOX.getByName(ids.connection)
  const scope = (await runtimeScope(local, await connection(local, ids.connection)))!
  const cursorKey = 'live:' + (await liveScopeKey(scope)) + ':history'
  const { result, history } = await runInDurableObject(box, async (_obj, state) => {
    await state.storage.put(cursorKey, '100')
    return {
      result: await new MailboxCoordinator(state, isolated).sync(ids.connection),
      history: await state.storage.get(cursorKey),
    }
  })
  expect(result).toEqual({ ok: true })
  expect(history).toBe('101')
  expect(await connection(local, ids.connection)).toMatchObject({ last_sync_at: now, last_error: null })
  expect(
    await env.DB.prepare(
      `SELECT count(DISTINCT i.id) AS saved,count(d.event_id) AS queued FROM inbox i
        JOIN notification_events e ON e.id=i.id JOIN notification_deliveries d ON d.event_id=e.id
        WHERE i.connection_id=? AND d.batch_id IS NULL`,
    )
      .bind(ids.connection)
      .first(),
  ).toMatchObject({ saved: 1, queued: 3 })
  expect(pushes).toEqual([])
  expect(mail).not.toHaveBeenCalled()
  expect(gmail.sends).toEqual([])
})

it('recovers a missed wake despite Gmail queue failure and retries delivery from persisted work', async () => {
  // Keep native automatic invocation in the future while the test drives the alarm.
  const wallClock = (await env.DB.prepare('SELECT unixepoch()*1000 AS ms').first<number>('ms'))!
  now = wallClock + 60000
  vi.spyOn(Date, 'now').mockReturnValue(now)
  await betaEnv()
  await env.DB.prepare('UPDATE sessions SET expires_at=?')
    .bind(now + 86400000)
    .run()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=?')
    .bind(now + 86400000, now)
    .run()
  await configure()
  await event(401, true)
  const namespace = local.MAILBOX
  const coordinator = namespace.getByName('notifications:' + ids.tenant)
  const scheduleNotifications = (tenant: string) =>
    runInDurableObject(coordinator, (_obj, state) => new MailboxCoordinator(state, local).scheduleNotifications(tenant))
  const queueFailure = new Error('synthetic Gmail queue failure')
  const recovery = {
    ...local,
    JOBS: {
      send: async () => {
        throw queueFailure
      },
    } as unknown as Queue,
    MAILBOX: new Proxy(namespace, {
      get(target, key) {
        if (key === 'getByName')
          return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
            name === 'notifications:' + ids.tenant ? { scheduleNotifications } : namespace.getByName(name, options)
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }),
  }
  await expect(maintenance(recovery)).rejects.toThrow(queueFailure)
  await runInDurableObject(coordinator, async (_obj, state) => {
    expect(await state.storage.get('notificationTenant')).toBe(ids.tenant)
    expect(await state.storage.getAlarm()).toBeGreaterThan(wallClock)
    await env.DB.prepare(
      "CREATE TRIGGER reject_notification_batch BEFORE INSERT ON notification_batches BEGIN SELECT RAISE(ABORT,'synthetic delivery failure'); END",
    ).run()
    await expect(new MailboxCoordinator(state, local).alarm()).rejects.toThrow('mailbox_operation_failed')
    expect(pushes).toEqual([])
    expect(mail).not.toHaveBeenCalled()
    await env.DB.prepare('DROP TRIGGER reject_notification_batch').run()
    await new MailboxCoordinator(state, local).alarm()
    await new MailboxCoordinator(state, local).alarm()
    expect(pushes).toHaveLength(2)
    expect(mail).not.toHaveBeenCalled() // The accepted host LINE covers the operator fallback.
    await state.storage.deleteAlarm()
  })
})

it.each(['unconfigured', 'readable', 'unreadable'])(
  'retains an inquiry while delivery is unavailable (%s)',
  async legacy => {
    if (legacy !== 'unconfigured') await initialNotificationSettings(local, ids.tenant, now).run()
    if (legacy === 'unreadable')
      await env.DB.prepare('UPDATE mailbox_settings SET line_cipher=? WHERE tenant_id=? AND connection_id=?')
        .bind('unreadable-older-ciphertext', ids.tenant, ids.connection)
        .run()
    const gmail = mockProviders({ body: '玄関から水漏れしています。', historyMessage: true })
    const fetchGmail = gmail.mock.getMockImplementation()!
    gmail.mock.mockImplementation(async (input, init) => {
      const url = new URL(new Request(input).url)
      if (url.hostname === 'api.line.me') return provider(input, init)
      const response = await fetchGmail(input, init)
      if (!url.pathname.endsWith('/messages/gmail-message') || url.searchParams.get('format') !== 'metadata')
        return response
      const message = (await response.json()) as ReturnType<typeof metadata>
      message.internalDate = String(now)
      return Response.json(message)
    })

    const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    )

    expect(result.ok).toBe(true)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox WHERE tenant_id=?').bind(ids.tenant).first()).toEqual({
      n: 1,
    })
    for (const table of ['line_outbox', 'line_followups', 'notification_events', 'notification_batches'])
      expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).toEqual({ n: 0 })
    expect(pushes).toHaveLength(0)
    expect(mail).not.toHaveBeenCalled()
    expect(gmail.sends).toHaveLength(0)
  },
)

it('leaves an old pending outbox row for cleanup without attempting a LINE push', async () => {
  const id = await event()
  const item = await inbox(local, ids.tenant, id)
  const c = await connection(local, ids.connection)
  const scope = (await runtimeScope(local, c))!
  const legacyId = crypto.randomUUID()
  await env.DB.prepare(
    'INSERT INTO line_outbox(id,tenant_id,connection_id,inbox_id,scope_hash,route_hash,source_hash,payload_cipher,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  )
    .bind(
      legacyId,
      ids.tenant,
      ids.connection,
      id,
      await liveScopeKey(scope),
      await hash(JSON.stringify({ tenantId: ids.tenant, connectionId: ids.connection, userId: 'U' + 'a'.repeat(32) })),
      await hash(item.content_cipher!),
      await seal(local, `line:${ids.tenant}:${ids.connection}:${legacyId}`, {
        to: 'U' + 'a'.repeat(32),
        messages: [{ type: 'text', text: 'Synthetic historical notification' }],
      }),
      now,
      now + 600000,
    )
    .run()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=? WHERE id=?')
    .bind(now + 2 * 86400000, now, ids.connection)
    .run()
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).maintain(ids.connection),
    ),
  ).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT state,attempts FROM line_outbox WHERE id=?').bind(legacyId).first()).toEqual({
    state: 'pending',
    attempts: 0,
  })
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
})

it('warns the operator once per read limit before intake stops', async () => {
  await configure()
  const scope = (await runtimeScope(local, await connection(local, ids.connection)))!
  const key = await liveScopeKey(scope)
  await env.DB.prepare("INSERT INTO live_review_budgets(scope_hash,metric,value) VALUES(?,'reads',?)")
    .bind(key, Math.ceil(scope.maxMessages * 0.8))
    .run()
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  const rows = await env.DB.prepare(
    "SELECT channel,reason,state FROM notification_batches WHERE reason='read_limit_approaching'",
  ).all()
  expect(rows.results).toEqual([{ channel: 'email', reason: 'read_limit_approaching', state: 'accepted' }])
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Stay Inbox：メール取得上限が近づいています' }))
  expect(pushes).toHaveLength(0)
})

it.each([
  ['reconnect_required', 'gmail_reconnect', 'Gmailの再接続が必要です'],
  ['degraded', 'sync_stalled', 'Gmailの新着監視の更新が止まっています'],
] as const)('alerts the operator by email once for a %s mailbox', async (status, reason, text) => {
  await configure()
  await env.DB.prepare('UPDATE connections SET status=?,last_error=? WHERE id=?')
    .bind(status, 'queue_exhausted', ids.connection)
    .run()
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(text) }))
  expect(
    await env.DB.prepare('SELECT channel,state FROM notification_batches WHERE reason=?').bind(reason).first(),
  ).toEqual({ channel: 'email', state: 'accepted' })
  expect(pushes).toHaveLength(0)
})

it.each(['profile_cipher', 'line_cipher'] as const)(
  'delivers to an intact recipient even when another recipient has malformed %s',
  async column => {
    await configure()
    await event(201)
    await env.DB.prepare(`UPDATE notification_recipients SET ${column}=? WHERE id=?`)
      .bind('{invalid', people[0].id)
      .run()
    await flushedTexts()
    expect(pushes.map(push => push.to)).toEqual([users[1]])
    const pending = await env.DB.prepare('SELECT batch_id FROM notification_deliveries WHERE recipient_id=?')
      .bind(people[0].id)
      .first()
    expect(pending).toEqual({ batch_id: null })
  },
)
it('processes other inquiries while a retained key is missing, then resumes once the key returns', async () => {
  await configure()
  const deferredId = await event(202),
    ordinaryId = await event(203),
    item = await inbox(local, ids.tenant, deferredId),
    keys = JSON.parse(local.TOKEN_KEYRING!) as Record<string, string>,
    keyring = JSON.stringify({ ...keys, previous: keys[local.ACTIVE_KEY_ID] })
  const cipher = await seal(
    { ...local, TOKEN_KEYRING: keyring, ACTIVE_KEY_ID: 'previous' },
    inboxAad(item),
    await open(local, inboxAad(item), item.content_cipher!),
  )
  await env.DB.batch([
    env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind(cipher, deferredId),
    env.DB.prepare('UPDATE notification_events SET source_hash=? WHERE id=?').bind(await hash(cipher), deferredId),
  ])
  const accepted = (id: string) =>
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
       WHERE d.event_id=? AND b.channel='line' AND b.state='accepted'`,
    )
      .bind(id)
      .first('n')
  await flushedTexts()
  expect(pushes).toHaveLength(2)
  expect(await accepted(ordinaryId)).toBe(2)
  expect(await accepted(deferredId)).toBe(0)
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_deliveries WHERE event_id=? AND batch_id IS NULL')
      .bind(deferredId)
      .first('n'),
  ).toBe(3)
  local.TOKEN_KEYRING = keyring
  vi.spyOn(Date, 'now').mockReturnValue(now + 122000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(4)
  expect(await accepted(deferredId)).toBe(2)
})
it('preserves pending LINE and lets new notifications use email when the account credentials cannot be read', async () => {
  await configure()
  await event(224, true)
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const response = await original(input, init)
    return new URL(new Request(input, init).url).pathname.endsWith('/push')
      ? new Response(null, { status: 503 })
      : response
  })
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  await env.DB.prepare("UPDATE tenant_line_accounts SET credentials_cipher='{invalid' WHERE tenant_id=?")
    .bind(ids.tenant)
    .run()
  const newId = await event(225, true)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE state='pending' AND channel='line' AND attempts=1",
    ).first('n'),
  ).toBe(2)
  expect(
    await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
       WHERE d.event_id=? AND b.state='accepted' AND b.channel='email'`,
    )
      .bind(newId)
      .first('n'),
  ).toBeGreaterThan(0)
})

it('saves a tenant sender encrypted, returns only account metadata, and blocks viewer/CSRF writes', async () => {
  await configure()
  const response = await request('/api/notifications')
  const text = await response.text()
  expect(text).toContain('共同ホストA')
  expect(text).not.toContain('synthetic-line-access-token')
  expect(text).not.toContain('a'.repeat(32))
  const row = await env.DB.prepare('SELECT credentials_cipher FROM tenant_line_accounts').first<{
    credentials_cipher: string
  }>()
  expect(row!.credentials_cipher).not.toContain('synthetic-line-access-token')
  expect(await open(local, accountAad(ids.tenant), row!.credentials_cipher)).toMatchObject({
    accessToken: 'synthetic-line-access-token',
  })
  expect((await request('/api/notifications', 'GET', undefined, true)).status).toBe(403)
  expect(
    (await request('/api/notifications', 'PUT', { expectedRevision: 2, enabled: false, recipients: [] }, false, false))
      .status,
  ).toBe(403)
  expect(
    (await request('/api/notifications', 'PUT', { expectedRevision: 0, enabled: false, recipients: [] })).status,
  ).toBe(409)
})
it('does not share one sending official account between tenants', async () => {
  await configure()
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE token_hash=?')
    .bind(ids.other, await hash('session-viewer-0000000000000000000000000000'))
    .run()
  const result = await request(
    '/api/notifications/line-account',
    'PUT',
    { expectedRevision: 0, accessToken: 'synthetic-other-access-token', channelSecret: 'b'.repeat(32) },
    true,
    true,
    { ...local, PRIVATE_USER_HASHES: JSON.stringify([await hash('viewer@example.test')]) },
  )
  expect(result.status).toBe(409)
  expect(await result.json()).toEqual({ error: 'notification_destination_in_use' })
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM tenant_line_accounts').first<{ n: number }>())!.n).toBe(1)
})
it('rejects cross-tenant recipient IDs, duplicate email destinations, and an unverified primary email', async () => {
  await configure()
  const duplicate = await request('/api/notifications', 'PUT', {
    expectedRevision: 2,
    enabled: true,
    recipients: [people[0], { ...people[1], email: people[0].email }],
  })
  expect(duplicate.status).toBe(409)
  const unverified = await request('/api/notifications', 'PUT', {
    expectedRevision: 2,
    enabled: true,
    recipients: [people[0], { ...people[2], email: 'guest@reply.airbnb.com' }],
  })
  expect(unverified.status).toBe(409)
  expect(mail).not.toHaveBeenCalled()
})
it('lets a LINE recipient keep an unverified address, but still requires a verified operator email', async () => {
  await configure()
  const lineOnly = await request('/api/notifications', 'PUT', {
    expectedRevision: 2,
    enabled: true,
    recipients: [{ ...people[0], email: 'guest@reply.airbnb.com' }, { ...people[1], email: null }, people[2]],
  })
  expect(lineOnly.status).toBe(200)
  const noOperatorEmail = await request('/api/notifications', 'PUT', {
    expectedRevision: 3,
    enabled: true,
    recipients: [people[0], people[1], { ...people[2], emailEnabled: false, lineEnabled: true }],
  })
  expect(noOperatorEmail.status).toBe(409)
  expect(mail).not.toHaveBeenCalled()
})
it('waits one minute, sends up to five cards per recipient, and uses the tenant token', async () => {
  await configure()
  now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  for (let n = 0; n < 6; n++) await event(n)
  const due = await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  expect(due).toBe(now + 60000)
  vi.spyOn(Date, 'now').mockReturnValue(now + 59000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(pushes.map(p => p.messages.length)).toEqual([5, 5])
  expect(pushes.map(p => p.to).sort()).toEqual([...users].sort())
  expect(pushes.every(p => p.bearer === 'Bearer synthetic-line-access-token')).toBe(true)
  for (const push of pushes) expect(push).not.toHaveProperty('messageInboxIds')
  expect(mail).not.toHaveBeenCalled()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes.map(p => p.messages.length)).toEqual([5, 5, 1, 1])
  expect((await env.DB.prepare('SELECT used FROM notification_months').first<{ used: number }>())!.used).toBe(64)
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='line'").first()).toBeNull()
})
it('rechecks LINE quota when the due time crosses during a flush, without email fallback or a five-minute wait', async () => {
  await configure()
  await event()
  const due = now + 60000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(due - 1)
  let crossed = false
  local.DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'withSession')
        return (...args: Parameters<D1Database['withSession']>) => {
          const session = target.withSession(...args)
          return new Proxy(session, {
            get(s, method) {
              if (method === 'prepare')
                return (sql: string) => {
                  if (!crossed && sql.includes('r.line_cipher IS NOT NULL') && sql.includes('next_attempt_at<=?')) {
                    crossed = true
                    clock.mockReturnValue(due + 1)
                  }
                  return s.prepare(sql)
                }
              const value = Reflect.get(s, method, s)
              return typeof value === 'function' ? value.bind(s) : value
            },
          })
        }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  expect(await flushTenantNotifications(local, ids.tenant)).toBe(due)
  expect(crossed).toBe(true)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes.map(push => push.to).sort()).toEqual([...users].sort())
  expect(mail).not.toHaveBeenCalled()
})

async function lineSkipAudits() {
  return (
    await env.DB.prepare(
      `SELECT inbox_id,result,json_extract(decision_json,'$.recipientId') AS recipient,
        json_extract(decision_json,'$.outcome') AS outcome
      FROM audit_events WHERE event='notification_line_skipped' ORDER BY inbox_id,recipient`,
    ).all()
  ).results
}

it('records one daily finding when an accepted LINE masks the other host’s pre-send failure', async () => {
  local = {
    ...local,
    LINE_AUDIT_EMAIL: people[2].email,
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify([people[2].email]),
    DAILY_AUDIT_ENABLED: 'true',
    DAILY_AUDIT_START_AT: new Date(now - 1000).toISOString(),
  }
  await configure()
  const id = await event(955, true)
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  await env.DB.batch(await inquiryLineReportStatements(local, item, content))
  await env.DB.prepare(
    `CREATE TRIGGER reject_second_reservation BEFORE UPDATE OF used ON notification_months
      WHEN OLD.used=61 AND NEW.used=62 BEGIN SELECT RAISE(IGNORE); END`,
  ).run()
  await flushTenantNotifications(local, ids.tenant)
  vi.spyOn(Date, 'now').mockReturnValue(now + 181000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(1)
  expect(mail).not.toHaveBeenCalled()
  const skipped = await lineSkipAudits()
  expect(skipped).toMatchObject([
    { inbox_id: id, result: 'line_quota_reservation_failed', outcome: 'recipient_email_unavailable' },
  ])
  expect(
    await env.DB.prepare(
      "SELECT state,mail_state FROM line_delivery_reports WHERE source_kind='inquiry' AND source_id=?",
    )
      .bind(id)
      .first(),
  ).toEqual({ state: 'covered', mail_state: 'cancelled' })

  await auditTenant(local, ids.tenant)
  const findings = await env.DB.prepare(
    "SELECT id,source_ref,details_cipher FROM daily_audit_findings WHERE category='line_partially_sent'",
  ).all<{ id: string; source_ref: string; details_cipher: string }>()
  expect(findings.results).toHaveLength(1)
  const finding = findings.results[0]
  expect(finding.source_ref).toBe(id)
  expect(await open(local, findingAad(ids.tenant, finding.id), finding.details_cipher)).toMatchObject({
    titleJa: expect.stringContaining('1/2宛先'),
    evidenceJa: expect.stringContaining(skipped[0].recipient + ' / line_quota_reservation_failed'),
    inboxIds: [id],
  })
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM daily_audit_findings WHERE category='line_not_sent'").first('n'),
  ).toBe(0)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({
    to: people[2].email,
    subject: 'Stay Inbox：日次監査で確認事項があります',
    text: expect.stringContaining('LINEの一部の宛先で受付未確認 1件'),
  })
  vi.spyOn(Date, 'now').mockReturnValue(now + 86400000)
  await auditTenant(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(pushes).toHaveLength(1)
})

it.each(['accepted', 'expired', 'disabled'] as const)(
  'waits for a LINE retry and audits its final outcome only when needed (%s)',
  async result => {
    local = {
      ...local,
      LINE_AUDIT_EMAIL: people[2].email,
      DAILY_AUDIT_ENABLED: 'true',
      DAILY_AUDIT_START_AT: new Date(now - 1000).toISOString(),
    }
    await configure()
    const fetchMock = provider.getMockImplementation()!
    let failSecond = true
    provider.mockImplementation(async (input, init) => {
      const before = pushes.length
      const response = await fetchMock(input, init)
      if (failSecond && pushes.length > before && pushes.at(-1)?.to === users[1])
        return new Response(null, { status: 503 })
      return response
    })
    const id = await event(956, true)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(2)
    expect(
      await env.DB.prepare('SELECT accepted_at FROM notification_line_routes WHERE inbox_id=? ORDER BY recipient_id')
        .bind(id)
        .all(),
    ).toMatchObject({ results: [{ accepted_at: now }, { accepted_at: null }] })
    const partialCount = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM daily_audit_findings WHERE category='line_partially_sent'").first('n')
    vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
    await auditTenant(local, ids.tenant)
    expect(await partialCount()).toBe(0)

    if (result === 'accepted') {
      failSecond = false
      vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
      await flushTenantNotifications(local, ids.tenant)
      expect(pushes).toHaveLength(3)
      expect(pushes.at(-1)?.key).toBe(pushes.find(p => p.to === users[1])?.key)
    }
    if (result === 'disabled')
      await env.DB.prepare('UPDATE notification_recipients SET line_enabled=0 WHERE id=?').bind(people[1].id).run()
    // Maintenance may purge expired delivery rows before the following daily audit.
    await env.DB.prepare('DELETE FROM notification_events WHERE id=?').bind(id).run()
    vi.spyOn(Date, 'now').mockReturnValue(now + 86400000)
    await auditTenant(local, ids.tenant)
    expect(await partialCount()).toBe(result === 'expired' ? 1 : 0)
  },
)

it('sends urgent inquiries immediately and never bypasses the monthly cap', async () => {
  await configure()
  providerUsed = 180
  const inquiry = await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).toHaveBeenCalledTimes(4)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(4) // one durable operator quota notice, also only email
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(4)
  expect(await lineSkipAudits()).toEqual(
    people.slice(0, 2).map(p => ({
      inbox_id: inquiry,
      recipient: p.id,
      result: 'line_monthly_limit_reached',
      outcome: 'recipient_email_selected',
    })),
  )
})
it('reserves both recipients before a near-limit group, remains stopped in-month, and recovers on the new month', async () => {
  await configure()
  providerUsed = 179
  const first = await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  providerUsed = 0
  const second = await event(1, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(await lineSkipAudits()).toEqual(
    [
      [first, 'line_monthly_capacity_insufficient'],
      [second, 'line_monthly_stopped'],
    ].flatMap(([inquiry, result]) =>
      people.slice(0, 2).map(p => ({
        inbox_id: inquiry,
        recipient: p.id,
        result,
        outcome: 'recipient_email_selected',
      })),
    ),
  )
  const nextMonth = Date.parse('2026-11-01T00:00:00+09:00')
  vi.spyOn(Date, 'now').mockReturnValue(nextMonth)
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?,enabled=1')
    .bind(nextMonth / 1000 - 60, nextMonth / 1000 + 7200)
    .run()
  await event(2, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(pushes.every(p => p.messages.length === 1)).toBe(true)
  expect(notificationMonth()).toBe('2026-11')
})
it('uses email when monthly usage is unavailable, without consuming LINE quota', async () => {
  await configure()
  quotaUnavailable = true
  await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).toHaveBeenCalledTimes(3)
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='line'").first()).toBeNull()
})
it.each([true, false])(
  'keeps an ordinary inquiry for a bounded quota recheck when quota recovers=%s',
  async recovered => {
    await configure()
    await event(418)
    quotaUnavailable = true
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    expect(await flushTenantNotifications(local, ids.tenant)).toBe(now + 91000)
    expect(pushes).toEqual([])
    expect(mail).not.toHaveBeenCalled()
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_batches').first('n')).toBe(0)
    expect(await lineSkipAudits()).toEqual([])
    quotaUnavailable = !recovered
    vi.spyOn(Date, 'now').mockReturnValue(now + (recovered ? 91000 : 151000))
    await flushTenantNotifications(local, ids.tenant)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(recovered ? 2 : 0)
    expect(mail).toHaveBeenCalledTimes(recovered ? 0 : 3)
  },
)
it('uses immediate email fallback for an urgent inquiry while an ordinary inquiry waits for quota', async () => {
  await configure()
  const ordinary = await event(419)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  const urgent = await event(420, true)
  quotaUnavailable = true
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toEqual([])
  expect(mail).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(mail.mock.calls)).toContain(urgent)
  expect(JSON.stringify(mail.mock.calls)).not.toContain(ordinary)
  expect(await lineSkipAudits()).toEqual(
    people.slice(0, 2).map(p => ({
      inbox_id: urgent,
      recipient: p.id,
      result: 'line_quota_check_failed',
      outcome: 'recipient_email_selected',
    })),
  )
  const routes = await env.DB.prepare(
    "SELECT line_fallback FROM notification_batches WHERE channel='email' AND reason='inquiry' AND state='accepted' ORDER BY line_fallback",
  ).all()
  expect(routes.results).toEqual([{ line_fallback: 0 }, { line_fallback: 1 }, { line_fallback: 1 }])
  quotaUnavailable = false
  vi.spyOn(Date, 'now').mockReturnValue(now + 91000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const lineItems = await env.DB.prepare(
    `SELECT DISTINCT d.event_id FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
      WHERE b.channel='line' AND b.state='accepted'`,
  ).all()
  expect(lineItems.results).toEqual([{ event_id: ordinary }])
  expect(mail).toHaveBeenCalledTimes(3)
})
it('rechecks quota for a previously built LINE batch before its first attempt and preserves its identity', async () => {
  await configure()
  await event(421)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await env.DB.prepare(
    `CREATE TRIGGER fixture_pause_before_line_attempt BEFORE UPDATE OF attempts ON notification_batches
     WHEN NEW.attempts>OLD.attempts BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END`,
  ).run()
  await expect(flushTenantNotifications(local, ids.tenant)).rejects.toThrow('synthetic interruption')
  await env.DB.prepare('DROP TRIGGER fixture_pause_before_line_attempt').run()
  const batches = await env.DB.prepare("SELECT id FROM notification_batches WHERE channel='line'").all<{ id: string }>()
  expect(batches.results).toHaveLength(2)
  quotaUnavailable = true
  expect(await flushTenantNotifications(local, ids.tenant)).toBe(now + 91000)
  expect(pushes).toEqual([])
  expect(mail).not.toHaveBeenCalled()
  quotaUnavailable = false
  vi.spyOn(Date, 'now').mockReturnValue(now + 91000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes.map(push => push.key).sort()).toEqual(batches.results.map(batch => batch.id).sort())
  expect(mail).not.toHaveBeenCalled()
})
it('records a failed LINE reservation per inquiry when the existing batch switches to email', async () => {
  await configure()
  const first = await event(422)
  const second = await event(423)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await env.DB.prepare(
    `CREATE TRIGGER fixture_skip_line_reservation BEFORE UPDATE OF used ON notification_months
      WHEN NEW.used=OLD.used+1 BEGIN SELECT RAISE(IGNORE); END`,
  ).run()
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toEqual([])
  expect(mail).toHaveBeenCalledTimes(3)
  expect(await lineSkipAudits()).toEqual(
    [first, second].flatMap(inquiry =>
      people.slice(0, 2).map(p => ({
        inbox_id: inquiry,
        recipient: p.id,
        result: 'line_quota_reservation_failed',
        outcome: 'recipient_email_selected',
      })),
    ),
  )
})

it('keeps the inquiry-level intake stop distinct from a LINE quota fallback', async () => {
  await configure()
  const inquiry = await event(424, true)
  await env.DB.prepare('UPDATE mailbox_settings SET enabled=0 WHERE tenant_id=? AND connection_id=?')
    .bind(ids.tenant, ids.connection)
    .run()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toEqual([])
  expect(mail).not.toHaveBeenCalled()
  expect(await lineSkipAudits()).toEqual([])
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE event='notification_delivery_result' AND inbox_id=? AND result='intake_inactive'",
    )
      .bind(inquiry)
      .first('n'),
  ).toBeGreaterThan(0)
})

it('sends LINE without a verified own email and holds an unready operator email without spinning an immediate alarm', async () => {
  await configure()
  await event(0, true)
  const unready = { ...local, NOTIFICATION_EMAIL_RECIPIENTS: '[]' }
  await flushTenantNotifications(unready, ids.tenant)
  expect(pushes.map(p => p.to).sort()).toEqual([...users].sort())
  expect(mail).not.toHaveBeenCalled()
  const due = await flushTenantNotifications(unready, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(mail).not.toHaveBeenCalled()
  expect(due).toBeGreaterThanOrEqual(Date.now() + 299000)
})
it('keeps a new LINE due time while an older email route is unready', async () => {
  await configure()
  const unready = { ...local, NOTIFICATION_EMAIL_RECIPIENTS: '[]' }
  await event(0, true)
  await flushTenantNotifications(unready, ids.tenant)
  expect(pushes).toHaveLength(2)

  await event(1)
  const due = now + 60000
  expect(await flushTenantNotifications(unready, ids.tenant)).toBe(due)
  expect(pushes).toHaveLength(2)

  vi.spyOn(Date, 'now').mockReturnValue(due)
  await flushTenantNotifications(unready, ids.tenant)
  expect(pushes).toHaveLength(4)
  expect(mail).not.toHaveBeenCalled()
})
it('notifies LINE recipients that have no verified email and sends only to the operator when LINE is unavailable', async () => {
  local = { ...local, NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify([people[2].email]) }
  await configure()
  await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes.map(p => p.to).sort()).toEqual([...users].sort())
  expect(mail).not.toHaveBeenCalled()

  mail.mockClear()
  providerUsed = 180
  const inquiry = await event(1, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const sentTo = mail.mock.calls.map(call => (call[0] as { to: string }).to)
  expect(mail).toHaveBeenCalledWith(
    expect.objectContaining({
      subject: 'Stay Inbox：LINE受付未確認の問い合わせ 1件',
      text: expect.stringContaining('/?inbox='),
    }),
  )
  expect(sentTo).toHaveLength(2) // the operator's own inquiry email and the operator quota notice
  expect(sentTo.every(to => to === people[2].email)).toBe(true)
  expect(
    (await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM notification_deliveries WHERE batch_id IS NULL AND recipient_id IN (?,?)',
    )
      .bind(people[0].id, people[1].id)
      .first<{ n: number }>())!.n,
  ).toBe(0)
  expect(
    (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE result='line_unavailable_operator_email'",
    ).first<{
      n: number
    }>())!.n,
  ).toBe(2)
  expect(await lineSkipAudits()).toEqual(
    people.slice(0, 2).map(p => ({
      inbox_id: inquiry,
      recipient: p.id,
      result: 'line_monthly_limit_reached',
      outcome: 'recipient_email_unavailable',
    })),
  )
})
it('keeps operator backup for the inquiry in a mixed batch with no accepted host LINE', async () => {
  await configure()
  const covered = await event(90),
    needsBackup = await event(91)
  await env.DB.prepare('DELETE FROM notification_deliveries WHERE event_id=? AND recipient_id<>?')
    .bind(needsBackup, people[2].id)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)

  expect(pushes.map(push => push.messages.length)).toEqual([1, 1])
  expect(mail).toHaveBeenCalledTimes(1)
  const backup = mail.mock.calls[0][0] as { text: string; subject: string }
  expect(backup.subject).toContain('LINE受付未確認の問い合わせ 1件')
  expect(backup.text).toContain('/?inbox=' + needsBackup)
  expect(backup.text).not.toContain(covered)
  expect(backup.text).not.toContain('What is the Wi-Fi password?')
})
it('uses one operator backup when both host LINE deliveries fail for the same inquiry', async () => {
  await configure()
  local.LINE_AUDIT_EMAIL = people[2].email
  const id = await event(92, true)
  const original = provider.getMockImplementation()!
  provider.mockImplementation((input, init) =>
    new URL(new Request(input, init).url).pathname === '/v2/bot/message/push'
      ? Promise.resolve(new Response(null, { status: 400 }))
      : original(input, init),
  )

  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail).toHaveBeenCalledWith(
    expect.objectContaining({
      to: people[2].email,
      subject: 'Stay Inbox：LINE受付未確認の問い合わせ 1件',
      text: expect.stringContaining('/?inbox=' + id),
    }),
  )
  const reports = await env.DB.prepare(
    "SELECT state,mail_state FROM line_delivery_reports WHERE source_kind='routed'",
  ).all()
  expect(reports.results).toEqual([
    { state: 'failed', mail_state: 'cancelled' },
    { state: 'failed', mail_state: 'cancelled' },
  ])
})

it.each(['waiting', 'failed'] as const)(
  'holds an overdue %s inquiry report until the queued LINE deliveries run',
  async state => {
    await configure()
    local.LINE_AUDIT_EMAIL = people[2].email
    const id = await event(93)
    const item = await inbox(local, ids.tenant, id)
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    await env.DB.batch(await inquiryLineReportStatements(local, item, content))
    const report = () =>
      env.DB.prepare("SELECT state,mail_state FROM line_delivery_reports WHERE source_kind='inquiry'").first()
    if (state === 'failed')
      await env.DB.prepare(
        "UPDATE line_delivery_reports SET state='failed',reason='line_not_sent' WHERE source_kind='inquiry'",
      ).run()

    const overdue = now + 181000
    const deliveryDue = overdue + 15000
    await env.DB.prepare('UPDATE notification_events SET not_before=? WHERE id=?').bind(deliveryDue, id).run()
    vi.spyOn(Date, 'now').mockReturnValue(overdue)
    expect(await flushTenantNotifications(local, ids.tenant)).toBe(deliveryDue)
    expect(await report()).toMatchObject({ state, mail_state: 'pending' })
    expect(mail).not.toHaveBeenCalled()
    expect(pushes).toHaveLength(0)
    if (state === 'failed') {
      local.DAILY_AUDIT_ENABLED = 'true'
      local.DAILY_AUDIT_START_AT = new Date(now - 1000).toISOString()
      await auditTenant(local, ids.tenant)
      expect(await env.DB.prepare('SELECT status,new_findings FROM daily_audit_runs').first()).toEqual({
        status: 'complete',
        new_findings: 0,
      })
      expect(mail).not.toHaveBeenCalled()
    }

    vi.spyOn(Date, 'now').mockReturnValue(deliveryDue)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(2)
    expect(mail).not.toHaveBeenCalled()
    expect(await report()).toMatchObject({ state: 'covered', mail_state: 'cancelled' })
  },
)
it('stops both email and LINE while encryption key rotation is active', async () => {
  await configure()
  await event(0, true)
  expect(await flushTenantNotifications({ ...local, KEY_ROTATION_ENABLED: 'true' }, ids.tenant)).toBeNull()
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
})
it('rechecks current owner permission atomically after the external account verification', async () => {
  let reached!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => {
    reached = resolve
  })
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    if (new URL(new Request(input, init).url).pathname === '/v2/bot/info') {
      reached()
      await gate
    }
    return original(input, init)
  })
  const saving = request('/api/notifications/line-account', 'PUT', {
    expectedRevision: 0,
    accessToken: 'synthetic-line-access-token',
    channelSecret: 'a'.repeat(32),
  })
  await entered
  await env.DB.prepare("UPDATE memberships SET role='viewer' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.user)
    .run()
  release()
  expect((await saving).status).toBe(403)
  expect(await env.DB.prepare('SELECT 1 FROM tenant_line_accounts').first()).toBeNull()
  expect(await env.DB.prepare('SELECT 1 FROM notification_settings').first()).toBeNull()
})
it('does not send stale drafts or send any pending batch after the recipient is removed', async () => {
  await configure()
  const id = await event(0, true)
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(local, inboxAad(item), { ...content, draft: 'UNREVIEWED_EDIT' }), id)
    .run()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
})
it('retries an uncertain LINE push with the exact same payload and retry UUID, not a second monthly reservation', async () => {
  await configure()
  await event(0, true)
  const original = provider.getMockImplementation()!
  let uncertain = true
  provider.mockImplementation(async (input, init) => {
    const response = await original(input, init)
    if (new URL(new Request(input, init).url).pathname.endsWith('/push') && uncertain)
      return new Response(null, { status: 503 })
    return response
  })
  await flushTenantNotifications(local, ids.tenant)
  uncertain = false
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(4)
  expect(pushes[2]).toEqual(pushes[0])
  expect(pushes[3]).toEqual(pushes[1])
  expect((await env.DB.prepare('SELECT used FROM notification_months').first<{ used: number }>())!.used).toBe(62)
})
it('isolates a deterministically malformed source and continues batching later valid inquiries', async () => {
  await configure()
  const bad = await event(0),
    good = await event(1)
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind('{invalid', bad).run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(pushes.every(push => push.messages.length === 1)).toBe(true)
  expect(
    await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
       WHERE d.event_id=? AND b.state='accepted'`,
    )
      .bind(good)
      .first('n'),
  ).toBe(2)
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_deliveries WHERE event_id=?').bind(bad).first('n'),
  ).toBe(0)
  expect(
    (
      await env.DB.prepare('SELECT result FROM audit_events WHERE event="notification_delivery_result"').all()
    ).results.some(row => row.result === 'stored_source_invalid'),
  ).toBe(true)
})
it.each([false, true])(
  'retires a malformed batch and only rebuilds delivery before an attempt (attempted=%s)',
  async attempted => {
    await configure()
    await event(0)
    const original = provider.getMockImplementation()!
    provider.mockImplementation(async (input, init) => {
      const response = await original(input, init)
      if (new URL(new Request(input, init).url).pathname.endsWith('/push')) return new Response(null, { status: 503 })
      return response
    })
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    await flushTenantNotifications(local, ids.tenant)
    const pending = await env.DB.prepare("SELECT id FROM notification_batches WHERE state='pending' AND recipient_id=?")
      .bind(people[0].id)
      .first<{
        id: string
      }>()
    expect(pending).toBeTruthy()
    await env.DB.prepare('UPDATE notification_batches SET payload_cipher=?,attempts=? WHERE id=?')
      .bind('{invalid', +attempted, pending!.id)
      .run()
    provider.mockImplementation(original)
    vi.spyOn(Date, 'now').mockReturnValue(now + 121000)
    await flushTenantNotifications(local, ids.tenant)
    expect(await env.DB.prepare('SELECT state FROM notification_batches WHERE id=?').bind(pending!.id).first()).toEqual(
      {
        state: 'failed',
      },
    )
    vi.spyOn(Date, 'now').mockReturnValue(now + 122000)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes.filter(push => push.to === users[0]).map(push => push.key)).toHaveLength(attempted ? 1 : 2)
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_batches WHERE state='accepted'").first('n'),
    ).toBeGreaterThan(0)
  },
)
it('retries the same LINE request when only the old mailbox limit is exhausted', async () => {
  await configure()
  await env.DB.prepare('UPDATE mailbox_settings SET max_line=2 WHERE connection_id=?').bind(ids.connection).run()
  await event(205, true)
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const response = await original(input, init)
    return new URL(new Request(input, init).url).pathname.endsWith('/push')
      ? new Response(null, { status: 503 })
      : response
  })
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(mail).toHaveBeenCalledTimes(1)
  const scope = (await runtimeScope(local, await connection(local, ids.connection)))!
  await env.DB.prepare("INSERT OR REPLACE INTO live_review_budgets(scope_hash,metric,value) VALUES(?,'line',2)")
    .bind(await liveScopeKey(scope))
    .run()
  provider.mockImplementation(original)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(4)
  expect(
    pushes
      .slice(2)
      .map(push => push.key)
      .sort(),
  ).toEqual(
    pushes
      .slice(0, 2)
      .map(push => push.key)
      .sort(),
  )
  expect(mail.mock.calls.map(([message]) => (message as { to: string }).to)).toEqual([people[2].email])
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual({ used: providerUsed + 2 })
})
it('keeps the blocked association on a retired batch and rebuilds only the intact inquiry', async () => {
  await configure()
  const corrupt = await event(207),
    good = await event(208)
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const response = await original(input, init)
    return new URL(new Request(input, init).url).pathname.endsWith('/push')
      ? new Response(null, { status: 503 })
      : response
  })
  await flushedTexts()
  expect(pushes).toHaveLength(2)
  expect(pushes.every(push => push.messages.length === 2)).toBe(true)
  await env.DB.batch([
    env.DB.prepare("UPDATE notification_batches SET attempts=0 WHERE channel='line' AND state='pending'"),
    env.DB.prepare("UPDATE inbox SET content_cipher='{invalid' WHERE id=?").bind(corrupt),
  ])
  provider.mockImplementation(original)
  vi.spyOn(Date, 'now').mockReturnValue(now + 122000)
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes.slice(2).map(push => push.messages.length)).toEqual([1, 1])
  const rows = await env.DB.prepare(
    `SELECT d.event_id, b.state FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
       WHERE b.channel='line' AND d.event_id IN (?,?) ORDER BY d.event_id`,
  )
    .bind(corrupt, good)
    .all()
  expect(rows.results).toEqual([
    { event_id: corrupt, state: 'cancelled' },
    { event_id: corrupt, state: 'cancelled' },
    { event_id: good, state: 'accepted' },
    { event_id: good, state: 'accepted' },
  ])
})
it('emails the operator once for unanswered inquiries after two hours, never sending a LINE reminder', async () => {
  await configure()
  await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  vi.spyOn(Date, 'now').mockReturnValue(now + 120 * 60000 + 1000)
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(now / 1000 + 14400)
    .run()
  await env.DB.prepare('UPDATE notification_events SET expires_at=?')
    .bind(now + 14400000)
    .run()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const reminders = mail.mock.calls.filter(([message]) => (message as { subject: string }).subject.includes('未対応'))
  expect(reminders).toHaveLength(1)
  expect(reminders[0][0]).toMatchObject({ to: people[2].email })
  await flushTenantNotifications(local, ids.tenant)
  expect(
    mail.mock.calls.filter(([message]) => (message as { subject: string }).subject.includes('未対応')),
  ).toHaveLength(1)
})
it('retires the old overdue backlog at upgrade and leaves a later reminder eligible', async () => {
  const wallClock = await env.DB.prepare('SELECT unixepoch()*1000 AS ms').first<number>('ms')
  now = wallClock!
  vi.spyOn(Date, 'now').mockReturnValue(now)
  await env.DB.prepare('UPDATE sessions SET expires_at=?')
    .bind(now + 86400000)
    .run()
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?')
    .bind(now / 1000 - 4 * 3600, now / 1000 + 6 * 3600)
    .run()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=?')
    .bind(now + 86400000, now)
    .run()
  await configure()
  const existing = await event(136, true)
  await flushTenantNotifications(local, ids.tenant)
  const deleted = await event(137, true)
  await flushTenantNotifications(local, ids.tenant)
  const recent = await event(138, true)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(6)
  mail.mockClear()
  await env.DB.prepare(
    `UPDATE notification_batches SET first_attempt_at=? WHERE id IN (
      SELECT batch_id FROM notification_deliveries WHERE event_id=? AND kind='inquiry'
    )`,
  )
    .bind(now - 3 * 3600000, deleted)
    .run()
  await env.DB.prepare("INSERT INTO notification_deliveries(event_id,recipient_id,kind) VALUES(?,?,'reminder')")
    .bind(existing, people[2].id)
    .run()

  // The old Worker had no stop table. Reapply the production migration to its data shape.
  await env.DB.prepare('DROP TABLE notification_reminder_stops').run()
  const eventsBefore = (await env.DB.prepare('SELECT * FROM notification_events ORDER BY id').all()).results
  const deliveriesBefore = (
    await env.DB.prepare('SELECT * FROM notification_deliveries ORDER BY event_id,recipient_id,kind').all()
  ).results
  const batchesBefore = (await env.DB.prepare('SELECT id,state,attempts FROM notification_batches ORDER BY id').all())
    .results
  const migration = env.TEST_MIGRATIONS.find(m => m.name === '0025_reminder_hold_state.sql')!
  await env.DB.batch(migration.queries.map(q => env.DB.prepare(q)))
  expect((await env.DB.prepare('SELECT * FROM notification_events ORDER BY id').all()).results).toEqual(eventsBefore)
  expect(
    (await env.DB.prepare('SELECT * FROM notification_deliveries ORDER BY event_id,recipient_id,kind').all()).results,
  ).toEqual(deliveriesBefore)
  expect(
    (await env.DB.prepare('SELECT id,state,attempts FROM notification_batches ORDER BY id').all()).results,
  ).toEqual(batchesBefore)
  expect(
    (await env.DB.prepare('SELECT event_id,reason FROM notification_reminder_stops ORDER BY event_id').all()).results,
  ).toEqual([
    { event_id: existing, reason: 'pre_upgrade_backlog' },
    { event_id: deleted, reason: 'pre_upgrade_backlog' },
  ])

  expect(await flushTenantNotifications(local, ids.tenant)).toBe(now + 7200000)
  expect(mail).not.toHaveBeenCalled()
  expect(await (await request('/api/live-review')).json()).toMatchObject({ followUps: { pending: 0 } })
  vi.spyOn(Date, 'now').mockReturnValue(now + 7200000 + 1000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(recent) }))
  expect(pushes).toHaveLength(6)
})

it.each([false, true])('does not remind for no-request mail unless urgent=%s', async urgent => {
  await configure()
  const id = await event(0, urgent, 'no_request_detected')
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
  mail.mockClear()
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(now / 1000 + 14400)
    .run()
  await env.DB.prepare('UPDATE notification_events SET expires_at=?')
    .bind(now + 14400000)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 123 * 60000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(urgent ? 1 : 0)
  expect(pushes).toHaveLength(urgent ? 2 : 0)
  expect(
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE event_id=? AND kind='reminder'")
      .bind(id)
      .first<{ n: number }>())!.n,
  ).toBe(urgent ? 1 : 0)
})
it('rechecks no-request mail before sending a previously queued operator reminder', async () => {
  await configure()
  const id = await event(0, true)
  await flushTenantNotifications(local, ids.tenant)
  mail.mockClear()
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(now / 1000 + 14400)
    .run()
  await env.DB.prepare('UPDATE notification_events SET expires_at=?')
    .bind(now + 14400000)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 123 * 60000)
  mail.mockRejectedValueOnce(new Error('synthetic-delivery-failure'))
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  mail.mockClear()
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',urgent=0 WHERE id=?").bind(id).run()
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE state='pending'").run()
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
  expect(pushes).toHaveLength(2)
  expect(
    (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE reason='reminder' AND state='cancelled'",
    ).first<{ n: number }>())!.n,
  ).toBe(1)
})
it('coordinates duplicate metadata claims before body retrieval and keeps tenant identities separate', async () => {
  await configure()
  const c = await connection(local, ids.connection)
  const first = new InquiryDedup(local, c, 'copy-one'),
    second = new InquiryDedup(local, c, 'copy-two')
  expect(await first.metadata(metadata('copy-one'))).toBeNull()
  await expect(second.metadata(metadata('copy-two'))).rejects.toMatchObject({ code: 'inquiry_dedup_pending' })
  await seedInbox()
  await env.DB.batch(first.statements(ids.item, 'gmail-thread'))
  expect(await second.metadata(metadata('copy-two'))).toBe(ids.item)
  await second.merge(ids.item, 'gmail-thread')
  expect(await second.previous()).toBe(ids.item)
  const foreign = new InquiryDedup(local, { ...c, tenant_id: ids.other }, 'foreign-copy')
  expect(await foreign.metadata(metadata('foreign-copy'))).toBeNull()
  await first.release()
  await second.release()
  await foreign.release()
  expect(provider.mock.calls.some(([input]) => new Request(input).url.includes('gmail.googleapis.com'))).toBe(false)
})
it.each(['routed', 'unconfigured'])('suppresses a second Gmail-ID copy after a %s intake', async initialRoute => {
  if (initialRoute === 'routed') await configure()
  const p = mockProviders({ historyMessage: true })
  const original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.hostname === 'api.line.me') return provider(input, init)
    const response = await original(input, init)
    if (url.pathname.endsWith('/messages/gmail-message') && url.searchParams.get('format') === 'metadata') {
      const body = (await response.json()) as ReturnType<typeof metadata>
      body.internalDate = String(now)
      return Response.json(body)
    }
    return response
  })
  const box = env.MAILBOX.getByName(ids.connection)
  const result = await runInDurableObject(box, (_o, state) => new MailboxCoordinator(state, local).sync(ids.connection))
  expect(result.ok).toBe(true)
  const first = await env.DB.prepare('SELECT id FROM inbox').first<{ id: string }>()
  expect(first).not.toBeNull()
  if (initialRoute === 'unconfigured') await configure()
  const second = new InquiryDedup(local, await connection(local, ids.connection), 'forwarded-copy')
  expect(await second.metadata(metadata('forwarded-copy'))).toBe(first!.id)
  await second.merge(first!.id, 'gmail-thread')
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first<{ n: number }>())!.n).toBe(1)
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first<{ n: number }>())!.n).toBe(
    initialRoute === 'routed' ? 1 : 0,
  )
  expect(p.requests.filter(r => r.url.includes('format=raw'))).toHaveLength(1)
})
it('requires a separate, tenant-bound intake permission after owner promotion', async () => {
  const invitedHash = await hash('viewer@example.test')
  await env.DB.prepare(
    `INSERT INTO member_invitations(tenant_id,email_hash,email_cipher,role,created_by,expires_at,claimed_user_id,created_at)
    VALUES(?,?,?,'reviewer',?,?,?,?)`,
  )
    .bind(
      ids.tenant,
      invitedHash,
      await seal(local, `member-invitation:${ids.tenant}:${invitedHash}`, 'viewer@example.test'),
      ids.user,
      now + 10000,
      ids.viewer,
      now,
    )
    .run()
  await env.DB.prepare("UPDATE memberships SET role='owner' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.viewer)
    .run()
  await expect(requireAllowedHash(local, invitedHash, false, ids.tenant)).rejects.toMatchObject({
    code: 'private_access_denied',
  })
  const config = { ...local, OPERATOR_USER_HASHES: JSON.stringify([await hash('owner@example.test')]) }
  expect(
    (await request(`/api/members/${ids.viewer}/gmail-intake`, 'POST', { allowed: true }, false, true, config)).status,
  ).toBe(200)
  await expect(requireAllowedHash(local, invitedHash, false, ids.tenant)).resolves.toBeUndefined()
  await expect(requireAllowedHash(local, invitedHash, false, ids.other)).rejects.toMatchObject({
    code: 'private_access_denied',
  })
})

async function signedWebhook(tenant: string, secret: string, events: unknown[], destination = accountKey) {
  const raw = JSON.stringify({ destination, events })
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)))
  const signature = btoa(String.fromCharCode(...bytes))
  return worker.fetch(
    new Request('https://app.example.test/webhooks/line/' + tenant, {
      method: 'POST',
      headers: { 'x-line-signature': signature, 'content-type': 'application/json' },
      body: raw,
    }),
    local,
  )
}
it('pairs only the signed sender on this tenant account, requires owner confirmation, and refuses replay after unlink', async () => {
  await configure()
  await request(`/api/notifications/recipients/${people[0].id}/line`, 'POST', { expectedRevision: 2, action: 'unlink' })
  const started = await request(`/api/notifications/recipients/${people[0].id}/line`, 'POST', {
    expectedRevision: 3,
    action: 'pair',
  })
  const { pairCode } = (await started.json()) as { pairCode: string }
  const event = {
    type: 'message',
    timestamp: Date.now(),
    source: { type: 'user', userId: users[0] },
    message: { type: 'text', text: '連携 ' + pairCode },
  }
  expect((await signedWebhook(ids.other, 'a'.repeat(32), [event])).status).toBe(503)
  expect((await signedWebhook(ids.tenant, 'b'.repeat(32), [event])).status).toBe(401)
  expect((await signedWebhook(ids.tenant, 'a'.repeat(32), [event], 'U' + 'e'.repeat(32))).status).toBe(401)
  expect((await signedWebhook(ids.tenant, 'a'.repeat(32), [event])).status).toBe(200)
  const pending = await env.DB.prepare('SELECT line_cipher,candidate_cipher FROM notification_recipients WHERE id=?')
    .bind(people[0].id)
    .first<{ line_cipher: string | null; candidate_cipher: string | null }>()
  expect(pending!.line_cipher).toBeNull()
  expect(pending!.candidate_cipher).not.toBeNull()
  expect(
    (
      await request(`/api/notifications/recipients/${people[0].id}/line`, 'POST', {
        expectedRevision: 4,
        action: 'confirm',
      })
    ).status,
  ).toBe(200)
  await request(`/api/notifications/recipients/${people[0].id}/line`, 'POST', { expectedRevision: 5, action: 'unlink' })
  await signedWebhook(ids.tenant, 'a'.repeat(32), [event])
  expect(
    await env.DB.prepare('SELECT line_cipher,candidate_cipher FROM notification_recipients WHERE id=?')
      .bind(people[0].id)
      .first(),
  ).toMatchObject({ line_cipher: null, candidate_cipher: null })
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
})
it('merges a different cohost copy only with verified thread, listing, body and original Date; repeated messages from the same origin survive', async () => {
  await configure()
  await seedInbox()
  const c = await connection(local, ids.connection)
  const p = mockProviders({ html: verifiedNotification('What is the Wi-Fi password?') })
  const m = metadata()
  m.payload!.headers!.push(
    { name: 'To', value: 'host-a@example.test' },
    { name: 'Date', value: new Date(now).toUTCString() },
  )
  const parsed = await parseNotification(new GmailClient('synthetic'), m)
  expect(parsed.content.airbnbThreadUrl).toContain('/999')
  const a = new InquiryDedup(local, c, 'cohost-a')
  await a.metadata(m)
  expect(await a.content(m, parsed.content)).toBeNull()
  await env.DB.batch(a.statements(ids.item, 'gmail-thread'))
  const other = structuredClone(m)
  other.id = 'cohost-b'
  other.payload!.headers = other.payload!.headers!.map(h =>
    h.name === 'To'
      ? { ...h, value: 'host-b@example.test' }
      : h.name === 'Message-ID'
        ? { ...h, value: '<different@airbnb.com>' }
        : h,
  )
  const b = new InquiryDedup(local, c, other.id)
  await b.metadata(other)
  expect(await b.content(other, parsed.content)).toBe(ids.item)
  await b.merge(ids.item, 'gmail-thread')
  const repeated = new InquiryDedup(local, c, 'repeated-real-message')
  const again = structuredClone(m)
  again.payload!.headers = again.payload!.headers!.map(h =>
    h.name === 'Message-ID' ? { ...h, value: '<real-repeat@airbnb.com>' } : h,
  )
  await repeated.metadata(again)
  expect(await repeated.content(again, parsed.content)).toBeNull()
  const differentThread = new InquiryDedup(local, c, 'other-thread')
  expect(
    await differentThread.content(other, {
      ...parsed.content,
      airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/1000',
    }),
  ).toBeNull()
  expect(p.requests.filter(r => r.url.includes('format=raw'))).toHaveLength(1)
  await a.release()
  await b.release()
  await repeated.release()
  await differentThread.release()
})
it.each([24, 67])(
  'keeps a short identical acknowledgement sent %i seconds later separate rather than widening the copy window',
  async gap => {
    await seedInbox()
    const c = await connection(local, ids.connection)
    mockProviders({ html: verifiedNotification('Thank you!') })
    const first = metadata()
    first.payload!.headers!.push(
      { name: 'To', value: 'host-a@example.test' },
      { name: 'Date', value: new Date(now).toUTCString() },
    )
    const parsed = await parseNotification(new GmailClient('synthetic'), first)
    first.id = 'first-status'
    const a = new InquiryDedup(local, c, first.id)
    await a.metadata(first)
    expect(await a.content(first, parsed.content)).toBeNull()
    await env.DB.batch(a.statements(ids.item, 'gmail-thread'))
    const later = structuredClone(first)
    later.id = 'later-status'
    later.payload!.headers = later.payload!.headers!.map(h =>
      h.name === 'To'
        ? { ...h, value: 'host-b@example.test' }
        : h.name === 'Date'
          ? { ...h, value: new Date(now + gap * 1000).toUTCString() }
          : h.name === 'Message-ID'
            ? { ...h, value: '<later-status@airbnb.com>' }
            : h,
    )
    const b = new InquiryDedup(local, c, later.id)
    await b.metadata(later)
    expect(await b.content(later, parsed.content)).toBeNull()
    await a.release()
    await b.release()
  },
)
it.each([false, true])(
  'does not merge a question-bearing digest into its shorter thanks-only copy (rich first: %s)',
  async richFirst => {
    await seedInbox()
    const c = await connection(local, ids.connection)
    const short = verifiedNotification('Thank you!')
    const rich = short.replace(
      '<h2>GuestName</h2><p>Guest</p><p>Thank you!</p>',
      '<h2>GuestName</h2><p>Guest</p><p>Can we check in now?</p><h2>GuestName</h2><p>Guest</p><p>Thank you!</p>',
    )
    const content = []
    for (const html of richFirst ? [rich, short] : [short, rich]) {
      mockProviders({ html })
      content.push((await parseNotification(new GmailClient('synthetic'), metadata())).content)
    }
    expect(structuredViews(content[richFirst ? 0 : 1].body, content[richFirst ? 0 : 1].structure).guestText).toContain(
      'Can we check in now?',
    )
    const first = metadata('digest-first')
    first.payload!.headers!.push(
      { name: 'To', value: 'host-a@example.test' },
      { name: 'Date', value: new Date(now).toUTCString() },
    )
    const a = new InquiryDedup(local, c, first.id)
    await a.metadata(first)
    expect(await a.content(first, content[0])).toBeNull()
    await env.DB.batch(a.statements(ids.item, 'gmail-thread'))
    const copy = structuredClone(first)
    copy.id = 'digest-copy'
    copy.payload!.headers = copy.payload!.headers!.map(h =>
      h.name === 'To'
        ? { ...h, value: 'host-b@example.test' }
        : h.name === 'Date'
          ? { ...h, value: new Date(now + 1000).toUTCString() }
          : h.name === 'Message-ID'
            ? { ...h, value: '<digest-copy@airbnb.com>' }
            : h,
    )
    const b = new InquiryDedup(local, c, copy.id)
    await b.metadata(copy)
    expect(await b.content(copy, content[1])).toBeNull()
    await a.release()
    await b.release()
  },
)
const otherMailbox = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
async function secondActiveMailbox() {
  await env.DB.prepare(
    `INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,created_at)
    VALUES(?,?,?,?,?,?,'active',?)`,
  )
    .bind(
      otherMailbox,
      ids.tenant,
      'other-google-sub',
      await hash('second@example.test'),
      await seal(local, `email:${ids.tenant}:${otherMailbox}`, 'second@example.test'),
      await seal(local, `token:${ids.tenant}:${otherMailbox}`, { refresh_token: 'synthetic-other-refresh' }),
      now,
    )
    .run()
  await env.DB.prepare(
    `INSERT INTO mailbox_settings(tenant_id,connection_id,revision,enabled,run_id,started_at,ends_at,max_reads,max_jev,max_line)
    VALUES(?,?,1,1,?,?,?,10,20,10)`,
  )
    .bind(ids.tenant, otherMailbox, crypto.randomUUID(), Math.floor(now / 1000) - 60, Math.floor(now / 1000) + 7200)
    .run()
}
it('delivers both inquiries above the old per-mailbox limit and reserves only the monthly quota', async () => {
  await configure()
  await secondActiveMailbox()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=? WHERE id=?')
    .bind(now + 3600000, now, otherMailbox)
    .run()
  await event(210)
  const secondId = await event(211),
    secondItem = await inbox(local, ids.tenant, secondId),
    content = await open(local, inboxAad(secondItem), secondItem.content_cipher!),
    cipher = await seal(local, inboxAad({ ...secondItem, connection_id: otherMailbox }), content),
    secondScope = (await runtimeScope(local, await connection(local, otherMailbox)))!,
    scopeHash = await liveScopeKey(secondScope)
  await env.DB.batch([
    env.DB.prepare('UPDATE inbox SET connection_id=?,content_cipher=? WHERE id=?').bind(otherMailbox, cipher, secondId),
    env.DB.prepare('UPDATE notification_events SET source_hash=? WHERE id=?').bind(await hash(cipher), secondId),
    env.DB.prepare("INSERT INTO live_review_budgets(scope_hash,metric,value) VALUES(?,'line',?)").bind(
      scopeHash,
      secondScope.maxNotifications,
    ),
  ])
  await flushedTexts()
  expect(pushes.map(push => push.messages.length)).toEqual([2, 2])
  expect(mail).not.toHaveBeenCalled()
  expect(
    (await env.DB.prepare("SELECT scope_hash,value FROM live_review_budgets WHERE metric='line'").all()).results,
  ).toEqual([{ scope_hash: scopeHash, value: secondScope.maxNotifications }])
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual({ used: providerUsed + 2 })
})
async function recordSource(connectionId: string, inboxId: string) {
  await env.DB.prepare(
    'INSERT INTO inquiry_sources(tenant_id,connection_id,message_id,thread_id,inbox_id,created_at) VALUES(?,?,?,?,?,?)',
  )
    .bind(ids.tenant, connectionId, 'source-' + connectionId, 'gmail-thread', inboxId, now)
    .run()
}
async function flushedTexts() {
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  return {
    line: JSON.stringify(pushes),
    email: mail.mock.calls.map(call => String((call[0] as { text: string }).text)).join('\n'),
  }
}
it('holds an unconfirmed notification even when only one active mailbox received it', async () => {
  await configure()
  await secondActiveMailbox()
  const id = await event(0, false, undefined, { structure: undefined })
  await recordSource(ids.connection, id)
  const sent = await flushedTexts()
  expect(pushes).toHaveLength(0)
  expect(sent.line).not.toContain(PARTIAL_ARRIVAL_NOTE)
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Stay Inbox：返信案の準備を確認してください' }))
})
it('does not authorize an unconfirmed answer merely because both mailboxes received it', async () => {
  await configure()
  await secondActiveMailbox()
  const id = await event(0, false, undefined, { structure: undefined })
  await recordSource(ids.connection, id)
  await recordSource(otherMailbox, id)
  const sent = await flushedTexts()
  expect(pushes).toHaveLength(0)
  expect(sent.line + sent.email).not.toContain(PARTIAL_ARRIVAL_NOTE)
})
it('holds an unconfirmed answer with a single active mailbox', async () => {
  await configure()
  const id = await event(0, false, undefined, { structure: undefined })
  await recordSource(ids.connection, id)
  const sent = await flushedTexts()
  expect(pushes).toHaveLength(0)
  expect(sent.line + sent.email).not.toContain(PARTIAL_ARRIVAL_NOTE)
})
it('adds no note to a confirmed guest layout or an urgent inquiry, and still delivers both', async () => {
  await configure()
  await secondActiveMailbox()
  const html = verifiedNotification('What is the Wi-Fi password?')
  const parsedMail = parseAirbnbEmail({ html }, { strict: true })
  const confirmed = {
    body: parsedMail.contextText!,
    structure: structureNotification(parsedMail.contextText!.split('\n'), parsedMail.warnings),
  }
  expect(confirmed.structure.verified).toBe(true)
  const guestId = await event(0, false, undefined, confirmed)
  await recordSource(ids.connection, guestId)
  const urgentId = await event(1, true)
  await env.DB.prepare(
    'INSERT INTO inquiry_sources(tenant_id,connection_id,message_id,thread_id,inbox_id,created_at) VALUES(?,?,?,?,?,?)',
  )
    .bind(ids.tenant, ids.connection, 'source-urgent', 'gmail-thread', urgentId, now)
    .run()
  const sent = await flushedTexts()
  expect(pushes.length).toBeGreaterThanOrEqual(2)
  expect(sent.line + sent.email).not.toContain(PARTIAL_ARRIVAL_NOTE)
})
it('merges both co-hosts copies of an unconfirmed layout only when the whole text, thread, listing and Date match', async () => {
  await configure()
  await seedInbox()
  const c = await connection(local, ids.connection)
  mockProviders({ html: verifiedNotification('What is the Wi-Fi password?') })
  const m = metadata()
  m.payload!.headers!.push(
    { name: 'To', value: 'host-a@example.test' },
    { name: 'Date', value: new Date(now).toUTCString() },
  )
  const parsed = await parseNotification(new GmailClient('synthetic'), m)
  const unconfirmed = { ...parsed.content, structure: undefined }
  const a = new InquiryDedup(local, c, 'unconfirmed-a')
  await a.metadata(m)
  expect(await a.content(m, unconfirmed)).toBeNull()
  await env.DB.batch(a.statements(ids.item, 'gmail-thread'))
  const copy = structuredClone(m)
  copy.id = 'unconfirmed-b'
  copy.payload!.headers = copy.payload!.headers!.map(h =>
    h.name === 'To'
      ? { ...h, value: 'host-b@example.test' }
      : h.name === 'Message-ID'
        ? { ...h, value: '<different-unconfirmed@airbnb.com>' }
        : h,
  )
  const b = new InquiryDedup(local, c, copy.id)
  await b.metadata(copy)
  expect(await b.content(copy, unconfirmed)).toBe(ids.item)
  const copyFor = (to: string, messageId: string) => {
    const next = structuredClone(m)
    next.payload!.headers = next.payload!.headers!.map(h =>
      h.name === 'To'
        ? { ...h, value: to }
        : h.name === 'Message-ID'
          ? { ...h, value: `<${messageId}@airbnb.com>` }
          : h,
    )
    return next
  }
  const editedCopy = copyFor('host-b@example.test', 'edited-unconfirmed')
  const edited = new InquiryDedup(local, c, 'unconfirmed-edited')
  await edited.metadata(editedCopy)
  expect(await edited.content(editedCopy, { ...unconfirmed, body: unconfirmed.body + '\nExtra line' })).toBeNull()
  const threadCopy = copyFor('host-b@example.test', 'thread-unconfirmed')
  const otherThread = new InquiryDedup(local, c, 'unconfirmed-thread')
  await otherThread.metadata(threadCopy)
  expect(
    await otherThread.content(threadCopy, {
      ...unconfirmed,
      airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/1000',
    }),
  ).toBeNull()
  // The same recipient receiving the identical text again is a repeated message, not a second host's copy.
  const repeatCopy = copyFor('host-a@example.test', 'repeat-unconfirmed')
  const sameRecipient = new InquiryDedup(local, c, 'unconfirmed-repeat')
  await sameRecipient.metadata(repeatCopy)
  expect(await sameRecipient.content(repeatCopy, unconfirmed)).toBeNull()
  for (const dedup of [a, b, edited, otherThread, sameRecipient]) await dedup.release()
})
it('merges both co-hosts copies of a confirmed layout whose Date headers differ by a few seconds', async () => {
  await configure()
  await seedInbox()
  const c = await connection(local, ids.connection)
  mockProviders({ html: verifiedNotification('Can we check in now?') })
  const m = metadata()
  m.payload!.headers!.push(
    { name: 'To', value: 'host-a@example.test' },
    { name: 'Date', value: new Date(now).toUTCString() },
  )
  const parsed = await parseNotification(new GmailClient('synthetic'), m)
  expect(structuredViews(parsed.content.body, parsed.content.structure).automationReady).toBe(true)
  const copyFor = (to: string, messageId: string, seconds: number) => {
    const next = structuredClone(m)
    next.payload!.headers = next.payload!.headers!.map(h =>
      h.name === 'To'
        ? { ...h, value: to }
        : h.name === 'Message-ID'
          ? { ...h, value: `<${messageId}@airbnb.com>` }
          : h.name === 'Date'
            ? { ...h, value: new Date(now + seconds * 1000).toUTCString() }
            : h,
    )
    return next
  }
  const dedups: InquiryDedup[] = []
  const identify = async (id: string, copy: ReturnType<typeof metadata>) => {
    const dedup = new InquiryDedup(local, c, id)
    dedups.push(dedup)
    await dedup.metadata(copy)
    return { dedup, merged: await dedup.content(copy, parsed.content) }
  }
  const first = await identify('date-a', m)
  expect(first.merged).toBeNull()
  await env.DB.batch(first.dedup.statements(ids.item, 'gmail-thread'))
  // Airbnb stamps each recipient's copy itself, so the second host's copy can carry a Date a second or two later or earlier.
  for (const [name, seconds] of [
    ['later', 2],
    ['earlier', -2],
    ['edge', 10],
  ] as const)
    expect((await identify('date-' + name, copyFor('host-b@example.test', 'date-' + name, seconds))).merged).toBe(
      ids.item,
    )
  // A second mailbox can receive its copy minutes later (115 seconds seen on 2026-11-04): still one message.
  for (const [name, seconds] of [
    ['minute', 45],
    ['two-minutes', 115],
    ['edge-five-minutes', 300],
  ] as const)
    expect((await identify('date-' + name, copyFor('host-b@example.test', 'date-' + name, seconds))).merged).toBe(
      ids.item,
    )
  // Copies far apart in time are separate requests, even with identical text.
  expect((await identify('date-far', copyFor('host-b@example.test', 'date-far', 20 * 60))).merged).toBeNull()
  // A recipient that already has this inquiry gets its own later copy as a repeat, however close in time.
  expect(
    (await identify('date-repeat-late', copyFor('host-a@example.test', 'date-repeat-late', 115))).merged,
  ).toBeNull()
  // The same recipient receiving the identical text again is a repeated message, not a second host's copy.
  expect((await identify('date-repeat', copyFor('host-a@example.test', 'date-repeat', 2))).merged).toBeNull()
  for (const dedup of dedups) await dedup.release()
})
it('holds a neighbouring-Date copy back while the first copy is being identified, then merges it', async () => {
  await configure()
  await seedInbox()
  const c = await connection(local, ids.connection)
  mockProviders({ html: verifiedNotification('Can we check in now?') })
  const m = metadata()
  m.payload!.headers!.push(
    { name: 'To', value: 'host-a@example.test' },
    { name: 'Date', value: new Date(now).toUTCString() },
  )
  const parsed = await parseNotification(new GmailClient('synthetic'), m)
  const copy = structuredClone(m)
  copy.payload!.headers = copy.payload!.headers!.map(h =>
    h.name === 'To'
      ? { ...h, value: 'host-b@example.test' }
      : h.name === 'Message-ID'
        ? { ...h, value: '<neighbour@airbnb.com>' }
        : h.name === 'Date'
          ? { ...h, value: new Date(now + 2000).toUTCString() }
          : h,
  )
  const a = new InquiryDedup(local, c, 'neighbour-a'),
    b = new InquiryDedup(local, c, 'neighbour-b')
  await a.metadata(m)
  expect(await a.content(m, parsed.content)).toBeNull()
  await b.metadata(copy)
  await expect(b.content(copy, parsed.content)).rejects.toMatchObject({ code: 'inquiry_dedup_pending' })
  // The refused attempt gave its keys back: nothing is left behind for a later copy to trip over.
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM inquiry_identities WHERE inbox_id IS NULL').first<{
      n: number
    }>())!.n,
  ).toBe(1 + 5 + 1)
  await env.DB.batch(a.statements(ids.item, 'gmail-thread'))
  expect(await b.content(copy, parsed.content)).toBe(ids.item)
  await a.release()
  await b.release()
})
it('still merges a copy into an identity saved under the previous exact-Date key', async () => {
  await configure()
  await seedInbox()
  const c = await connection(local, ids.connection)
  mockProviders({ html: verifiedNotification('Can we check in now?') })
  const m = metadata()
  m.payload!.headers!.push(
    { name: 'To', value: 'host-b@example.test' },
    { name: 'Date', value: new Date(now).toUTCString() },
  )
  const parsed = await parseNotification(new GmailClient('synthetic'), m)
  const views = structuredViews(parsed.content.body, parsed.content.structure)
  const previous = await hash(
    JSON.stringify([
      'airbnb-body-v1',
      ids.tenant,
      parsed.content.airbnbThreadUrl!.split('/').at(-1),
      parsed.content.listingId,
      Date.parse(new Date(now).toUTCString()),
      views.guestText.normalize('NFC').replace(/\r\n/g, '\n').trim(),
    ]),
  )
  await env.DB.prepare(
    'INSERT INTO inquiry_identities(tenant_id,identity_hash,claim_id,inbox_id,expires_at) VALUES(?,?,?,?,?)',
  )
    .bind(ids.tenant, previous, 'saved-by-previous-version', ids.item, now + 86400000)
    .run()
  const dedup = new InquiryDedup(local, c, 'previous-key')
  await dedup.metadata(m)
  expect(await dedup.content(m, parsed.content)).toBe(ids.item)
  await dedup.release()
})
it('preserves shared inquiries and the original AAD when one Gmail disconnects, and purges them when the last source disconnects', async () => {
  await configure()
  const auth = {
    tenantId: ids.tenant,
    userId: ids.user,
    role: 'owner' as const,
    sessionHash: await hash('session-owner-00000000000000000000000000000'),
    csrf: 'csrf-owner',
  }
  await seedInbox()
  const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  await env.DB.prepare(
    `INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,created_at)
    VALUES(?,?,?,?,?,?,'active',?)`,
  )
    .bind(
      other,
      ids.tenant,
      'other-google-sub',
      await hash('second@example.test'),
      await seal(local, `email:${ids.tenant}:${other}`, 'second@example.test'),
      await seal(local, `token:${ids.tenant}:${other}`, { refresh_token: 'synthetic-other-refresh' }),
      now,
    )
    .run()
  for (const id of [ids.connection, other])
    await env.DB.prepare(
      'INSERT INTO inquiry_sources(tenant_id,connection_id,message_id,thread_id,inbox_id,created_at) VALUES(?,?,?,?,?,?)',
    )
      .bind(ids.tenant, id, 'source-' + id, 'gmail-thread', ids.item, now)
      .run()
  mockProviders()
  const first = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
    new MailboxCoordinator(state, local).disconnect(auth, ids.connection),
  )
  expect(first.ok).toBe(true)
  const shared = await inbox(local, ids.tenant, ids.item)
  expect(shared.connection_id).toBe(ids.connection)
  expect(await open(local, inboxAad(shared), shared.content_cipher!)).toMatchObject({
    body: 'What is the Wi-Fi password?',
  })
  const last = await runInDurableObject(env.MAILBOX.getByName(other), (_o, state) =>
    new MailboxCoordinator(state, local).disconnect(auth, other),
  )
  expect(last.ok).toBe(true)
  expect(await env.DB.prepare('SELECT 1 FROM inbox WHERE id=?').bind(ids.item).first()).toBeNull()
})

it('sends no LINE reply to unlinked users or for inquiries outside the linked recipient scope', async () => {
  await configure()
  const inquiryId = await event()
  for (const [userId, inboxId] of [
    ['U' + 'c'.repeat(32), inquiryId],
    [users[0], people[0].id],
  ]) {
    expect(
      (
        await signedWebhook(ids.tenant, 'a'.repeat(32), [
          {
            type: 'postback',
            timestamp: Date.now(),
            replyToken: 'synthetic-unrelated-reply',
            source: { type: 'user', userId },
            postback: { data: 'handled:v1:' + inboxId },
          },
        ])
      ).status,
    ).toBe(200)
  }
  expect(provider.mock.calls.some(([input]) => new Request(input).url.endsWith('/message/reply'))).toBe(false)
  expect((await inbox(local, ids.tenant, inquiryId)).status).toBe('draft_only')
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
})

it('keeps no-request records without creating initial LINE or operator email deliveries', async () => {
  await configure()
  providerUsed = 180
  const id = await event(0, false, 'no_request_detected')
  expect((await inbox(local, ids.tenant, id)).reason).toBe('no_request_detected')
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_deliveries WHERE event_id=?')
      .bind(id)
      .first<{ n: number }>())!.n,
  ).toBe(0)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  expect((await inbox(local, ids.tenant, id)).status).toBe('review')
})
it('omits no-request and unavailable answers while retaining a visible approved reply', async () => {
  await configure()
  await event(0, false, 'no_request_detected')
  await event(1)
  await event(2, false, 'routing_uncertain', { draft: '', draftSource: 'none' })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(pushes.map(p => p.messages.length)).toEqual([1, 1])
})
it('does not suppress an urgent inquiry even if its saved no-request reason is inconsistent', async () => {
  await configure()
  await event(0, true, 'no_request_detected')
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
})
it('rechecks no-request judgments in deliveries queued before the policy was applied', async () => {
  await configure()
  const id = await event()
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',status='review' WHERE id=?").bind(id).run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  expect(
    await env.DB.prepare(
      "SELECT 1 FROM audit_events WHERE inbox_id=? AND event='notification_delivery_result' AND result='no_request_detected'",
    )
      .bind(id)
      .first(),
  ).not.toBeNull()
})

it('cancels an older email retry when its inquiry becomes a non-question', async () => {
  await configure()
  local.LINE_NOTIFICATIONS_ENABLED = 'false'
  local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify([people[2].email])
  const id = await event(71)
  mail.mockRejectedValueOnce(new Error('private provider error'))
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(
    await env.DB.prepare("SELECT 1 FROM notification_batches WHERE channel='email' AND state='pending'").first(),
  ).not.toBeNull()
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',status='review' WHERE id=?").bind(id).run()
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE state='pending'").run()
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(
    await env.DB.prepare("SELECT 1 FROM notification_batches WHERE channel='email' AND state='pending'").first(),
  ).toBeNull()
  expect((await inbox(local, ids.tenant, id)).status).toBe('review')
})

it('cancels preparation-alert retries when the source becomes a non-question', async () => {
  await configure()
  const id = await event(72, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  mail.mockRejectedValueOnce(new Error('private preparation error'))
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  const pending = await env.DB.prepare(
    "SELECT id FROM notification_batches WHERE reason='reply_unavailable' AND state='pending'",
  ).first<{ id: string }>()
  expect(pending).not.toBeNull()
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected' WHERE id=?").bind(id).run()
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0 WHERE id=?').bind(pending!.id).run()
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(
    await env.DB.prepare('SELECT state,payload_cipher FROM notification_batches WHERE id=?').bind(pending!.id).first(),
  ).toEqual({ state: 'cancelled', payload_cipher: null })
})

it('keeps a checkout-only update quiet and waits an hour on an uncertain checkout issue', async () => {
  await configure()
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const report = (message: string): Partial<Content> => {
    const parsed = parseAirbnbEmail({ html: verifiedNotification(message) }, { strict: true })
    const body = parsed.contextText!
    return { body, structure: structureNotification(body.split('\n'), parsed.warnings), draft: '', draftSource: 'none' }
  }
  const quiet = await event(97, false, 'semantic_faq_unclear', report('退室しました。ありがとうございました。'))
  const incident = await event(
    98,
    false,
    'semantic_faq_unclear',
    report('退室しました。ありがとうございました。洗濯機の横に小物を落としました。'),
  )
  expect((await inbox(local, ids.tenant, quiet)).status).toBe('review')
  expect(await env.DB.prepare('SELECT 1 FROM notification_events WHERE id=?').bind(quiet).first()).toBeNull()
  expect(await env.DB.prepare('SELECT 1 FROM notification_events WHERE id=?').bind(incident).first()).not.toBeNull()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(now + 3600000 + 98)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({
    subject: 'Stay Inbox：ゲストへの対応が必要か確認してください',
    text: expect.stringContaining('/?inbox=' + incident),
  })
  expect((mail.mock.calls[0][0] as { text: string }).text).not.toContain('洗濯機')
})

it.each([
  [
    'related',
    'Please verify the documents that I submitted yesterday.',
    'I will check the documents.',
    'request',
    true,
  ],
  [
    'settled_concern',
    'That would mean switching hotels several times.',
    'The first night is booked already, so I cannot offer the full stay.',
    'context',
    true,
  ],
  [
    'uncertain',
    'Please help us find somewhere for the first night.',
    'Sorry, the first night is already booked.',
    'request',
    false,
  ],
  [
    'settled_concern',
    'Please help us find somewhere for the first night.',
    'Sorry, the first night is already booked.',
    'request',
    false,
  ],
] as const)(
  'rechecks a delayed email after a %s host reply',
  async (replyKind, guestText, hostText, requestKind, cancels) => {
    await configure()
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
    const c = await connection(local, ids.connection)
    const thread = 'https://www.airbnb.com/hosting/thread/999'
    const payload = (message: string, isHost = false): Partial<Content> => {
      const html = verifiedNotification(message).replace('<p>Guest</p>', isHost ? '<p>Host</p>' : '<p>Guest</p>')
      const parsed = parseAirbnbEmail({ html }, { strict: true })
      const body = parsed.contextText!
      return {
        body,
        structure: structureNotification(body.split('\n'), parsed.warnings),
        draft: '',
        draftSource: 'none',
      }
    }
    const replied = await event(961, false, 'semantic_faq_unclear', {
      ...payload(guestText),
      listingId: '123',
      airbnbThreadUrl: thread,
      internalDate: now,
    })
    const unanswered = await event(962, false, 'semantic_faq_unclear', {
      ...payload('I entered an alternate departure date in the guest form and need to know if it can be used.'),
      internalDate: now,
    })
    const guest = await inbox(local, ids.tenant, replied)
    const guestContent = (await open(local, inboxAad(guest), guest.content_cipher!)) as Content
    const gm = metadata('event-961', 'gmail-thread', now)
    gm.payload!.headers!.push({ name: 'Date', value: new Date(now - 1000).toUTCString() })
    await env.DB.batch([(await guestMessageLink(local, c, guest, guestContent, gm))!])

    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    await flushTenantNotifications(local, ids.tenant)
    const queued = await env.DB.prepare(
      "SELECT id,dedupe,next_attempt_at FROM notification_batches WHERE reason='reply_unavailable' AND state='pending'",
    ).all<{ id: string; dedupe: string; next_attempt_at: number }>()
    expect(queued.results).toHaveLength(2)
    expect(queued.results.every(row => row.next_attempt_at === now + 3600000)).toBe(true)
    expect(mail).not.toHaveBeenCalled()

    // Emulate a pending preparation email persisted before the waiting rule shipped.
    const oldest = queued.results.find(row => row.dedupe.includes(unanswered))!
    await env.DB.prepare('UPDATE notification_batches SET dedupe=?,next_attempt_at=0 WHERE id=?')
      .bind(oldest.dedupe.replace('preparation:v1:intent_review:', 'preparation:v1:judgment:'), oldest.id)
      .run()
    await flushTenantNotifications(local, ids.tenant)
    expect(
      await env.DB.prepare('SELECT next_attempt_at FROM notification_batches WHERE id=?')
        .bind(oldest.id)
        .first('next_attempt_at'),
    ).toBe(now + 3600000)
    expect(mail).not.toHaveBeenCalled()

    vi.spyOn(Date, 'now').mockReturnValue(now + 600000)
    const hm = metadata('host-confirmed', 'gmail-thread', now + 600000)
    hm.payload!.headers!.push({ name: 'Date', value: new Date(now + 599000).toUTCString() })
    await saveHostNotice(local, c, { ...guestContent, ...payload(hostText, true) }, hm)
    const match = vi.fn<typeof fetch>(async (_input, init) => {
      const { questions } = JSON.parse(String(init?.body)) as {
        questions: Record<string, { criteria: Record<string, string> }>
      }
      return Response.json({
        model: 'jev-1.13.0',
        usage: { input_tokens: 10, output_tokens: 0 },
        answers: Object.fromEntries(
          Object.entries(questions).map(([key, question]) => {
            const choice = key === 'latest_reply' ? replyKind : key.startsWith('request_') ? requestKind : 'unanswered'
            const probabilities = Object.fromEntries(
              Object.keys(question.criteria).map(value => [value, Number(value === choice)]),
            )
            return [key, { type: 'choice', choice, confidence: 1, probabilities }]
          }),
        ),
      })
    })
    await matchStoredHostReplies(local, c, 'host-confirmed', match, (await runtimeScope(local, c))!)
    expect((await inbox(local, ids.tenant, replied)).status).toBe('review')
    vi.spyOn(Date, 'now').mockReturnValue(now + 3599999)
    await flushTenantNotifications(local, ids.tenant)
    expect(mail).not.toHaveBeenCalled()
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600000)
    await flushTenantNotifications(local, ids.tenant)
    expect((await inbox(local, ids.tenant, replied)).status).toBe(cancels ? 'closed' : 'review')
    expect((await inbox(local, ids.tenant, unanswered)).status).toBe('review')
    const batches = await env.DB.prepare(
      "SELECT dedupe,state,attempts FROM notification_batches WHERE reason='reply_unavailable'",
    ).all<{ dedupe: string; state: string; attempts: number }>()
    expect(batches.results.find(row => row.dedupe.includes(replied))).toMatchObject(
      cancels ? { state: 'cancelled', attempts: 0 } : { state: 'accepted', attempts: 1 },
    )
    expect(mail).toHaveBeenCalledTimes(cancels ? 1 : 2)
    for (const id of cancels ? [unanswered] : [replied, unanswered]) {
      expect(mail.mock.calls.map(([message]) => message)).toContainEqual(
        expect.objectContaining({
          subject: 'Stay Inbox：ゲストへの対応が必要か確認してください',
          text: expect.stringContaining('/?inbox=' + id),
        }),
      )
    }
    expect(pushes).toHaveLength(0)
  },
)

it.each([
  ['退室しました。食器を洗いました。ありがとうございました。\n写真を送信しました', 'no_request_detected', false],
  [
    '退室しました。洗濯機に衣類がありました。とりあえず洗濯機の上に置いておきました。',
    'checkout_laundry_review',
    false,
  ],
  ['退室しました。玄関から水漏れしています。', 'danger_tripwire', true],
] as const)(
  'routes the checkout report from intake to the right work and notification path (%s)',
  async (body, reason, urgent) => {
    await configure()
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    local.SEMANTIC_FAQ_ENABLED = 'true'
    if (urgent) local.LINE_AUDIT_EMAIL = people[2].email
    const p = mockProviders({
      body,
      historyMessage: true,
      classification: { request: 'no_request', faq: 'none', language: 'ja' },
    })
    const saved = p.mock.getMockImplementation()!
    p.mock.mockImplementation(async (input, init) => {
      const url = new URL(new Request(input).url)
      if (url.hostname === 'api.line.me') return provider(input, init)
      const response = await saved(input, init)
      if (url.pathname.endsWith('/messages/gmail-message') && url.searchParams.get('format') === 'metadata') {
        const m = (await response.json()) as ReturnType<typeof metadata>
        m.internalDate = String(now)
        return Response.json(m)
      }
      return response
    })
    const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    )
    expect(result.ok).toBe(true)
    const item = (await env.DB.prepare("SELECT id,reason,urgent FROM inbox WHERE message_id='gmail-message'").first<{
      id: string
      reason: string
      urgent: number
    }>())!
    expect(item).toMatchObject({ reason, urgent: Number(urgent) })
    const records = (await (await request('/api/inbox?filter=records')).json()) as { id: string }[]
    const work = (await (await request('/api/inbox?filter=review')).json()) as {
      id: string
      work?: { kind: string; nextAction: string }
    }[]
    expect(records.some(i => i.id === item.id)).toBe(reason === 'no_request_detected')
    expect(work.some(i => i.id === item.id)).toBe(reason !== 'no_request_detected')
    if (reason === 'checkout_laundry_review')
      expect(work.find(i => i.id === item.id)?.work).toMatchObject({
        kind: 'action',
        nextAction: expect.stringContaining('洗濯機の上'),
      })
    else expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)

    if (!urgent) vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(urgent ? 2 : 0)
    if (urgent)
      expect(
        await env.DB.prepare("SELECT state FROM line_delivery_reports WHERE source_kind='inquiry' AND source_id=?")
          .bind(item.id)
          .first(),
      ).toEqual({ state: 'covered' })
    if (reason === 'checkout_laundry_review') {
      expect(mail).toHaveBeenCalledTimes(1)
      expect(mail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: 'Stay Inbox：ゲストへの対応が必要か確認してください',
          text: expect.stringContaining('洗濯機の上に物を置いた'),
        }),
      )
      expect((mail.mock.calls[0][0] as { text: string }).text).toContain('/?filter=all')
    } else expect(mail).not.toHaveBeenCalled()
    expect(p.sends).toHaveLength(0)
  },
)

it('distinguishes a processing limit, invalid context and a real connection failure in preparation mail', async () => {
  await configure()
  await event(94, false, 'semantic_coverage_limit', { draft: '', draftSource: 'none' })
  const invalid = await event(95, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  const unavailable = await event(96, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  for (const [id, failure] of [
    [invalid, 'semantic_context_invalid'],
    [unavailable, 'jev_api_failed:network'],
  ])
    await env.DB.prepare('UPDATE inbox SET decision_json=? WHERE id=?')
      .bind(JSON.stringify({ jevFailure: failure }), id)
      .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  const alerts = mail.mock.calls
    .map(([m]) => m as { subject: string; text: string })
    .filter(m => m.subject === 'Stay Inbox：返信案の準備を確認してください')
  expect(alerts).toHaveLength(3)
  const text = alerts.map(m => m.text)
  for (const expected of ['判定が処理上限に達しました', '通知の形式や本文を確認', '判定サービスに接続できませんでした'])
    expect(text.filter(t => t.includes(expected))).toHaveLength(1)
  expect(pushes).toHaveLength(0)
})

it('limits preparation mail by cause for a rolling hour and permits later recurrence', async () => {
  await configure()
  await event(80, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  await event(81, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  await event(82, false, 'mail_context_ambiguous', { draft: '', draftSource: 'none' })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  const alerts = () =>
    mail.mock.calls.filter(([m]) => (m as { subject: string }).subject === 'Stay Inbox：返信案の準備を確認してください')
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(2)
  expect(pushes).toHaveLength(0)
  for (const [message] of alerts()) {
    const text = (message as { text: string }).text
    expect(text).toContain('/?inbox=')
    expect(text).toContain('/?filter=all')
    expect(text).not.toMatch(/GuestName|private-password|preparation:v1/)
  }
  clock.mockReturnValue(now + 1800000)
  const secondUnnotified = await event(83, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  clock.mockReturnValue(now + 1861000)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(2)
  const work = (await (await request('/api/inbox?filter=all')).json()) as { id: string }[]
  expect(work.some(i => i.id === secondUnnotified)).toBe(true)
  clock.mockReturnValue(now + 3662000)
  await event(84, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  clock.mockReturnValue(now + 3723000)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(3)
  for (const n of [80, 81, 82, 83, 84])
    expect((await inbox(local, ids.tenant, `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`)).status).toBe(
      'review',
    )
})

it('keeps an old preparation retry as the only group reservation and starts the next hour at acceptance', async () => {
  await configure()
  await event(90, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  mail.mockRejectedValueOnce(new Error('synthetic temporary email failure'))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  const alerts = () =>
    mail.mock.calls.filter(
      ([message]) => (message as { subject: string }).subject === 'Stay Inbox：返信案の準備を確認してください',
    )
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(1)
  clock.mockReturnValue(now + 3700000)
  await event(91, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  clock.mockReturnValue(now + 3761000)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(2)
  clock.mockReturnValue(now + 3822000)
  await event(92, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  clock.mockReturnValue(now + 3883000)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(2)
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE reason='reply_unavailable' AND state='accepted'",
    ).first(),
  ).toEqual({ n: 1 })
})

it('rebuilds the valid question from an old mixed email without reusing its changed payload identity', async () => {
  await configure()
  local.LINE_NOTIFICATIONS_ENABLED = 'false'
  local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify([people[2].email])
  const quiet = await event(93),
    question = await event(94)
  mail.mockRejectedValueOnce(new Error('synthetic uncertain email failure'))
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',status='review' WHERE id=?").bind(quiet).run()
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE state='pending'").run()
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(
    await env.DB.prepare(
      "SELECT batch_id FROM notification_deliveries WHERE event_id=? AND recipient_id=? AND kind='inquiry'",
    )
      .bind(question, people[2].id)
      .first(),
  ).toEqual({ batch_id: null })
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(2)
  const first = mail.mock.calls[0][0] as { headers: Record<string, string> }
  const rebuilt = mail.mock.calls[1][0] as { text: string; headers: Record<string, string> }
  expect(rebuilt.text).toContain(question)
  expect(rebuilt.text).not.toContain(quiet)
  expect(rebuilt.headers['X-Stay-Inbox-Notification']).not.toBe(first.headers['X-Stay-Inbox-Notification'])
  expect(pushes).toHaveLength(0)
  expect((await inbox(local, ids.tenant, question)).status).toBe('draft_only')
})

it('cancels already-built LINE batches when the current judgment becomes no-request', async () => {
  await configure()
  const id = await event()
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const response = await original(input, init)
    if (new Request(input, init).url.endsWith('/message/push')) return new Response('', { status: 503 })
    return response
  })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',status='review' WHERE id=?").bind(id).run()
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE state='pending'").run()
  provider.mockImplementation(original)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const cancelled = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line' AND state='cancelled'",
  ).first<{ n: number }>()
  expect(cancelled!.n).toBe(2)
  expect(
    await env.DB.prepare(
      "SELECT 1 FROM audit_events WHERE inbox_id=? AND event='notification_delivery_result' AND result='no_request_detected'",
    )
      .bind(id)
      .first(),
  ).not.toBeNull()
})

it.each(['jev_unavailable', 'mail_context_ambiguous', 'semantic_faq_unclear'])(
  'holds ordinary LINE and sends a single operator preparation alert for %s',
  async reason => {
    await configure()
    const id = await event(40, false, reason, { draft: '', draftSource: 'none' })
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    await flushTenantNotifications(local, ids.tenant)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(0)
    expect(mail).toHaveBeenCalledTimes(1)
    expect(mail.mock.calls[0][0]).toMatchObject({
      to: people[2].email,
      subject: 'Stay Inbox：返信案の準備を確認してください',
    })
    expect((await inbox(local, ids.tenant, id)).status).toBe('review')
  },
)
it('does not treat a missing-FAQ reason without model evidence as an allowed answerless LINE', async () => {
  await configure()
  await event(41, false, 'semantic_faq_missing', { draft: '', draftSource: 'none' })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
})

it('delivers an affirmative, grounded missing-FAQ verdict without inventing a reply', async () => {
  await configure()
  const id = await event(43, false, 'semantic_faq_missing', {
    draft: '',
    draftSource: 'none',
    faqResolution: {
      version: 'managed-semantic-faq-v1',
      kind: 'missing',
      guestLanguage: 'en',
      replyLanguage: 'en',
      pendingParts: [0],
    },
  })
  const pick = (choice: string) => ({ type: 'choice', choice, confidence: 1, probabilities: { [choice]: 1 } })
  const a = {
    version: 'managed-semantic-faq-v1',
    model: 'jev-1.13.0',
    guestLanguage: 'en',
    replyLanguage: 'en',
    contextKey: 'a'.repeat(43),
    catalogIds: ['wifi'],
    faqIds: [],
    partCount: 1,
    checked: false,
    languageVerified: true,
    answers: {
      request_scope: pick('information'),
      injection: pick('absent'),
      reply_language: pick('en'),
      source_0: pick('unrelated'),
    },
  }
  await env.DB.prepare('UPDATE inbox SET decision_json=? WHERE id=?').bind(JSON.stringify(a), id).run()
  // This receipt was created before the changed judgment. Delivery rechecks and permits the verified exception.
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  await env.DB.prepare('DELETE FROM notification_deliveries WHERE event_id=?').bind(id).run()
  await env.DB.batch(await notificationStatements(local, await connection(local, ids.connection), item, content))
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(JSON.stringify(pushes)).toContain('確認済みFAQがありません')
})
it.each([
  ['complete', false, true],
  ['partial', false, false],
  ['complete', true, false],
] as const)('checks stored host proof before the first routed LINE (%s, urgent=%s)', async (kind, urgent, resolved) => {
  await configure()
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  const thread = 'https://www.airbnb.com/hosting/thread/999'
  const id = await event(55, urgent, undefined, { listingId: '123', airbnbThreadUrl: thread })
  const c = await connection(local, ids.connection)
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  const gm = metadata('event-55', 'gmail-thread', now + 50)
  gm.payload!.headers!.push({ name: 'Date', value: new Date(now - 1000).toUTCString() })
  await env.DB.batch([(await guestMessageLink(local, c, item, content, gm))!])
  const hp = parseAirbnbEmail(
    {
      html: verifiedNotification(kind === 'complete' ? content.draft : 'I will check.').replace(
        '<p>Guest</p>',
        '<p>Host</p>',
      ),
    },
    { strict: true },
  )
  const hm = metadata('host-before-line', 'gmail-thread', now - 100)
  hm.payload!.headers!.push({ name: 'Date', value: new Date(now).toUTCString() })
  hm.internalDate = String(now + 1000)
  vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
  // Reproduce the window between the host commit and the mailbox closer.
  await saveHostNotice(
    { ...local, KEY_ROTATION_ENABLED: 'true' },
    c,
    {
      ...content,
      body: hp.contextText!,
      structure: structureNotification(hp.contextText!.split('\n'), hp.warnings),
      draft: '',
      draftSource: 'none',
    },
    hm,
  )
  expect((await inbox(local, ids.tenant, id)).status).toBe('draft_only')
  if (!urgent) vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(resolved ? 0 : 2)
  expect((await inbox(local, ids.tenant, id)).status).toBe(resolved ? 'closed' : 'draft_only')
  expect(provider.mock.calls.every(([input]) => new URL(new Request(input).url).hostname === 'api.line.me')).toBe(true)
})

it('holds reminders after a verified newer free-form host reply, preserves the inquiry and asks once for confirmation', async () => {
  await configure()
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  const thread = 'https://www.airbnb.com/hosting/thread/999'
  const id = await event(50, false, 'supported_review', { listingId: '123', airbnbThreadUrl: thread })
  const c = await connection(local, ids.connection)
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  const gm = metadata('event-50', 'gmail-thread', now + 50)
  gm.payload!.headers!.push({ name: 'Date', value: new Date(now - 1000).toUTCString() })
  const link = await guestMessageLink(local, c, item, content, gm)
  await env.DB.batch([link!])
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  mail.mockClear()
  const hp = parseAirbnbEmail(
    {
      html: verifiedNotification('Your question has been answered in the conversation.').replace(
        '<p>Guest</p>',
        '<p>Host</p>',
      ),
    },
    { strict: true },
  )
  const hm = metadata('host-free-form', 'gmail-thread', now + 90000)
  hm.payload!.headers!.push({ name: 'Date', value: new Date(now + 80000).toUTCString() })
  vi.spyOn(Date, 'now').mockReturnValue(now + 90000)
  await saveHostNotice(
    local,
    c,
    {
      ...content,
      body: hp.contextText!,
      structure: structureNotification(hp.contextText!.split('\n'), hp.warnings),
      draft: '',
      draftSource: 'none',
    },
    hm,
  )
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(now / 1000 + 14400)
    .run()
  await env.DB.prepare('UPDATE notification_events SET expires_at=?')
    .bind(now + 14400000)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 123 * 60000)
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({ subject: 'Stay Inbox：ホスト返信の確認候補' })
  expect((await inbox(local, ids.tenant, id)).status).toBe('review')
  expect(pushes).toHaveLength(2)
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE inbox_id=? AND event='notification_delivery_result' AND result='host_reply_check'",
    )
      .bind(id)
      .first('n'),
  ).toBe(1)
})

it('moves past five held reminders and processes the next eligible inquiry', async () => {
  await configure()
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  const c = await connection(local, ids.connection)
  const inquiries = []
  for (let n = 130; n <= 135; n++) {
    const id = await event(n, false, 'supported_review', {
      listingId: '123',
      airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/' + n,
    })
    const item = await inbox(local, ids.tenant, id)
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    const gm = metadata('event-' + n, 'gmail-thread-' + n, now + n)
    gm.payload!.headers!.push({ name: 'Date', value: new Date(now - 1000).toUTCString() })
    await env.DB.batch([(await guestMessageLink(local, c, item, content, gm))!])
    inquiries.push({ id, n, content })
  }
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  const initialPushes = pushes.length
  expect(initialPushes).toBe(4)
  mail.mockClear()
  const host = parseAirbnbEmail(
    {
      html: verifiedNotification('Your question has been answered in the conversation.').replace(
        '<p>Guest</p>',
        '<p>Host</p>',
      ),
    },
    { strict: true },
  )
  vi.spyOn(Date, 'now').mockReturnValue(now + 90000)
  for (const { n, content } of inquiries.slice(0, 5)) {
    const hm = metadata('host-' + n, 'gmail-thread-' + n, now + 90000)
    hm.payload!.headers!.push({ name: 'Date', value: new Date(now + 80000).toUTCString() })
    await saveHostNotice(
      local,
      c,
      {
        ...content,
        body: host.contextText!,
        structure: structureNotification(host.contextText!.split('\n'), host.warnings),
        draft: '',
        draftSource: 'none',
      },
      hm,
    )
  }
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(now / 1000 + 14400)
    .run()
  await env.DB.prepare('UPDATE notification_events SET expires_at=?')
    .bind(now + 14400000)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 123 * 60000)
  const next = await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  const reminders = mail.mock.calls
    .map(([msg]) => msg as { text: string })
    .filter(msg => msg.text.includes('【未対応の問い合わせ】'))
  expect(reminders).toHaveLength(1)
  expect(reminders[0].text).toContain(inquiries[5].id)
  expect(next).toBeLessThanOrEqual(Date.now())
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE event='notification_delivery_result' AND result='host_reply_check'",
    ).first('n'),
  ).toBe(5)
  expect(pushes).toHaveLength(initialPushes)
})

it.each(['provisional', 'generated', 'human'] as const)(
  'does not count a %s draft as an approved displayed FAQ answer',
  async draftSource => {
    await configure()
    await event(60, false, 'semantic_faq_unclear', { draft: 'We will check and get back to you.', draftSource })
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    await flushTenantNotifications(local, ids.tenant)
    expect(pushes).toHaveLength(0)
    expect(mail).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Stay Inbox：返信案の準備を確認してください' }),
    )
  },
)
it('preserves a guest announcing cancellation, without making any mention of cancellation an exception', async () => {
  await configure()
  const cancel = parseAirbnbEmail(
    { html: verifiedNotification('Unfortunately we will cancel our booking because our plans changed.') },
    { strict: true },
  )
  await event(61, false, 'danger_tripwire', {
    body: cancel.contextText!,
    structure: structureNotification(cancel.contextText!.split('\n'), cancel.warnings),
    draft: '',
    draftSource: 'none',
  })
  const noCancel = parseAirbnbEmail(
    { html: verifiedNotification('We will not cancel. Can you confirm the arrival instructions?') },
    { strict: true },
  )
  await event(62, false, 'jev_unavailable', {
    body: noCancel.contextText!,
    structure: structureNotification(noCancel.contextText!.split('\n'), noCancel.warnings),
    draft: '',
    draftSource: 'none',
  })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(pushes.map(p => p.messages.length)).toEqual([1, 1])
})
it('does not reuse a copy-only card mapped to a different inquiry', async () => {
  await configure()
  const originalProvider = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const path = new URL(new Request(input, init).url).pathname
    const result = await originalProvider(input, init)
    return path === '/v2/bot/message/push' ? new Response(null, { status: 503 }) : result
  })
  const eventId = await event(67)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  provider.mockImplementation(originalProvider)
  const rows = await env.DB.prepare("SELECT id,payload_cipher FROM notification_batches WHERE channel='line'").all<{
    id: string
    payload_cipher: string
  }>()
  for (const row of rows.results) {
    const payload = (await open(local, `notification-batch:${ids.tenant}:${row.id}`, row.payload_cipher)) as {
      messageInboxIds: string[]
    }
    expect(payload.messageInboxIds).toEqual([eventId])
    payload.messageInboxIds = [ids.other]
    await env.DB.prepare(
      "UPDATE notification_batches SET state='pending',next_attempt_at=0,payload_cipher=? WHERE id=?",
    )
      .bind(await seal(local, `notification-batch:${ids.tenant}:${row.id}`, payload), row.id)
      .run()
  }
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(
    (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line' AND state='cancelled'",
    ).first<{ n: number }>())!.n,
  ).toBe(2)
})
it('cancels an older queued LINE card whose approved answer panel is absent even while the stored draft exists', async () => {
  await configure()
  await event(63)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const rows = await env.DB.prepare("SELECT id FROM notification_batches WHERE channel='line'").all<{ id: string }>()
  for (const row of rows.results) {
    const original = pushes.find(p => p.key === row.id)!
    const messages = structuredClone(original.messages) as { contents: { body: { contents: { type: string }[] } } }[]
    for (const card of messages) card.contents.body.contents = card.contents.body.contents.filter(p => p.type !== 'box')
    await env.DB.prepare(
      "UPDATE notification_batches SET state='pending',next_attempt_at=0,payload_cipher=? WHERE id=?",
    )
      .bind(
        await seal(local, `notification-batch:${ids.tenant}:${row.id}`, {
          to: original.to,
          messages,
          text: 'synthetic old card',
        }),
        row.id,
      )
      .run()
  }
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(
    (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line' AND state='cancelled'",
    ).first<{ n: number }>())!.n,
  ).toBe(2)
})

it('still emails the operator preparation alert when that operator also has LINE enabled', async () => {
  await configure()
  await env.DB.prepare('UPDATE notification_recipients SET line_enabled=1 WHERE id=?').bind(people[2].id).run()
  await event(64, false, 'jev_unavailable', { draft: '', draftSource: 'none' })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({
    to: people[2].email,
    subject: 'Stay Inbox：返信案の準備を確認してください',
  })
})

it('cancels an older routed LINE reminder without repeating an initial inquiry or consuming quota', async () => {
  await configure()
  const eventId = await event(70, true)
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const batchId = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,account_key,route_hash,reason,payload_cipher,created_at,expires_at) VALUES(?,?,?,'line',?,?,'reminder',?,?,?)`,
  )
    .bind(
      batchId,
      ids.tenant,
      people[0].id,
      accountKey,
      await hash(JSON.stringify([accountKey, users[0]])),
      await seal(local, `notification-batch:${ids.tenant}:${batchId}`, {
        to: users[0],
        messages: [{ type: 'text', text: 'Synthetic old unanswered reminder' }],
        text: 'Synthetic old unanswered reminder',
      }),
      Date.now(),
      now + 3600000,
    )
    .run()
  await env.DB.prepare(
    "INSERT INTO notification_deliveries(event_id,recipient_id,kind,batch_id) VALUES(?,?,'reminder',?)",
  )
    .bind(eventId, people[0].id, batchId)
    .run()
  const before = await env.DB.prepare('SELECT used FROM notification_months').first()
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  expect(
    await env.DB.prepare('SELECT state,attempts,payload_cipher FROM notification_batches WHERE id=?')
      .bind(batchId)
      .first(),
  ).toEqual({ state: 'cancelled', attempts: 0, payload_cipher: null })
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual(before)
})

it('questions-only mode blocks queued inquiry cards without current guest-request evidence', async () => {
  await configure()
  await event(80, false, undefined, ambiguousGuestRequest())
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toEqual([])
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line' AND state='accepted'",
    ).first(),
  ).toEqual({ n: 0 })
})
it('questions-only mode cancels a previously queued system LINE alert, including retries', async () => {
  await configure()
  const batchId = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,account_key,route_hash,reason,payload_cipher,state,attempts,created_at,expires_at) VALUES(?,?,?,'line',?,?,'reply_unavailable',?,'pending',1,?,?)`,
  )
    .bind(
      batchId,
      ids.tenant,
      people[0].id,
      accountKey,
      await hash(JSON.stringify([accountKey, users[0]])),
      await seal(local, `notification-batch:${ids.tenant}:${batchId}`, {
        to: users[0],
        messages: [{ type: 'text', text: 'Synthetic legacy system notice' }],
        text: 'Synthetic legacy system notice',
      }),
      now,
      now + 3600000,
    )
    .run()
  const before = (await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM notification_batches WHERE reserved_month IS NOT NULL',
  ).first<{ n: number }>())!.n
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toEqual([])
  expect(
    await env.DB.prepare('SELECT state,attempts,payload_cipher FROM notification_batches WHERE id=?')
      .bind(batchId)
      .first(),
  ).toEqual({ state: 'cancelled', attempts: 1, payload_cipher: null })
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_batches WHERE reserved_month IS NOT NULL').first<{
      n: number
    }>())!.n,
  ).toBe(before)
})

async function auditedQuestion(n: number, reason?: string, extra: Partial<Content> = {}) {
  const parsed = parseAirbnbEmail({ html: verifiedNotification('What is the Wi-Fi password?') }, { strict: true })
  const body = parsed.contextText!,
    structure = structureNotification(body.split('\n'), parsed.warnings)
  const p = mockProviders()
  const intent = await assessNotificationIntent(local, structuredViews(body, structure), p.mock)
  vi.stubGlobal('fetch', provider)
  return event(n, false, reason, { ...extra, notificationIntent: intent })
}
function ambiguousGuestRequest(): Partial<Content> {
  const parsed = parseAirbnbEmail({ html: verifiedNotification('Would that be possible?') }, { strict: true })
  const body = parsed.contextText!
  return { body, structure: structureNotification(body.split('\n'), parsed.warnings) }
}
it.each(['unbatched', 'unattempted', 'attempted', 'accepted'])(
  'rechecks a %s LINE inquiry after an unrelated FAQ publication',
  async state => {
    await configure()
    const id = await auditedQuestion(621, undefined, { draft: 'Wi-Fi: SYNTHETIC_OLD_PASSWORD' })
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
    if (state === 'unattempted') {
      await env.DB.prepare(
        `CREATE TRIGGER fixture_fail_before_push BEFORE UPDATE OF attempts ON notification_batches
         WHEN NEW.attempts>OLD.attempts BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END`,
      ).run()
      await expect(flushTenantNotifications(local, ids.tenant)).rejects.toThrow('synthetic interruption')
      await env.DB.prepare('DROP TRIGGER fixture_fail_before_push').run()
      expect(pushes).toHaveLength(0)
    } else if (state === 'attempted' || state === 'accepted') {
      const original = provider.getMockImplementation()!
      if (state === 'attempted')
        provider.mockImplementation(async (input, init) => {
          const response = await original(input, init)
          return new URL(new Request(input, init).url).pathname.endsWith('/push')
            ? new Response(null, { status: 503 })
            : response
        })
      await flushTenantNotifications(local, ids.tenant)
      expect(pushes).toHaveLength(2)
      expect(JSON.stringify(pushes)).toContain('SYNTHETIC_OLD_PASSWORD')
      provider.mockImplementation(original)
    }
    await env.DB.prepare(
      'UPDATE properties SET faq_revision=faq_revision+1,config_revision=config_revision+1 WHERE id=?',
    )
      .bind(ids.property)
      .run()
    pushes.length = 0
    vi.spyOn(Date, 'now').mockReturnValue(now + 122000)
    await flushTenantNotifications(local, ids.tenant)
    await flushTenantNotifications(local, ids.tenant)
    await flushTenantNotifications(local, ids.tenant)
    if (state === 'attempted' || state === 'accepted') {
      expect(pushes).toHaveLength(0)
    } else {
      expect(pushes).toHaveLength(2)
      expect(JSON.stringify(pushes)).toContain('判定保留')
      expect(JSON.stringify(pushes)).toContain('What is the Wi-Fi password?')
      expect(JSON.stringify(pushes)).not.toContain('SYNTHETIC_OLD_PASSWORD')
      expect(JSON.stringify(pushes)).not.toContain('clipboardText')
      expect(
        await env.DB.prepare(
          `SELECT count(*) AS n FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
           WHERE d.event_id=? AND b.channel='line' AND b.state='accepted'`,
        )
          .bind(id)
          .first('n'),
      ).toBe(2)
    }
  },
)
it('records every routed LINE batch before HTTP without emailing a success report', async () => {
  await configure()
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  local.LINE_AUDIT_EMAIL = 'owner@example.test'
  local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify([...people.map(p => p.email), 'owner@example.test'])
  await auditedQuestion(81)
  await auditedQuestion(82)
  const original = provider.getMockImplementation()!
  provider.mockImplementation(async (input, init) => {
    const r = new Request(input, init)
    if (new URL(r.url).pathname === '/v2/bot/message/push') {
      const entry = await env.DB.prepare(
        "SELECT state,payload_cipher FROM line_delivery_reports WHERE source_kind='routed' AND source_id=?",
      )
        .bind(r.headers.get('x-line-retry-key'))
        .first<{ state: string; payload_cipher: string }>()
      expect(entry?.state).toBe('attempted')
      expect(entry?.payload_cipher).toBeTruthy()
    }
    return original(input, init)
  })
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(2)
  const logs = await env.DB.prepare(
    "SELECT id,source_id,state,payload_cipher,mail_state FROM line_delivery_reports WHERE source_kind='routed'",
  ).all<{ id: string; source_id: string; state: string; payload_cipher: string; mail_state: string }>()
  expect(logs.results).toHaveLength(2)
  for (const row of logs.results) {
    expect(row).toMatchObject({ state: 'accepted', mail_state: 'cancelled' })
    const saved = (await open(local, `line-report:${ids.tenant}:${row.id}`, row.payload_cipher)) as {
      guests: { original: string }[]
      messages: unknown[]
    }
    expect(saved.messages).toEqual(pushes.find(p => p.key === row.source_id)!.messages)
    expect(saved.guests).toHaveLength(2)
    expect(saved.guests.every(g => g.original.includes('Wi-Fi'))).toBe(true)
  }
  expect(mail).not.toHaveBeenCalled()
})

it('never pushes a routed LINE batch if its durable report cannot be committed', async () => {
  await configure()
  local.LINE_AUDIT_EMAIL = 'owner@example.test'
  local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify([...people.map(p => p.email), 'owner@example.test'])
  await event(83)
  await env.DB.prepare(
    "CREATE TRIGGER reject_routed_snapshot BEFORE INSERT ON line_delivery_reports WHEN NEW.source_kind='routed' BEGIN SELECT RAISE(ABORT,'synthetic snapshot failure'); END",
  ).run()
  vi.spyOn(Date, 'now').mockReturnValue(now + 61000)
  await expect(flushTenantNotifications(local, ids.tenant)).rejects.toThrow()
  expect(pushes).toEqual([])
})

it('sends one actionable failure report instead of a duplicate preparation mail to the report operator', async () => {
  await configure()
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  local.LINE_AUDIT_EMAIL = people[2].email
  local.LINE_NOTIFICATIONS_ENABLED = 'false'
  const id = await auditedQuestion(95, 'jev_unavailable', { draft: '', draftSource: 'none' })
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  await env.DB.batch(await inquiryLineReportStatements(local, item, content))
  vi.spyOn(Date, 'now').mockReturnValue(now + 181000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  const reports = mail.mock.calls
    .map(c => c[0] as { headers?: Record<string, string> })
    .filter(m => m.headers?.['X-Stay-Inbox-Line-Report'])
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    to: people[2].email,
    subject: expect.stringContaining('LINEを送れませんでした'),
    text: expect.stringContaining('/?inbox=' + id),
  })
  expect(
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_batches WHERE reason='reply_unavailable'").first())
      ?.n,
  ).toBe(0)
})

it('keeps an unconfirmed request visible to the operator without promising a failed LINE delivery', async () => {
  await configure()
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  local.LINE_AUDIT_EMAIL = people[2].email
  const id = await event(96, false, 'jev_unavailable', {
    ...ambiguousGuestRequest(),
    draft: '',
    draftSource: 'none',
  })
  const item = await inbox(local, ids.tenant, id)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  expect((await inquiryLineReportStatements(local, item, content)).length).toBe(0)
  vi.spyOn(Date, 'now').mockReturnValue(now + 181000)
  await flushTenantNotifications(local, ids.tenant)
  expect(pushes).toHaveLength(0)
  expect(mail).toHaveBeenCalledTimes(1)
  const message = mail.mock.calls[0][0] as { headers?: Record<string, string>; subject: string }
  expect(message.headers?.['X-Stay-Inbox-Line-Report']).toBeUndefined()
  expect(message.subject).not.toContain('LINE未通知')
  expect(
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_batches WHERE reason='reply_unavailable'").first())
      ?.n,
  ).toBe(1)
})
it('emails the operator once a day before a long window ends, never for a short window or with automatic continuation', async () => {
  await configure()
  const at = Math.floor(now / 1000)
  const ending = () =>
    mail.mock.calls.map(([m]) => String((m as { text: string }).text)).filter(t => t.includes('に終わります'))
  // The fixture window lasts two hours: chosen short on purpose, so no advance notice.
  await flushTenantNotifications(local, ids.tenant)
  expect(ending()).toEqual([])
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?')
    .bind(at - 6 * 86400, at + 3600)
    .run()
  await flushTenantNotifications({ ...local, BETA_AUTO_EXTEND_ENABLED: 'true' }, ids.tenant)
  expect(ending()).toEqual([])
  await flushTenantNotifications(local, ids.tenant)
  await flushTenantNotifications(local, ids.tenant)
  expect(ending()).toHaveLength(1)
  expect(ending()[0]).toContain('受付期間（h***@example.test）')
  expect(ending()[0]).toContain('延長してください')
  expect(ending()[0]).not.toContain('host@example.test')
  const sent = mail.mock.calls.find(([m]) => String((m as { text: string }).text).includes('に終わります'))!
  expect(sent[0]).toMatchObject({ to: 'operator@example.test', subject: 'Stay Inbox：受付と未対応のお知らせ' })
  // A full 30-day window cannot be extended any further: the notice asks for a new period instead.
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?')
    .bind(at + 1800 - 30 * 86400, at + 1800)
    .run()
  await flushTenantNotifications(local, ids.tenant)
  expect(ending()).toHaveLength(2)
  expect(ending()[1]).toContain('新しい期間を開始してください')
})
it('continues a 30-day window with a new run at the old end and the same caps, and tells the operator', async () => {
  await configure()
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  const auto = { ...local, BETA_AUTO_EXTEND_ENABLED: 'true' }
  const at = Math.floor(now / 1000),
    end = at - 60
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?,budget_ends_at=?')
    .bind(end - 30 * 86400, end, end)
    .run()
  type Row = { run_id: string; started_at: number; ends_at: number; budget_ends_at: number; max_reads: number }
  const before = (await env.DB.prepare('SELECT * FROM mailbox_settings').first<Row>())!
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, auto).catchUp(ids.connection),
  )
  // The coordinator flushes through the notification DO, which runs with the worker's own env
  // here; flushing with the test env delivers the planned email through the mocked binding.
  await flushTenantNotifications(auto, ids.tenant)
  const after = (await env.DB.prepare('SELECT * FROM mailbox_settings').first<Row>())!
  expect(after.run_id).not.toBe(before.run_id)
  expect(after).toMatchObject({
    started_at: end,
    ends_at: end + 30 * 86400,
    budget_ends_at: end + 30 * 86400,
    max_reads: before.max_reads,
  })
  const texts = mail.mock.calls.map(([m]) => String((m as { text: string }).text))
  expect(texts.filter(t => t.includes('新しい期間を自動で始めました'))).toHaveLength(1)
  expect(
    (
      await env.DB.prepare("SELECT actor_id,result FROM audit_events WHERE event='beta_auto_renew'").all<{
        actor_id: string
        result: string
      }>()
    ).results,
  ).toEqual([{ actor_id: 'system:auto_extend', result: 'draft_only' }])
})
it('tells the operator once when automatic continuation is blocked, and changes nothing', async () => {
  await configure()
  const auto = { ...local, BETA_AUTO_EXTEND_ENABLED: 'true' }
  const at = Math.floor(now / 1000)
  // The seeded property has no Airbnb listing ID, so intake is not ready to continue.
  await env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?')
    .bind(at - 6 * 86400, at + 3600)
    .run()
  const before = await env.DB.prepare('SELECT * FROM mailbox_settings').first()
  for (let n = 0; n < 2; n++) {
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, auto).catchUp(ids.connection),
    )
    await flushTenantNotifications(auto, ids.tenant)
  }
  expect(await env.DB.prepare('SELECT * FROM mailbox_settings').first()).toEqual(before)
  const blocked = mail.mock.calls
    .map(([m]) => String((m as { text: string }).text))
    .filter(t => t.includes('自動で延長できませんでした'))
  expect(blocked).toHaveLength(1)
  expect(blocked[0]).toContain('物件の事実・FAQ・Airbnbの物件IDの確認が必要です')
})
