import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  seed,
  seedInbox,
  ids,
  betaEnv,
  lineProviders,
  seedRoutedLine,
  dispatchRoutedLine,
  type Classification,
} from './fixtures'
import { MailboxCoordinator } from '../src/managed/mailbox'
import {
  flushLineReports,
  lineReportAttemptStatements,
  inquiryLineReportStatements,
} from '../src/managed/line-delivery-reports'
import { flushTenantNotifications } from '../src/managed/notification-delivery'
import { inbox } from '../src/managed/db'
import { open } from '../src/managed/crypto'
import { maintenance } from '../src/managed/index'
import type { Auth, ManagedEnv } from '../src/managed/types'
let local: ManagedEnv, now: number, auth: Auth
const mail = vi.fn(async (_message: unknown) => ({ messageId: 'synthetic-mail-id' }))
beforeEach(async () => {
  now = Date.parse('2026-10-29T05:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  auth = await seed('draft_only')
  mail.mockReset().mockResolvedValue({ messageId: 'synthetic-mail-id' })
  local = {
    ...(await betaEnv()),
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    LINE_AUDIT_EMAIL: 'owner@example.test',
    NOTIFICATION_EMAIL: { send: mail },
    NOTIFICATION_EMAIL_FROM: 'notify@verified.example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify(['owner@example.test']),
  }
  await seedRoutedLine(local)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
const sync = () =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
async function ingest(options: { body?: string; lineStatus?: number; classification?: Classification } = {}) {
  const p = lineProviders(options)
  expect(await sync()).toEqual({ ok: true })
  await dispatchRoutedLine(local)
  return { p }
}
const rows = () =>
  env.DB.prepare('SELECT * FROM line_delivery_reports ORDER BY source_kind').all<{
    id: string
    tenant_id: string
    state: string
    source_kind: string
    payload_cipher: string
    mail_state: string
    revision: number
  }>()
it('persists exact LINE content before provider I/O without emailing a success report', async () => {
  const p = lineProviders()
  const original = p.mock.getMockImplementation()!
  p.mock.mockImplementation(async (input, init) => {
    if (new URL(new Request(input, init).url).pathname === '/v2/bot/message/push') {
      const recorded = await env.DB.prepare(
        "SELECT payload_cipher FROM line_delivery_reports WHERE source_kind='routed'",
      ).first<{ payload_cipher: string }>()
      expect(recorded?.payload_cipher).toBeTruthy()
    }
    return original(input, init)
  })
  expect(await sync()).toEqual({ ok: true })
  await dispatchRoutedLine(local)
  const delivery = (await rows()).results.find(r => r.source_kind === 'routed')!
  expect(delivery.state).toBe('accepted')
  const snapshot = (await open(local, `line-report:${ids.tenant}:${delivery.id}`, delivery.payload_cipher)) as {
    guests: { original: string }[]
    messages: unknown[]
  }
  expect(snapshot.messages).toEqual(JSON.parse(p.line[0].body).messages)
  expect(snapshot.guests[0].original).toContain('Wi-Fi')
  expect(delivery.payload_cipher).not.toContain('Wi-Fi')
  await flushLineReports(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
  expect((await rows()).results.find(r => r.source_kind === 'routed')?.mail_state).toBe('cancelled')
  expect(p.sends).toEqual([])
})

it('does not send LINE when its durable snapshot cannot be written', async () => {
  await env.DB.prepare(
    "CREATE TRIGGER reject_line_snapshot BEFORE INSERT ON line_delivery_reports WHEN NEW.source_kind='routed' BEGIN SELECT RAISE(ABORT,'synthetic snapshot failure'); END",
  ).run()
  const p = lineProviders()
  expect(await sync()).toEqual({ ok: true })
  await expect(dispatchRoutedLine(local)).rejects.toThrow('synthetic snapshot failure')
  expect(p.line).toEqual([])
  expect((await rows()).results.filter(r => r.source_kind === 'routed')).toEqual([])
})
it('reports a reply-needed inquiry when no LINE route exists, even while intake is later stopped', async () => {
  local.LINE_NOTIFICATIONS_ENABLED = 'false'
  const { p } = await ingest({ body: 'Can you tell us the Wi-Fi password?' })
  expect(p.line).toEqual([])
  await env.DB.prepare('UPDATE mailbox_settings SET enabled=0').run()
  now += 181000
  await flushTenantNotifications(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({
    subject: expect.stringContaining('LINEを送れませんでした'),
    text: expect.stringContaining('/?inbox='),
  })
  expect((mail.mock.calls[0][0] as { text: string }).text).not.toContain('Can you tell us the Wi-Fi password?')
})

it('does not report an overdue inquiry while its organization LINE delivery is queued', async () => {
  const p = lineProviders()
  expect(await sync()).toEqual({ ok: true })
  now += 181000
  expect(await flushLineReports(local, ids.tenant)).toBe(now + 60000)
  expect((await rows()).results).toMatchObject([{ state: 'waiting', mail_state: 'pending' }])
  expect(mail).not.toHaveBeenCalled()
  await dispatchRoutedLine(local)
  expect(p.line).toHaveLength(1)
  expect((await rows()).results.find(r => r.source_kind === 'inquiry')).toMatchObject({
    state: 'covered',
    mail_state: 'cancelled',
  })
  expect(mail).not.toHaveBeenCalled()
})

it('recognizes a historic accepted LINE row after retiring its sender', async () => {
  await env.DB.prepare('DELETE FROM notification_settings WHERE tenant_id=?').bind(ids.tenant).run()
  local.LINE_QUESTIONS_ONLY_ENABLED = 'false'
  const content = await seedInbox('review')
  const item = await inbox(local, ids.tenant, ids.item)
  await env.DB.batch(await inquiryLineReportStatements(local, item, content))
  await env.DB.prepare(
    `INSERT INTO line_outbox(id,tenant_id,connection_id,inbox_id,scope_hash,route_hash,source_hash,payload_cipher,created_at,expires_at)
     VALUES(?,?,?,?,'scope','route','source','queued',?,?)`,
  )
    .bind('legacy-pending', ids.tenant, ids.connection, ids.item, now, now + 600000)
    .run()

  now += 181000
  await env.DB.prepare("UPDATE line_outbox SET state='accepted',payload_cipher=NULL WHERE id='legacy-pending'").run()
  await flushLineReports(local, ids.tenant)
  expect((await rows()).results).toMatchObject([{ state: 'covered', mail_state: 'cancelled' }])
  expect(mail).not.toHaveBeenCalled()
})
it('emails uncertain LINE results and later acceptance without changing the LINE retry identity', async () => {
  const { p } = await ingest({ lineStatus: 500 })
  await flushLineReports(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({ subject: expect.stringContaining('送信結果を確認できません') })
  now += 61000
  const retry = lineProviders()
  await dispatchRoutedLine(local)
  expect(retry.line).toHaveLength(1)
  expect(retry.line[0].key).toBe(p.line[0].key)
  expect(retry.line[0].body).toBe(p.line[0].body)
  await flushLineReports(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(2)
  expect(mail.mock.calls[1][0]).toMatchObject({ subject: expect.stringContaining('LINEの受付を確認しました') })
})
it('retries only the report email after an email failure and retains the failed LINE snapshot', async () => {
  mail.mockRejectedValueOnce(Error('synthetic email outage'))
  const { p } = await ingest({ lineStatus: 400 })
  const delivered = (await rows()).results.find(r => r.source_kind === 'routed')!
  expect(delivered).toMatchObject({ state: 'failed', mail_state: 'pending' })
  expect(delivered.payload_cipher).toBeTruthy()
  now += 61000
  await flushLineReports(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(2)
  expect(p.line).toHaveLength(1)
  expect((await rows()).results.find(r => r.source_kind === 'routed')?.mail_state).toBe('sent')
})
it('does not report thank-you or completion messages as delivery failures', async () => {
  const { p } = await ingest({ body: 'Thank you. We have arrived.', classification: { request: 'no_request' } })
  now += 181000
  await flushLineReports(local, ids.tenant)
  expect((await rows()).results).toEqual([])
  expect(p.line).toEqual([])
  expect(mail).not.toHaveBeenCalled()
})
it('will not redirect retained report payloads to a different administrator email', async () => {
  mail.mockRejectedValueOnce(Error('synthetic email outage'))
  await ingest({ lineStatus: 400 })
  mail.mockClear()
  now += 61000
  local.LINE_AUDIT_EMAIL = 'another@example.test'
  local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['another@example.test'])
  await flushLineReports(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
  expect((await rows()).results.find(r => r.source_kind === 'routed')?.mail_state).toBe('pending')
})
it('refuses to copy another tenant inquiry into a LINE report', async () => {
  await ingest()
  const row = await env.DB.prepare('SELECT id FROM inbox').first<{ id: string }>()
  await expect(
    lineReportAttemptStatements(local, '00000000-0000-4000-8000-000000000000', 'routed', 'synthetic', [row!.id], []),
  ).rejects.toThrow()
})

it('reports a definitive LINE rejection and retains the exact attempted payload', async () => {
  const { p } = await ingest({ lineStatus: 400 })
  await flushLineReports(local, ids.tenant)
  expect(mail.mock.calls[0][0]).toMatchObject({
    subject: expect.stringContaining('LINEを送れませんでした'),
    text: expect.stringContaining('/?inbox='),
  })
  const row = (await rows()).results.find(r => r.source_kind === 'routed')!
  expect(row.state).toBe('failed')
  const saved = (await open(local, `line-report:${ids.tenant}:${row.id}`, row.payload_cipher)) as {
    messages: unknown[]
  }
  expect(saved.messages).toEqual(JSON.parse(p.line[0].body).messages)
})
it('preserves a pre-send log across a crash after LINE acceptance and recovers using the same retry key', async () => {
  await env.DB.prepare(
    "CREATE TRIGGER reject_line_result BEFORE UPDATE ON line_delivery_reports WHEN NEW.source_kind='routed' AND NEW.state='accepted' BEGIN SELECT RAISE(ABORT,'synthetic result failure'); END",
  ).run()
  const p = lineProviders()
  expect(await sync()).toEqual({ ok: true })
  await expect(dispatchRoutedLine(local)).rejects.toThrow('synthetic result failure')
  expect(p.line).toHaveLength(1)
  expect((await rows()).results.find(r => r.source_kind === 'routed')?.state).toBe('attempted')
  now += 181000
  await flushLineReports(local, ids.tenant)
  expect(mail.mock.calls[0][0]).toMatchObject({ subject: expect.stringContaining('送信結果を確認できません') })
  await env.DB.prepare('DROP TRIGGER reject_line_result').run()
  const retry = lineProviders({ lineStatus: 409, accepted: true })
  await dispatchRoutedLine(local)
  expect(retry.line[0].key).toBe(p.line[0].key)
  expect(retry.line[0].body).toBe(p.line[0].body)
  await flushLineReports(local, ids.tenant)
  expect(mail.mock.calls[1][0]).toMatchObject({ subject: expect.stringContaining('LINEの受付を確認しました') })
})
it('erases retained report content when its source mailbox is disconnected', async () => {
  await ingest()
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
    new MailboxCoordinator(state, local).disconnect(auth, ids.connection),
  )
  const logs = (await rows()).results
  expect(logs.length).toBeGreaterThan(0)
  expect(logs.every(r => r.payload_cipher === null && r.mail_state === 'cancelled')).toBe(true)
  await flushLineReports(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
})
it('expires encrypted message content after 30 days and metadata after 180 days', async () => {
  await ingest()
  now += 31 * 86400000
  await maintenance(local)
  const logs = (await rows()).results
  expect(logs.length).toBeGreaterThan(0)
  expect(logs.find(r => r.source_kind === 'routed')?.state).toBe('accepted')
  expect(logs.every(r => r.payload_cipher === null)).toBe(true)
  now += 150 * 86400000
  await maintenance(local)
  expect((await rows()).results).toEqual([])
})

it('does not disclose guest content after the report recipient loses tenant access', async () => {
  mail.mockRejectedValueOnce(Error('synthetic email outage'))
  await ingest({ lineStatus: 400 })
  mail.mockClear()
  now += 61000
  await env.DB.prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?').bind(ids.tenant, ids.user).run()
  await flushLineReports(local, ids.tenant)
  expect(mail).not.toHaveBeenCalled()
  expect((await rows()).results.find(r => r.source_kind === 'routed')?.mail_state).toBe('cancelled')
  expect(await env.DB.prepare("SELECT result FROM audit_events WHERE event='line_report_email'").first()).toEqual({
    result: 'recipient_not_authorized',
  })
})

it('does not promise LINE or report a delivery failure when request intent is unconfirmed', async () => {
  const content = await seedInbox('review', ids.item, 'uncertain-submission', now)
  const item = (await import('../src/managed/db')).inbox
  const row = await item(local, ids.tenant, ids.item)
  row.reason = 'semantic_language_unsupported'
  expect((await inquiryLineReportStatements(local, row, content)).length).toBe(0)
  expect(mail).not.toHaveBeenCalled()
})

it('persists translation failure diagnostics without provider text or changing the stored cache shape', async () => {
  local = {
    ...local,
    AI: {
      run: vi.fn(async () => {
        throw Error('private-provider-body')
      }),
    } as unknown as ManagedEnv['AI'],
  }
  await ingest()
  const result = await env.DB.prepare(
    "SELECT result,decision_json FROM audit_events WHERE event='line_language_result'",
  ).first<{ result: string; decision_json: string }>()
  expect(result?.result).toBe('failed')
  expect(JSON.parse(result!.decision_json)).toMatchObject({ stage: 'translate', reason: 'provider_error', calls: 2 })
  expect(result!.decision_json).not.toContain('private-provider-body')
  const row = await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>()
  const stored = (await open(local, (await import('../src/managed/crypto')).inboxAad(row!), row!.content_cipher!)) as {
    lineLanguage: unknown
  }
  expect(stored.lineLanguage).toMatchObject({ status: 'failed' })
  expect(stored.lineLanguage).not.toHaveProperty('failure')
})
