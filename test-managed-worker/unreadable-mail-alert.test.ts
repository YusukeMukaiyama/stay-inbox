import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { ids, seed, seedInbox, betaEnv } from './fixtures'
import { hash, seal } from '../src/managed/crypto'
import { flushTenantNotifications } from '../src/managed/notification-delivery'
import { recipientLineAad } from '../src/managed/notification-settings'
import type { ManagedEnv } from '../src/managed/types'

// Mail the system cannot read is held without a LINE card. The operator is told within the hour; the hosts
// still get Airbnb's own notification, so they are never messaged about it.
const people = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: '共同ホストA',
    email: 'host-a@example.test',
    lineEnabled: true,
    emailEnabled: true,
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
const hostLine = 'U' + '1'.repeat(32)
const HOUR = 3600000
let local: ManagedEnv, now: number, pushes: unknown[]
const mail = vi.fn(async (_message: unknown) => ({ messageId: 'synthetic-mail-id' }))
const provider = vi.fn<typeof fetch>()
async function request(path: string, method: string, body: unknown) {
  return worker.fetch(
    new Request('https://app.example.test' + path, {
      method,
      headers: {
        cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
        origin: 'https://app.example.test',
        'content-type': 'application/json',
        'x-csrf-token': 'csrf-owner',
      },
      body: JSON.stringify(body),
    }),
    local,
  )
}
async function configure() {
  const account = await request('/api/notifications/line-account', 'PUT', {
    expectedRevision: 0,
    accessToken: 'synthetic-line-access-token',
    channelSecret: 'a'.repeat(32),
  })
  expect(account.status).toBe(200)
  const settings = await request('/api/notifications', 'PUT', {
    expectedRevision: 1,
    enabled: true,
    recipients: people,
  })
  expect(settings.status).toBe(200)
  await env.DB.prepare('UPDATE notification_recipients SET line_cipher=?,line_hash=? WHERE id=?')
    .bind(await seal(local, recipientLineAad(ids.tenant, people[0].id), hostLine), await hash(hostLine), people[0].id)
    .run()
}
// One received mail; `held` marks the ones the system could not read.
let n = 0
async function received(held: boolean, age = 0) {
  const id = `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`
  await seedInbox('review', id, 'unreadable-' + n++, now - age)
  await env.DB.prepare('UPDATE inbox SET reason=? WHERE id=?')
    .bind(held ? 'mail_context_ambiguous' : 'semantic_faq_missing', id)
    .run()
}
const alerts = () =>
  mail.mock.calls
    .map(c => c[0] as { to: string; subject: string; text: string })
    .filter(m => m.subject.includes('読み取れない'))
beforeEach(async () => {
  now = Date.parse('2026-10-30T03:00:00Z')
  vi.spyOn(Date, 'now').mockReturnValue(now)
  n = 0
  await seed('draft_only')
  pushes = []
  local = {
    ...(await betaEnv({ before: Math.floor(now / 1000) + 3 * 86400 })),
    NOTIFICATION_EMAIL: { send: mail },
    NOTIFICATION_EMAIL_FROM: 'notify@verified.example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify(people.map(p => p.email)),
  }
  mail.mockClear()
  provider.mockReset().mockImplementation(async (input, init) => {
    const r = new Request(input, init),
      url = new URL(r.url)
    if (url.pathname === '/v2/bot/info') return Response.json({ userId: 'U' + 'f'.repeat(32), basicId: '@synthetic' })
    if (url.pathname === '/v2/bot/message/quota') return Response.json({ type: 'limited', value: 200 })
    if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: 10 })
    if (url.pathname === '/v2/bot/message/push') {
      pushes.push(await r.json())
      return Response.json({})
    }
    throw new Error('external_network_disabled')
  })
  vi.stubGlobal('fetch', provider)
  await configure()
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})

it('tells only the operator, within the hour, once two or more of the recent mails and at least half were unreadable', async () => {
  await received(true)
  await received(true)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(1)
  expect(alerts()[0].to).toBe('operator@example.test')
  expect(alerts()[0].text).toContain('2件（受信2件中）')
  expect(alerts()[0].text).toContain('/?filter=review')
  // The hosts are told nothing: no email to them and no LINE push.
  expect(mail.mock.calls.every(c => (c[0] as { to: string }).to === 'operator@example.test')).toBe(true)
  expect(pushes).toEqual([])
})

it.each([
  ['a single unreadable mail', [true], 0],
  ['two unreadable mails among five, fewer than half', [true, true, false, false, false], 0],
  ['no unreadable mail', [false, false, false], 0],
  ['unreadable mail older than an hour', [true, true], 61 * 60000],
])('does not alert for %s', async (_name, held, age) => {
  for (const h of held) await received(h, age)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toEqual([])
})

it('alerts at exactly half of the recent mails, and counts only the last hour', async () => {
  await received(true)
  await received(true)
  await received(false)
  await received(false)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(1)
  expect(alerts()[0].text).toContain('2件（受信4件中）')
  // Older mail is not part of the ratio: the four mails above are a day old now, and readable mail from two
  // hours earlier does not dilute two unreadable ones received just now.
  const later = now + 86400000
  now = later
  vi.spyOn(Date, 'now').mockReturnValue(later)
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(later / 1000 + 86400)
    .run()
  mail.mockClear()
  for (let i = 0; i < 3; i++) await received(false, 2 * HOUR)
  await received(true)
  await received(true)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(1)
  expect(alerts()[0].text).toContain('2件（受信2件中）')
})

it('sends it at most once per day however often the monitor runs, and again the next day', async () => {
  await received(true)
  await received(true)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(1)
  for (const minutes of [10, 20, 30]) {
    vi.spyOn(Date, 'now').mockReturnValue(now + minutes * 60000)
    await flushTenantNotifications(local, ids.tenant)
  }
  expect(alerts()).toHaveLength(1)
  // The next calendar day in Japan (03:00Z is 12:00 JST), with fresh unreadable mail in the last hour.
  const later = now + 15 * HOUR
  vi.spyOn(Date, 'now').mockReturnValue(later)
  await env.DB.prepare('UPDATE mailbox_settings SET ends_at=?')
    .bind(later / 1000 + 86400)
    .run()
  now = later
  await received(true)
  await received(true)
  await flushTenantNotifications(local, ids.tenant)
  expect(alerts()).toHaveLength(2)
})

it('keeps the other health alerts working when the same connection also has unreadable mail', async () => {
  await received(true)
  await received(true)
  await env.DB.prepare("UPDATE connections SET status='reconnect_required'").run()
  await flushTenantNotifications(local, ids.tenant)
  const subjects = mail.mock.calls.map(c => (c[0] as { subject: string }).subject)
  expect(subjects.filter(s => s.includes('読み取れない'))).toHaveLength(1)
  expect(mail.mock.calls.some(c => (c[0] as { text: string }).text.includes('Gmailの再接続が必要です'))).toBe(true)
})
