import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { maintenance } from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import {
  autoRenewBetaMailbox,
  autoRenewalNotice,
  intakeEndingNotice,
  runtimeScope,
  type MailboxSettings,
} from '../src/managed/beta-mailbox'
import { liveScopeKey, reserveLive } from '../src/managed/live-review'
import { initialNotificationSettings } from '../src/managed/notification-settings'
import { connection } from '../src/managed/db'
import { hash } from '../src/managed/crypto'
import { cfg, ids, seed, seedInbox, mockProviders } from './fixtures'
import type { Auth, ManagedEnv } from '../src/managed/types'

// Operator-enabled continuation of the intake window (BETA_AUTO_EXTEND_ENABLED). Notices to
// the operator are covered in notification-routing.test.ts; this file covers the window itself.
let local: ManagedEnv, auth: Auth, jobs: unknown[]
beforeEach(async () => {
  auth = await seed('draft_only')
  jobs = []
  local = {
    ...cfg,
    BETA_ENABLED: 'true',
    BETA_AUTO_EXTEND_ENABLED: 'true',
    SEMANTIC_FAQ_ENABLED: 'true',
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(await Promise.all(['owner@example.test', 'host@example.test'].map(hash))),
    DELIVERY_MODE: 'draft_only',
    GMAIL_ACCESS_MODE: 'readonly',
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    LINE_NOTIFICATIONS_ENABLED: 'false',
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
const operate = (input: unknown) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).configureBeta(auth, ids.connection, input),
  )
const start = (days = 7) =>
  operate({
    action: 'start',
    expectedRevision: 0,
    days,
    maxMessages: 100,
    maxJevCalls: 400,
    maxNotifications: 320,
    consent: true,
  })
const setWindow = (startedAt: number, endsAt: number) =>
  env.DB.prepare('UPDATE mailbox_settings SET started_at=?,ends_at=?,budget_ends_at=?')
    .bind(startedAt, endsAt, endsAt)
    .run()
const settings = async () => (await env.DB.prepare('SELECT * FROM mailbox_settings').first<MailboxSettings>())!
const nowSeconds = () => Math.floor(Date.now() / 1000)
const catchUp = () =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).catchUp(ids.connection),
  )

it('extends an ending run in place by seven days, keeping its run, budgets and history identity', async () => {
  expect(await start()).toEqual({ ok: true })
  const t = nowSeconds()
  await setWindow(t - 6 * 86400, t + 3600)
  const c = await connection(local, ids.connection),
    before = (await runtimeScope(local, c))!,
    key = await liveScopeKey(before)
  for (const metric of ['reads', 'jev', 'line'] as const) expect(await reserveLive(local, before, metric)).toBe(true)
  await runInDurableObject(env.MAILBOX.getByName(c.id), async (_obj, state) => {
    await state.storage.put('live:' + key + ':history', 'stable-checkpoint')
  })
  expect(await autoRenewBetaMailbox(local, c)).toEqual({
    kind: 'extended',
    connectionId: c.id,
    endsAt: (t + 3600 + 7 * 86400) * 1000,
    previousEndsAt: (t + 3600) * 1000,
  })
  const after = (await runtimeScope(local, c))!
  expect(after.before - before.before).toBe(7 * 86400)
  expect(after.after).toBe(before.after)
  expect(after.beta).toEqual(before.beta)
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
  // The new end is a week away: nothing more happens until a day before it.
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  expect(
    (
      await env.DB.prepare(
        "SELECT actor_id,result,decision_json FROM audit_events WHERE event='beta_auto_extend'",
      ).all<{
        actor_id: string
        result: string
        decision_json: string
      }>()
    ).results.map(r => ({ ...r, decision_json: JSON.parse(r.decision_json) })),
  ).toEqual([
    {
      actor_id: 'system:auto_extend',
      result: 'settings',
      decision_json: { days: 7, budgetsPreserved: true, operatorSetting: true },
    },
  ])
})
it('extends no further than 30 days from the start and never cuts the last day of a full run', async () => {
  await start()
  const t = nowSeconds(),
    c = await connection(local, ids.connection)
  await setWindow(t - 27 * 86400, t + 3600)
  expect(await autoRenewBetaMailbox(local, c)).toMatchObject({ kind: 'extended', endsAt: (t + 3 * 86400) * 1000 })
  await setWindow(t + 3600 - 30 * 86400, t + 3600)
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  expect((await settings()).ends_at).toBe(t + 3600)
})
it('leaves a run alone unless enabled, longer than two days, within a day of its end, unpaused and ended at most a day ago', async () => {
  await start()
  const t = nowSeconds(),
    c = await connection(local, ids.connection)
  await setWindow(t - 6 * 86400, t + 3600)
  expect(await autoRenewBetaMailbox({ ...local, BETA_AUTO_EXTEND_ENABLED: 'false' }, c)).toBeNull()
  expect(await autoRenewBetaMailbox({ ...local, BETA_AUTO_EXTEND_ENABLED: undefined }, c)).toBeNull()
  expect(await autoRenewBetaMailbox({ ...local, BETA_ENABLED: 'false' }, c)).toBeNull()
  await setWindow(t - 86400, t + 2 * 86400)
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  await setWindow(t - 30 * 86400, t - 2 * 86400)
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  // A window of two days or less was chosen short on purpose.
  await setWindow(t + 3600 - 2 * 86400, t + 3600)
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  await setWindow(t - 6 * 86400, t + 3600)
  expect(await operate({ action: 'pause', expectedRevision: 1 })).toEqual({ ok: true })
  const paused = await settings()
  expect(await autoRenewBetaMailbox(local, c)).toBeNull()
  expect(await settings()).toEqual(paused)
})
it('schedules a recently ended window for catch-up, which starts the next run and scans mail from the old end', async () => {
  await start(30)
  const t = nowSeconds(),
    end = t - 600
  await setWindow(end - 30 * 86400, end)
  jobs = []
  await maintenance({ ...local, BETA_AUTO_EXTEND_ENABLED: 'false' })
  expect(jobs).toEqual([])
  await maintenance(local)
  expect(jobs).toEqual([{ connectionId: ids.connection, kind: 'catchup' }])
  const previous = await settings(),
    p = mockProviders()
  // Without notification routing there is nobody to tell, so the run is left as it is.
  await catchUp()
  expect(await settings()).toEqual(previous)
  await initialNotificationSettings(local, ids.tenant, Date.now()).run()
  await catchUp()
  expect(await settings()).toEqual(previous)
  // Saved settings may still explicitly pause delivery.
  await env.DB.prepare('UPDATE notification_settings SET revision=1 WHERE tenant_id=?').bind(ids.tenant).run()
  // A pending legacy LINE row of the old run is cancelled and cleared, as an owner's new start does.
  await seedInbox('review', ids.item)
  await env.DB.prepare(
    "INSERT INTO line_outbox(id,tenant_id,connection_id,inbox_id,scope_hash,route_hash,source_hash,payload_cipher,created_at,expires_at) VALUES('legacy-line',?,?,?,'old','route','source','cipher',?,?)",
  )
    .bind(ids.tenant, ids.connection, ids.item, Date.now(), Date.now() + 3600000)
    .run()
  await catchUp()
  expect(await env.DB.prepare("SELECT state,payload_cipher FROM line_outbox WHERE id='legacy-line'").first()).toEqual({
    state: 'cancelled',
    payload_cipher: null,
  })
  const renewed = await settings()
  expect(renewed.run_id).not.toBe(previous.run_id)
  expect(renewed).toMatchObject({
    enabled: 1,
    started_at: end,
    ends_at: end + 30 * 86400,
    budget_ends_at: end + 30 * 86400,
    max_reads: 100,
    max_jev: 400,
    max_line: 320,
  })
  // The new run has its own history cursor; its recovery scan starts where the old run ended.
  const scans = p.requests
    .map(r => new URL(r.url))
    .filter(u => u.pathname.endsWith('/users/me/messages'))
    .map(u => u.searchParams.get('q') ?? '')
  expect(scans.length).toBeGreaterThan(0)
  expect(scans[0].startsWith(`after:${end} `)).toBe(true)
  // A window that ended more than a day ago is left to the owner.
  await setWindow(t - 40 * 86400, t - 2 * 86400)
  jobs = []
  await maintenance(local)
  expect(jobs).toEqual([])
})
it('words operator notices with fixed text, Japan time and a masked mailbox only', () => {
  const end = Date.parse('2026-11-10T05:00:00Z')
  const extended = autoRenewalNotice(
    { kind: 'extended', connectionId: 'c1', endsAt: end, previousEndsAt: end - 7 * 86400000 },
    'h***@example.test',
  )
  expect(extended.text).toBe(
    '受付期間（h***@example.test）を11/10 14:00まで自動で延長しました。上限と使用数は今の期間のままです。',
  )
  const renewed = autoRenewalNotice(
    { kind: 'renewed', connectionId: 'c1', endsAt: end, previousEndsAt: end - 30 * 86400000 },
    'h***@example.test',
  )
  expect(renewed.text).toContain('同じ上限で新しい期間を自動で始めました（11/10 14:00まで）')
  expect(renewed.text).toContain('0から数え直します')
  const unknown = autoRenewalNotice(
    { kind: 'blocked', connectionId: 'c1', previousEndsAt: end, code: 'something_else' },
    'Gmail',
  )
  expect(unknown.text).toContain('受付状況を確認してください')
  expect(new Set([extended.key, renewed.key, unknown.key]).size).toBe(3)
  const short = intakeEndingNotice({ id: 'c1' }, { startedAt: end - 7 * 86400000, endsAt: end }, 'h***@example.test')
  expect(short.text).toContain('11/10 14:00に終わります')
  expect(short.text).toContain('延長してください（開始から合計30日まで）')
  const full = intakeEndingNotice({ id: 'c1' }, { startedAt: end - 30 * 86400000, endsAt: end }, 'h***@example.test')
  expect(full.text).toContain('新しい期間を開始してください')
  // An owner extension adds whole days: at 29 days one more day fits, past it none does.
  const day29 = intakeEndingNotice({ id: 'c1' }, { startedAt: end - 29 * 86400000, endsAt: end }, 'h***@example.test')
  expect(day29.text).toContain('延長してください')
  const nearlyFull = intakeEndingNotice(
    { id: 'c1' },
    { startedAt: end - 29.5 * 86400000, endsAt: end },
    'h***@example.test',
  )
  expect(nearlyFull.text).toContain('新しい期間を開始してください')
})
