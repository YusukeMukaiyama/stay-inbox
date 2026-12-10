import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import {
  cfg,
  ids,
  seed,
  seedInbox,
  req,
  betaEnv,
  lineProviders,
  seedRoutedLine,
  dispatchRoutedLine,
  intakeScope,
  updateIntake,
} from './fixtures'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { reserveLive } from '../src/managed/live-review'
import type { ManagedEnv } from '../src/managed/types'
import { notificationMonth } from '../src/managed/notification-settings'
import { liveReviewStatus } from '../src/managed/live-status'
import type { ReadinessDto, StatusDto } from '../src/managed/ui-contracts'

beforeEach(() => seed('draft_only'))
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
const status = async (local: ManagedEnv = cfg) => {
  const r = await worker.fetch(
    new Request('https://app.example.test/api/readiness', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
  expect(r.status).toBe(200)
  return r.json() as Promise<ReadinessDto>
}
it('names the missing property mapping and setup progress without reading secrets or creating effects', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw Error('network_forbidden')
    }),
  )
  const s = await status()
  expect(s.counts).toEqual({ properties: 1, mapped: 0, factsConfirmed: 1, withFaq: 1, configured: 0 })
  expect(s.steps.find(s => s.id === 'matching')).toMatchObject({ status: 'action_required', view: 'properties' })
  expect(s.canPrepareDrafts).toBe(false)
  expect(JSON.stringify(s)).not.toMatch(/Foreign|password|@|cipher|refresh|token/)
  expect(fetch).not.toHaveBeenCalled()
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first('n')).toBe(0)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_outbox').first('n')).toBe(0)
})
it('distinguishes an expired intake period from completed initial setup', async () => {
  const now = Math.floor(Date.now() / 1000),
    local = await betaEnv({ after: now - 90, before: now - 30 })
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  // Watch renewal intentionally stops outside the window. It must not make the
  // owner repeat Gmail authorization when the stored connection is still active.
  await env.DB.prepare('UPDATE connections SET watch_renewed_at=1').run()
  const s = await status(local)
  expect(
    s.steps
      .filter(s => ['gmail', 'property', 'matching', 'facts', 'faq'].includes(s.id))
      .every(s => s.status === 'ready'),
  ).toBe(true)
  expect(s.steps.find(s => s.id === 'intake')).toMatchObject({
    status: 'stopped',
    detail: expect.stringContaining('期間は終了'),
  })
  expect(s.canPrepareDrafts).toBe(false)
  expect(s.canNotifyLine).toBe(false)
  expect(s.steps.find(s => s.id === 'gmail')?.detail).toContain('期間外のため新着監視は停止')
})
it('keeps LINE stopped while approved new-mail intake is active', async () => {
  const local = { ...(await betaEnv()), LINE_NOTIFICATIONS_ENABLED: 'false' }
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  const s = await status(local)
  expect(s.canPrepareDrafts).toBe(true)
  expect(s.canNotifyLine).toBe(false)
  expect(s.steps.find(s => s.id === 'line')?.detail).toContain('LINE通知は停止')
})
it('reports exhausted reads and revoked Gmail as stopping reasons', async () => {
  const local = await betaEnv({ maxMessages: 1 }),
    scope = await intakeScope(local)
  await reserveLive(local, scope, 'reads')
  expect((await status(local)).steps.find(s => s.id === 'intake')?.detail).toContain('本文取得の上限')
  await env.DB.prepare("UPDATE connections SET status='reconnect_required',token_cipher=NULL").run()
  expect((await status(local)).steps.find(s => s.id === 'gmail')?.detail).toContain('接続許可が切れ')
})
it('names a paused or unstarted intake instead of a generic stop', async () => {
  const local = await betaEnv()
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  await updateIntake({ enabled: false })
  expect((await status(local)).steps.find(s => s.id === 'intake')?.detail).toContain('一時停止中')
  await env.DB.prepare('DELETE FROM mailbox_settings').run()
  expect((await status(local)).steps.find(s => s.id === 'intake')?.detail).toContain('まだ開始していません')
})
it('keeps intake and review notifications distinct from an exhausted AI budget', async () => {
  const local = await betaEnv({ maxJevCalls: 1 }),
    scope = await intakeScope(local)
  await seedRoutedLine(local)
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  await reserveLive(local, scope, 'jev')
  const s = await status(local)
  expect(s.canReceiveMail).toBe(true)
  expect(s.canNotifyLine).toBe(true)
  expect(s.canPrepareDrafts).toBe(false)
  expect(s.steps.find(s => s.id === 'judgment')?.detail).toContain('AI判定の上限')
})
it('only shows a LINE quota stop when the official account month is stopped', async () => {
  const local = await betaEnv({ maxNotifications: 1 })
  await seedRoutedLine(local)
  lineProviders()
  await reserveLive(local, await intakeScope(local), 'line')
  const snapshot = async () => {
    const response = await worker.fetch(
      new Request('https://app.example.test/api/status', {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      local,
    )
    expect(response.status).toBe(200)
    return (await response.json()) as StatusDto
  }
  expect((await snapshot()).line).toBe('active')
  expect((await status(local)).canNotifyLine).toBe(true)
  await env.DB.prepare(
    'INSERT INTO notification_months(account_key,month,used,stopped) SELECT account_key,?,180,1 FROM tenant_line_accounts WHERE tenant_id=?',
  )
    .bind(notificationMonth(), ids.tenant)
    .run()
  expect((await snapshot()).line).toBe('limit_reached')
  const stopped = await status(local)
  expect(stopped.canNotifyLine).toBe(false)
  expect(stopped.steps.find(s => s.id === 'line')?.detail).toContain('今月の通知枠に達しています')
})
it('makes a failed LINE notice actionable while the route is enabled', async () => {
  const local = await betaEnv()
  await seedRoutedLine(local)
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  lineProviders({ lineStatus: 400 })
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  await dispatchRoutedLine(local)
  const s = await status(local)
  expect(s.steps.find(s => s.id === 'line')).toMatchObject({
    status: 'action_required',
    detail: expect.stringContaining('送れなかった通知が1件'),
  })
})
it('does not use another healthy connection to conceal an unhealthy scoped mailbox', async () => {
  const local = await betaEnv()
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
  await env.DB.prepare(
    "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,watch_expires_at,watch_renewed_at,created_at) SELECT 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',tenant_id,'other-mail-sub','other-hash',email_cipher,token_cipher,'active',watch_expires_at,watch_renewed_at,created_at FROM connections WHERE id=?",
  )
    .bind(ids.connection)
    .run()
  await env.DB.prepare('UPDATE connections SET watch_expires_at=1 WHERE id=?').bind(ids.connection).run()
  const s = await status(local)
  expect(s.canReceiveMail).toBe(false)
  expect(s.canNotifyLine).toBe(false)
  expect(s.steps.find(s => s.id === 'gmail')?.detail).toContain('新着監視の状態')
})
it('agrees on partial intake when the earlier mailbox is expired and the other still receives LINE', async () => {
  const local = await betaEnv()
  await seedRoutedLine(local)
  lineProviders()
  const other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const now = Math.floor(Date.now() / 1000)
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,watch_expires_at,watch_renewed_at,created_at) SELECT ?,tenant_id,'other-mail-sub','other-hash',email_cipher,token_cipher,'active',watch_expires_at,watch_renewed_at,created_at+1 FROM connections WHERE id=?",
    ).bind(other, ids.connection),
    env.DB.prepare(
      'INSERT INTO mailbox_settings(tenant_id,connection_id,revision,enabled,run_id,started_at,ends_at,max_reads,max_jev,max_line) VALUES(?,?,1,1,?,?,?,30,120,70)',
    ).bind(ids.tenant, other, crypto.randomUUID(), now - 10, now + 3600),
    env.DB.prepare('UPDATE mailbox_settings SET ends_at=? WHERE connection_id=?').bind(now - 5, ids.connection),
  ])
  const snapshot = async () => {
    const response = await worker.fetch(
      new Request(local.APP_ORIGIN + '/api/status', {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      local,
    )
    expect(response.status).toBe(200)
    return (await response.json()) as StatusDto
  }
  const partial = {
    intake: 'partial',
    line: 'active',
    endsAt: (now + 3600) * 1000,
    mailboxCounts: { active: 1, total: 2 },
  }
  expect(await snapshot()).toMatchObject(partial)
  expect(await status(local)).toMatchObject({ canReceiveMail: true, canNotifyLine: true })
  expect((await status(local)).steps.find(s => s.id === 'intake')?.detail).toContain('一部停止')
  await env.DB.prepare('UPDATE connections SET created_at=0 WHERE id=?').bind(other).run()
  expect(await snapshot()).toMatchObject(partial)
  await env.DB.prepare('UPDATE connections SET watch_expires_at=1 WHERE id=?').bind(other).run()
  expect(await snapshot()).toMatchObject({ intake: 'watch_stalled', gmail: 'stalled', line: 'stopped' })
  expect(await status(local)).toMatchObject({ canReceiveMail: false, canNotifyLine: false })
})

it('counts email separately from LINE and distinguishes an unattempted LINE cancellation', async () => {
  const local = await betaEnv()
  await seedRoutedLine(local)
  await seedInbox('review')
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO notification_events(id,tenant_id,source_hash,not_before,urgent,created_at,expires_at) VALUES(?,?,'source',?,0,?,?)",
    ).bind(ids.item, ids.tenant, now, now, now + 60000),
    ...['email-1', 'email-2', 'email-3', 'cancelled', 'ready'].flatMap((batch, index) => {
      const channel = index < 3 ? 'email' : 'line'
      const state = index < 3 ? 'accepted' : index === 3 ? 'cancelled' : 'pending'
      return [
        env.DB.prepare(
          'INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled) VALUES(?,?,?,?,?)',
        ).bind(batch, ids.tenant, 'unused', +(channel === 'email'), +(channel === 'line')),
        env.DB.prepare(
          'INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,route_hash,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',
        ).bind(batch, ids.tenant, batch, channel, batch, state, now, now + 60000),
        env.DB.prepare('INSERT INTO notification_deliveries(event_id,recipient_id,batch_id) VALUES(?,?,?)').bind(
          ids.item,
          batch,
          batch,
        ),
      ]
    }),
  ])
  await env.DB.prepare("UPDATE notification_batches SET line_fallback=1 WHERE id='email-2'").run()
  const delivery = await liveReviewStatus(local, ids.tenant)
  expect(delivery.notifications).toEqual({ accepted: 0, failed: 0, pending: 1 })
  expect(delivery.emailNotifications).toEqual({ accepted: 3, failed: 0, pending: 0 })
  expect(delivery.lineFallbackToEmail).toBe(1)
  expect(delivery.lineCancelledBeforeAttempt).toBe(1)
})

it('detects missing current FAQ/fact versions and does not count another tenant', async () => {
  await env.DB.prepare('DELETE FROM property_versions WHERE property_id=?').bind(ids.property).run()
  await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
  const s = await status()
  expect(s.counts).toMatchObject({ properties: 1, factsConfirmed: 0, withFaq: 0, configured: 0 })
})
it('requires an owner and authentication', async () => {
  expect((await req('/api/readiness', 'GET', undefined, true)).status).toBe(403)
  expect((await worker.fetch(new Request('https://app.example.test/api/readiness'), cfg)).status).toBe(401)
})
