import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import worker, { maintenance } from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { runtimeScope, mailboxSettings, betaMailboxStatus } from '../src/managed/beta-mailbox'
import { liveScopeKey, reserveLive } from '../src/managed/live-review'
import { connection } from '../src/managed/db'
import { hash, open, inboxAad, seal } from '../src/managed/crypto'
import type { GmailMessage } from '../src/managed/gmail'
import { liveReviewStatus } from '../src/managed/live-status'
import {
  cfg,
  ids,
  seed,
  seedInbox,
  mockProviders,
  lineProviders,
  seedRoutedLine,
  dispatchRoutedLine,
  lineUser,
} from './fixtures'
import type { Auth, Inbox, ManagedEnv } from '../src/managed/types'

let local: ManagedEnv, auth: Auth, jobs: unknown[]
const userId = 'U' + 'b'.repeat(32)
beforeEach(async () => {
  auth = await seed('draft_only')
  jobs = []
  local = {
    ...cfg,
    BETA_ENABLED: 'true',
    SEMANTIC_FAQ_ENABLED: 'true',
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(
      await Promise.all(
        ['owner@example.test', 'host@example.test', 'viewer@example.test', 'second@example.test'].map(hash),
      ),
    ),
    DELIVERY_MODE: 'draft_only',
    GMAIL_ACCESS_MODE: 'readonly',
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    LINE_NOTIFICATIONS_ENABLED: 'false',
    LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-line',
    LINE_CHANNEL_SECRET: 'synthetic-secret',
    LINE_OFFICIAL_ACCOUNT_ID: '@synthetic',
    JOBS: new Proxy(cfg.JOBS, {
      get: (target, key) =>
        key === 'send'
          ? async (body: unknown) => {
              jobs.push(body)
            }
          : Reflect.get(target, key, target),
    }),
  }
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const operate = (input: unknown, a = auth, id = ids.connection) =>
  runInDurableObject(env.MAILBOX.getByName(id), (_obj, state) =>
    new MailboxCoordinator(state, local).configureBeta(a, id, input),
  )
const sync = (id = ids.connection, kind: 'sync' | 'catchUp' | 'maintain' = 'sync') =>
  runInDurableObject(env.MAILBOX.getByName(id), (_obj, state) => new MailboxCoordinator(state, local)[kind](id))
const start = (extra: Record<string, unknown> = {}) =>
  operate({
    action: 'start',
    expectedRevision: 0,
    days: 30,
    maxMessages: 100,
    maxJevCalls: 400,
    maxNotifications: 320,
    consent: true,
    ...extra,
  })
async function api(path: string, method = 'GET', body?: unknown, viewer = false, csrf = true) {
  return worker.fetch(
    new Request('https://app.example.test' + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: local.APP_ORIGIN,
        'content-type': 'application/json',
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  )
}
async function webhook(code: string, extra: Record<string, unknown> = {}, bad = false) {
  const body = JSON.stringify({
    events: [
      {
        type: 'message',
        timestamp: Date.now(),
        source: { type: 'user', userId },
        message: { type: 'text', text: '連携 ' + code },
        ...extra,
      },
    ],
  })
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(local.LINE_CHANNEL_SECRET!),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signed = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))
  const signature = btoa(String.fromCharCode(...signed))
  return worker.fetch(
    new Request('https://app.example.test/webhooks/line', {
      method: 'POST',
      headers: { 'x-line-signature': bad ? 'x'.repeat(43) + '=' : signature },
      body,
    }),
    local,
  )
}
// Only historical cards use the former connection-scoped recipient.
async function seedLegacyRecipient() {
  await env.DB.prepare(
    'INSERT INTO mailbox_settings(tenant_id,connection_id,revision,line_cipher,line_hash,paired_at) VALUES(?,?,2,?,?,?)',
  )
    .bind(
      ids.tenant,
      ids.connection,
      await seal(local, `line-recipient:${ids.tenant}:${ids.connection}`, userId),
      await hash(userId),
      Date.now(),
    )
    .run()
}
// Synthetic provider answers exercise routing/persistence only, not model accuracy.
function betaProviders(options: { lineStatus?: number } = {}) {
  const p = lineProviders(options),
    original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.origin === 'https://api.typesafe.ai') {
      const body = JSON.parse(await request.text()) as {
        questions: Record<string, { criteria: Record<string, string> }>
      }
      return Response.json({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.entries(body.questions).map(([id, q]) => {
            const choice =
              id === 'reply_language'
                ? 'en'
                : id === 'request_scope' || id === 'resolved_scope'
                  ? 'information'
                  : id === 'injection'
                    ? 'absent'
                    : id.startsWith('source_')
                      ? 'answers'
                      : id === 'complete'
                        ? 'complete'
                        : id === 'faithful'
                          ? 'supported'
                          : id === 'applicability'
                            ? 'match'
                            : 'covered'
            return [
              id,
              {
                type: 'choice',
                choice,
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === choice ? 1 : 0])),
              },
            ]
          }),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    }
    const response = await original(input, init)
    if (url.pathname.endsWith('/messages/gmail-message')) {
      const m = (await response.json()) as Record<string, unknown>
      return Response.json({ ...m, labelIds: ['INBOX'] })
    }
    return response
  })
  return p
}
it('keeps newly connected, unconfigured beta mailboxes inert for push, catchup and maintenance', async () => {
  const p = mockProviders()
  for (const kind of ['sync', 'catchUp', 'maintain'] as const)
    expect(await sync(ids.connection, kind)).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  expect(jobs).toEqual([])
  await maintenance(local)
  expect(jobs).toEqual([])
})
it('creates a consented per-mailbox run with stable limits and no external call', async () => {
  const p = mockProviders()
  expect(await start()).toEqual({ ok: true })
  const scope = (await runtimeScope(local, await connection(local, ids.connection)))!
  expect(scope).toMatchObject({
    tenantId: ids.tenant,
    connectionId: ids.connection,
    labelId: 'INBOX',
    maxMessages: 100,
    maxJevCalls: 400,
    beta: { paused: false },
  })
  expect(scope.before - scope.after).toBe(30 * 86400)
  expect(p.requests).toEqual([])
  expect(jobs).toEqual([{ connectionId: ids.connection, kind: 'catchup' }])
  expect(await start({ expectedRevision: 1 })).toMatchObject({ ok: false, code: 'beta_period_exists' })
})
it('increases the read limit with consent, preserving the run, usage and history and scheduling catchup', async () => {
  await start({ maxMessages: 1 })
  const c = await connection(local, ids.connection),
    before = (await runtimeScope(local, c))!
  const key = await liveScopeKey(before)
  expect(await reserveLive(local, before, 'reads')).toBe(true)
  expect(await reserveLive(local, before, 'reads')).toBe(false)
  await runInDurableObject(env.MAILBOX.getByName(c.id), async (_obj, state) => {
    await state.storage.put('live:' + key + ':history', 'stable-checkpoint')
  })
  jobs = []
  const body = { action: 'increase_reads', expectedRevision: 1, maxMessages: 3, consent: true }
  expect((await api('/api/beta/mailboxes/' + c.id, 'POST', body, true)).status).toBe(403)
  expect(await operate({ ...body, consent: false })).toMatchObject({ ok: false })
  expect(await operate({ ...body, maxMessages: 2001 })).toMatchObject({ ok: false })
  expect(await operate({ ...body, maxMessages: 1 })).toMatchObject({ ok: false, code: 'beta_reads_not_increased' })
  expect(await operate(body)).toEqual({ ok: true })
  const after = (await runtimeScope(local, c))!
  expect(after).toMatchObject({
    maxMessages: 3,
    before: before.before,
    maxJevCalls: before.maxJevCalls,
    maxNotifications: before.maxNotifications,
  })
  expect(await liveScopeKey(after)).toBe(key)
  expect(await reserveLive(local, after, 'reads')).toBe(true)
  expect(
    await env.DB.prepare("SELECT value FROM live_review_budgets WHERE scope_hash=? AND metric='reads'")
      .bind(key)
      .first('value'),
  ).toBe(2)
  expect(
    await runInDurableObject(env.MAILBOX.getByName(c.id), (_obj, state) =>
      state.storage.get('live:' + key + ':history'),
    ),
  ).toBe('stable-checkpoint')
  expect(jobs).toEqual([{ connectionId: c.id, kind: 'catchup' }])
  expect(await operate(body)).toMatchObject({ ok: false, code: 'version_conflict' })
})
it('does not resume a paused or expired run when increasing the read limit', async () => {
  await start()
  await operate({ action: 'pause', expectedRevision: 1 })
  jobs = []
  expect(await operate({ action: 'increase_reads', expectedRevision: 2, maxMessages: 200, consent: true })).toEqual({
    ok: true,
  })
  expect((await mailboxSettings(local, { tenant_id: ids.tenant, id: ids.connection }))?.enabled).toBe(0)
  expect(jobs).toEqual([])
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=unixepoch()-1').run()
  expect(
    await operate({ action: 'increase_reads', expectedRevision: 3, maxMessages: 300, consent: true }),
  ).toMatchObject({ ok: false, code: 'beta_period_expired' })
})
it('resumes an initial Gmail catch-up from its saved offset after the read limit increases', async () => {
  await start({ maxMessages: 1 })
  const p = betaProviders(),
    original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url)
    if (url.pathname.endsWith('/messages')) {
      return Response.json({
        messages: [
          { id: 'gmail-message', threadId: 'gmail-thread' },
          { id: 'second-message', threadId: 'second-thread' },
        ],
      })
    }
    if (url.pathname.endsWith('/second-message')) {
      url.pathname = url.pathname.replace(/second-message$/, 'gmail-message')
      const response = await original(url, init)
      const message = await response.json<GmailMessage>()
      message.payload!.headers!.find(header => header.name === 'Message-ID')!.value = '<second-message@airbnb.com>'
      return Response.json({
        ...message,
        id: 'second-message',
        threadId: 'second-thread',
      })
    }
    return original(input, init)
  })
  expect(await sync(ids.connection, 'catchUp')).toEqual({ ok: true })
  expect((await env.DB.prepare('SELECT message_id FROM inbox').all()).results).toEqual([
    { message_id: 'gmail-message' },
  ])
  expect(await operate({ action: 'increase_reads', expectedRevision: 1, maxMessages: 2, consent: true })).toEqual({
    ok: true,
  })
  expect(await sync(ids.connection, 'catchUp')).toEqual({ ok: true })
  expect((await env.DB.prepare('SELECT message_id FROM inbox ORDER BY message_id').all()).results).toEqual([
    { message_id: 'gmail-message' },
    { message_id: 'second-message' },
  ])
  expect(p.mock.mock.calls.filter(([input]) => new URL(String(input)).pathname.endsWith('/messages'))).toHaveLength(1)
  expect(p.sends).toEqual([])
})
it('keeps one durable review when the approved intake cannot retrieve the body', async () => {
  await start()
  const p = betaProviders(),
    original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    if (String(input).includes('format=raw')) throw new DOMException('timed out', 'TimeoutError')
    return original(input, init)
  })
  expect(await sync(ids.connection, 'catchUp')).toEqual({ ok: true })
  expect(await sync(ids.connection, 'catchUp')).toEqual({ ok: true })
  expect((await env.DB.prepare('SELECT status,reason FROM inbox').all()).results).toEqual([
    { status: 'review', reason: 'live_mail_unavailable' },
  ])
  expect(p.mock.mock.calls.filter(([input]) => String(input).includes('format=raw'))).toHaveLength(1)
  expect(p.sends).toEqual([])
})
it.each([{ consent: false }, { days: 31 }, { maxMessages: 2001 }, { maxJevCalls: 2001 }, { maxNotifications: 1501 }])(
  'rejects missing consent or excessive limits: %j',
  async change => {
    expect(await start(change)).toMatchObject({ ok: false })
    expect(await mailboxSettings(local, { tenant_id: ids.tenant, id: ids.connection })).toBeNull()
    expect(jobs).toEqual([])
  },
)
it('requires current confirmed property facts and FAQ before starting', async () => {
  await env.DB.prepare('UPDATE properties SET facts_confirmed=0 WHERE id=?').bind(ids.property).run()
  expect(await start()).toMatchObject({ ok: false, code: 'beta_property_required' })
})
it('re-checks confirmed property facts, FAQ and the Gmail token before resuming', async () => {
  expect(await start()).toEqual({ ok: true })
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  jobs = []
  await env.DB.prepare('UPDATE properties SET facts_confirmed=0 WHERE id=?').bind(ids.property).run()
  expect(await operate({ action: 'resume', expectedRevision: 2 })).toMatchObject({
    ok: false,
    code: 'beta_property_required',
  })
  await env.DB.prepare('UPDATE properties SET facts_confirmed=1 WHERE id=?').bind(ids.property).run()
  await env.DB.prepare('UPDATE connections SET token_cipher=NULL WHERE id=?').bind(ids.connection).run()
  expect(await operate({ action: 'resume', expectedRevision: 2 })).toMatchObject({
    ok: false,
    code: 'gmail_reconnect_required',
  })
  expect(await mailboxSettings(local, { tenant_id: ids.tenant, id: ids.connection })).toMatchObject({ enabled: 0 })
  expect(jobs).toEqual([])
})
it('re-checks the assisted setup confirmation before resuming', async () => {
  expect(await start()).toEqual({ ok: true })
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  jobs = []
  await env.DB.prepare(
    'INSERT INTO customer_invitations(tenant_id,email_hash,email_cipher,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?)',
  )
    .bind(
      ids.tenant,
      await hash('friend@example.test'),
      await seal(local, 'unused', 'friend@example.test'),
      ids.user,
      Date.now() + 100000,
      Date.now(),
    )
    .run()
  expect(await operate({ action: 'resume', expectedRevision: 2 })).toMatchObject({
    ok: false,
    code: 'setup_confirmation_required',
  })
  expect(jobs).toEqual([])
})
it('serializes competing starts; pause/resume and eviction keep the same budget', async () => {
  const results = await Promise.all([start(), start()])
  expect(results.filter(r => r.ok)).toHaveLength(1)
  const c = await connection(local, ids.connection),
    scope = (await runtimeScope(local, c))!,
    key = await liveScopeKey(scope)
  expect(await reserveLive(local, scope, 'reads')).toBe(true)
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  const p = mockProviders()
  for (const kind of ['sync', 'catchUp', 'maintain'] as const)
    expect(await sync(ids.connection, kind)).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  await evictDurableObject(env.MAILBOX.getByName(ids.connection))
  expect(await operate({ action: 'resume', expectedRevision: 2 })).toEqual({ ok: true })
  const resumed = (await runtimeScope(local, c))!
  expect(await liveScopeKey(resumed)).toBe(key)
  expect(
    await env.DB.prepare("SELECT value FROM live_review_budgets WHERE scope_hash=? AND metric='reads'")
      .bind(key)
      .first('value'),
  ).toBe(1)
})
it('extends a legacy run while preserving all budgets, pause state and durable history identity', async () => {
  expect(await start({ days: 7 })).toEqual({ ok: true })
  // A row created by the old Worker has no original end yet.
  await env.DB.prepare('UPDATE mailbox_settings SET budget_ends_at=NULL').run()
  const c = await connection(local, ids.connection),
    before = (await runtimeScope(local, c))!,
    key = await liveScopeKey(before)
  for (const metric of ['reads', 'jev', 'line'] as const) expect(await reserveLive(local, before, metric)).toBe(true)
  await runInDurableObject(env.MAILBOX.getByName(c.id), async (_obj, state) => {
    await state.storage.put('live:' + key + ':history', 'stable-checkpoint')
  })
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  const p = mockProviders()
  jobs = []
  expect(await operate({ action: 'extend', expectedRevision: 2, days: 14, consent: true })).toEqual({ ok: true })
  const after = (await runtimeScope(local, c))!
  expect(after.before - before.before).toBe(14 * 86400)
  expect(after.after).toBe(before.after)
  expect(after.beta).toEqual({ ...before.beta, paused: true })
  expect(await liveScopeKey(after)).toBe(key)
  expect(
    (
      await env.DB.prepare('SELECT metric,value FROM live_review_budgets WHERE scope_hash=? ORDER BY metric')
        .bind(key)
        .all()
    ).results,
  ).toEqual([
    { metric: 'jev', value: 1 },
    { metric: 'line', value: 1 },
    { metric: 'reads', value: 1 },
  ])
  expect(
    await runInDurableObject(env.MAILBOX.getByName(c.id), (_obj, state) =>
      state.storage.get('live:' + key + ':history'),
    ),
  ).toBe('stable-checkpoint')
  expect(await operate({ action: 'extend', expectedRevision: 2, days: 1, consent: true })).toMatchObject({
    ok: false,
    code: 'version_conflict',
  })
  expect(await operate({ action: 'extend', expectedRevision: 3, days: 10, consent: true })).toMatchObject({
    ok: false,
    code: 'beta_extension_limit',
  })
  expect(await operate({ action: 'extend', expectedRevision: 3, days: 1, consent: false })).toMatchObject({ ok: false })
  expect(p.requests).toEqual([])
  expect(jobs).toEqual([])
})
it('rejects extension after expiry and without current property readiness or owner permission', async () => {
  await start({ days: 7 })
  const body = { action: 'extend', expectedRevision: 1, days: 14, consent: true }
  expect((await api('/api/beta/mailboxes/' + ids.connection, 'POST', body, true)).status).toBe(403)
  expect((await api('/api/beta/mailboxes/' + ids.connection, 'POST', body, false, false)).status).toBe(403)
  await env.DB.prepare('UPDATE properties SET facts_confirmed=0').run()
  expect(await operate(body)).toMatchObject({ ok: false, code: 'beta_property_required' })
  await env.DB.prepare('UPDATE properties SET facts_confirmed=1').run()
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=unixepoch()-1').run()
  expect(await operate(body)).toMatchObject({ ok: false, code: 'beta_period_expired' })
})
it('requires owner, CSRF, correct tenant and active session for changes', async () => {
  expect((await api('/api/beta/mailboxes', 'GET', undefined, true)).status).toBe(403)
  expect(
    (await api('/api/beta/mailboxes/' + ids.connection, 'POST', { action: 'pause', expectedRevision: 0 }, false, false))
      .status,
  ).toBe(403)
  expect(await operate({ action: 'pause', expectedRevision: 0 }, { ...auth, tenantId: ids.other })).toMatchObject({
    ok: false,
    code: 'session_expired',
  })
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(auth.sessionHash).run()
  expect(await start()).toMatchObject({ ok: false, code: 'session_expired' })
})
it.each(['pair', 'confirm_pair', 'unlink'])('directs the former %s action to organization settings', async action => {
  expect(await operate({ action, expectedRevision: 0 })).toEqual({
    ok: false,
    status: 409,
    code: 'notification_use_recipient_settings',
  })
  expect(await mailboxSettings(local, { tenant_id: ids.tenant, id: ids.connection })).toBeNull()
  expect(jobs).toEqual([])
})
it('ignores a signed pairing message on the old webhook even if its stored code has not expired', async () => {
  const p = mockProviders()
  const code = 'A'.repeat(43)
  await env.DB.prepare(
    'INSERT INTO mailbox_settings(tenant_id,connection_id,pair_code_hash,pair_expires_at) VALUES(?,?,?,?)',
  )
    .bind(ids.tenant, ids.connection, await hash(code), Date.now() + 600000)
    .run()
  expect((await webhook(code, {}, true)).status).toBe(401)
  expect((await webhook(code)).status).toBe(200)
  expect(await mailboxSettings(local, { tenant_id: ids.tenant, id: ids.connection })).toMatchObject({
    candidate_cipher: null,
    line_cipher: null,
  })
  expect(p.requests).toEqual([])
})
it('does not expose recipient IDs, codes or ciphers in owner status', async () => {
  await seedRoutedLine(local)
  const response = await api('/api/beta/mailboxes'),
    text = await response.text()
  expect(response.status).toBe(200)
  expect(text).toContain('"lineLinked":true')
  expect(text).not.toMatch(/candidate_cipher|line_cipher|pair_code_hash/)
  expect(text).not.toContain(userId)
})
it('starts intake without a mailbox LINE limit and keeps LINE disabled by its service flag', async () => {
  await seedRoutedLine(local)
  expect(await start({ maxNotifications: undefined })).toEqual({ ok: true })
  const p = betaProviders()
  expect(await sync()).toEqual({ ok: true })
  const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  expect(item.status).toBe('draft_only')
  expect(await open(local, inboxAad(item), item.content_cipher!)).toMatchObject({
    draft: 'Wi-Fi: Guest / private-password',
  })
  expect(p.line).toEqual([])
  expect(p.sends).toEqual([])
  expect(await sync()).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first('n')).toBe(1)
})
it('uses the organization recipient and cancels a pending inquiry when intake pauses', async () => {
  await start()
  local.LINE_NOTIFICATIONS_ENABLED = 'true'
  await seedRoutedLine(local)
  const p = betaProviders({ lineStatus: 503 })
  expect(await sync()).toEqual({ ok: true })
  await dispatchRoutedLine(local)
  expect(p.line).toHaveLength(1)
  expect(JSON.parse(p.line[0].body).to).toBe(lineUser)
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  await env.DB.prepare("UPDATE notification_batches SET next_attempt_at=0 WHERE channel='line'").run()
  await dispatchRoutedLine(local)
  expect(p.line).toHaveLength(1)
  expect(
    await env.DB.prepare("SELECT state,payload_cipher FROM notification_batches WHERE channel='line'").first(),
  ).toEqual({
    state: 'cancelled',
    payload_cipher: null,
  })
  expect((await liveReviewStatus(local, ids.tenant)).active).toBe(false)
  expect(await sync(ids.connection, 'maintain')).toEqual({ ok: true })
  expect(p.line).toHaveLength(1)
  expect(p.sends).toEqual([])
})
it('schedules only opted-in beta mailboxes, never an unrelated connection', async () => {
  await start()
  jobs = []
  await maintenance(local)
  expect(jobs).toEqual([{ connectionId: ids.connection, kind: 'catchup' }])
  await operate({ action: 'pause', expectedRevision: 1 })
  jobs = []
  await maintenance(local)
  expect(jobs).toEqual([])
})
it('never uses the standard unrestricted path when the beta period expires', async () => {
  await start()
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=unixepoch()-1').run()
  const p = mockProviders()
  for (const kind of ['sync', 'catchUp', 'maintain'] as const)
    expect(await sync(ids.connection, kind)).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  expect(await operate({ action: 'resume', expectedRevision: 1 })).toMatchObject({
    ok: false,
    code: 'beta_period_expired',
  })
})
it('compares only bounded metadata IDs, queues catchup for candidates and never changes the history cursor', async () => {
  await start()
  const p = mockProviders()
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).checkCoverage(auth, ids.connection),
  )
  expect(result).toMatchObject({
    ok: true,
    coverage: { listed: 1, saved: 0, unrecordedCandidates: 1, truncated: false },
  })
  expect(p.requests.some(r => r.url.includes('format=raw') || r.url.includes('typesafe'))).toBe(false)
  expect(p.sends).toEqual([])
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) => state.storage.get('history')),
  ).toBe('100')
  expect(jobs).toEqual([
    { connectionId: ids.connection, kind: 'catchup' },
    { connectionId: ids.connection, kind: 'catchup' },
  ])
  await operate({ action: 'pause', expectedRevision: 1 })
  const count = p.requests.length
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).checkCoverage(auth, ids.connection),
    ),
  ).toMatchObject({ ok: false, code: 'beta_period_expired' })
  expect(p.requests).toHaveLength(count)
})
it('compares a full sample of 100 message IDs within the D1 parameter budget', async () => {
  await start()
  await seedInbox('review', ids.item, 'gmail-99')
  const p = mockProviders(),
    original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url)
    if (!url.pathname.endsWith('/messages')) return original(input, init)
    const page = Number(url.searchParams.get('pageToken') ?? 0)
    return Response.json({
      messages: Array.from({ length: 20 }, (_, i) => ({ id: 'gmail-' + (page * 20 + i), threadId: 'thread' })),
      nextPageToken: String(page + 1),
    })
  })
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).checkCoverage(auth, ids.connection),
  )
  expect(result).toMatchObject({
    ok: true,
    coverage: { listed: 100, saved: 1, ignored: 0, unrecordedCandidates: 99, truncated: true },
  })
})
it('isolates settings, LINE recipients and run budgets across two real tenant rows', async () => {
  await seedRoutedLine(local)
  await start()
  const second = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    otherSession = await hash('second-session-0000000000000000000000000000')
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions(token_hash,user_id,tenant_id,csrf,expires_at) VALUES(?,?,?,?,?)').bind(
      otherSession,
      ids.viewer,
      ids.other,
      'csrf-other',
      Date.now() + 86400000,
    ),
    env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,created_at) VALUES(?,?,?,?,?,?,'active',?)",
    ).bind(
      second,
      ids.other,
      'second-sub',
      await hash('second@example.test'),
      await seal(local, `email:${ids.other}:${second}`, 'second@example.test'),
      await seal(local, `token:${ids.other}:${second}`, { refresh_token: 'second-refresh' }),
      Date.now(),
    ),
    env.DB.prepare(
      "UPDATE properties SET mode='draft_only',external_listing_id='456',facts_confirmed=1,facts_revision=1,faq_revision=1 WHERE id=?",
    ).bind(ids.foreignProperty),
    env.DB.prepare(
      'INSERT INTO property_versions(tenant_id,property_id,revision,facts_cipher,approved_by,created_at) VALUES(?,?,1,?,?,?)',
    ).bind(
      ids.other,
      ids.foreignProperty,
      await seal(local, `facts:${ids.other}:${ids.foreignProperty}:1`, {
        wifi_ssid: 'Other',
        wifi_password: 'other-secret',
      }),
      ids.viewer,
      Date.now(),
    ),
    env.DB.prepare(
      "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,'other_wifi','en','wifi','[\"Wi-Fi?\"]','Wi-Fi: {{wifi_ssid}}',0,?,?)",
    ).bind(ids.other, ids.foreignProperty, ids.viewer, Date.now()),
  ])
  const otherAuth: Auth = {
    tenantId: ids.other,
    userId: ids.viewer,
    sessionHash: otherSession,
    csrf: 'csrf-other',
    role: 'owner',
  }
  expect(
    await operate(
      {
        action: 'start',
        expectedRevision: 0,
        days: 7,
        maxMessages: 10,
        maxJevCalls: 20,
        maxNotifications: 30,
        consent: true,
      },
      otherAuth,
      second,
    ),
  ).toEqual({ ok: true })
  expect(await operate({ action: 'pause', expectedRevision: 3 }, otherAuth, ids.connection)).toMatchObject({
    ok: false,
    code: 'connection_not_found',
  })
  const c = await connection(local, ids.connection),
    other = await connection(local, second),
    firstScope = (await runtimeScope(local, c))!,
    otherScope = (await runtimeScope(local, other))!
  local.LINE_NOTIFICATIONS_ENABLED = 'true'
  expect((await betaMailboxStatus(local, c)).lineLinked).toBe(true)
  expect((await betaMailboxStatus(local, other)).lineLinked).toBe(false)
  expect(await liveScopeKey(firstScope)).not.toBe(await liveScopeKey(otherScope))
  await reserveLive(local, firstScope, 'reads')
  expect((await liveReviewStatus(local, ids.other)).usage.reads).toBe(0)
  const response = await worker.fetch(
      new Request('https://app.example.test/api/beta/mailboxes', {
        headers: { cookie: '__Host-managed_session=second-session-0000000000000000000000000000' },
      }),
      local,
    ),
    rows = (await response.json()) as { connectionId: string }[]
  expect(rows.map(r => r.connectionId)).toEqual([second])
  expect(JSON.stringify(rows)).not.toContain(ids.connection)
})

// A signed webhook carrying a card's "対応済みにする" postback.
async function postback(data: string, from = userId, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({
    events: [
      {
        type: 'postback',
        timestamp: Date.now(),
        replyToken: 'synthetic-reply-token',
        source: { type: 'user', userId: from },
        postback: { data },
        ...extra,
      },
    ],
  })
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(local.LINE_CHANNEL_SECRET!),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = btoa(
    String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))),
  )
  return worker.fetch(
    new Request('https://app.example.test/webhooks/line', {
      method: 'POST',
      headers: { 'x-line-signature': signature },
      body,
    }),
    local,
  )
}
function lineReplies() {
  const replies: { token: string; text: string }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url !== 'https://api.line.me/v2/bot/message/reply') throw Error('unexpected_external_request')
      expect(request.headers.get('authorization')).toBe('Bearer synthetic-line')
      const body = (await request.json()) as { replyToken: string; messages: { type: string; text: string }[] }
      replies.push({ token: body.replyToken, text: body.messages[0].text })
      return new Response('{}')
    }),
  )
  return replies
}
const status = async () =>
  env.DB.prepare('SELECT status,reason FROM inbox WHERE id=?')
    .bind(ids.item)
    .first<{ status: string; reason: string }>()
it("closes an inquiry from the linked recipient's card button, audits it and answers with a free reply", async () => {
  await seedLegacyRecipient()
  await seedInbox('draft_only')
  const replies = lineReplies()
  expect((await postback('handled:v1:' + ids.item)).status).toBe(200)
  expect(await status()).toEqual({ status: 'closed', reason: 'human_marked_handled' })
  expect(
    await env.DB.prepare("SELECT actor_id,result FROM audit_events WHERE event='inbox_handled' AND inbox_id=?")
      .bind(ids.item)
      .all()
      .then(r => r.results),
  ).toEqual([{ actor_id: 'line:recipient', result: 'closed' }])
  expect(
    await env.DB.prepare('SELECT handled_at IS NOT NULL AS handled FROM inbox_metrics WHERE inbox_id=?')
      .bind(ids.item)
      .first(),
  ).toEqual({ handled: 1 })
  // A repeated tap (or LINE's redelivery) changes nothing and says so.
  expect((await postback('handled:v1:' + ids.item)).status).toBe(200)
  expect(replies.map(r => r.text)).toEqual([
    '対応済みにしました。未対応の一覧から外し、再通知も止めます。',
    'この問い合わせはすでに対応済みです。',
  ])
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='inbox_handled'").first()).toEqual({
    n: 1,
  })
})
it('ignores a handled postback from another LINE user, a forged payload or a stale tap', async () => {
  await seedLegacyRecipient()
  await seedInbox('draft_only')
  const replies = lineReplies()
  // Another LINE user, even one who knows the inquiry id.
  expect((await postback('handled:v1:' + ids.item, 'U' + 'c'.repeat(32))).status).toBe(200)
  // Other shapes of data, including an attempt to send.
  for (const data of ['send:v1:' + ids.item, 'handled:v1:' + ids.item + '&send=1', 'handled:v1:not-an-id'])
    expect((await postback(data)).status).toBe(200)
  // An event older than ten minutes.
  expect((await postback('handled:v1:' + ids.item, userId, { timestamp: Date.now() - 11 * 60000 })).status).toBe(200)
  expect(await status()).toEqual({ status: 'draft_only', reason: 'test' })
  expect(replies).toEqual([])
})
it('rejects an unsigned handled postback before reading it', async () => {
  await seedLegacyRecipient()
  await seedInbox('draft_only')
  const body = JSON.stringify({
    events: [
      {
        type: 'postback',
        timestamp: Date.now(),
        source: { type: 'user', userId },
        postback: { data: 'handled:v1:' + ids.item },
      },
    ],
  })
  const r = await worker.fetch(
    new Request('https://app.example.test/webhooks/line', {
      method: 'POST',
      headers: { 'x-line-signature': 'x'.repeat(43) + '=' },
      body,
    }),
    local,
  )
  expect(r.status).toBe(401)
  expect(await status()).toEqual({ status: 'draft_only', reason: 'test' })
})
it('stops honouring a card after the LINE recipient is unlinked', async () => {
  await seedLegacyRecipient()
  await seedInbox('draft_only')
  await env.DB.prepare(
    'UPDATE mailbox_settings SET line_cipher=NULL,line_hash=NULL WHERE tenant_id=? AND connection_id=?',
  )
    .bind(ids.tenant, ids.connection)
    .run()
  lineReplies()
  expect((await postback('handled:v1:' + ids.item)).status).toBe(200)
  expect(await status()).toEqual({ status: 'draft_only', reason: 'test' })
})
