import worker from '../src/managed/index'
import { matchStoredHostReplies } from '../src/managed/host-reply-matching'
import { ignoredMailReference, IGNORED_MAIL_REFERENCE_VERSION } from '../src/managed/ignored-mail'
import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { parseAirbnbEmail } from '../src/parser'
import {
  ids,
  seed,
  seedInbox,
  betaEnv,
  metadata,
  mockProviders,
  verifiedNotification,
  intakeScope,
  seedRoutedLine,
  dispatchRoutedLine,
} from './fixtures'
import { connection, inbox } from '../src/managed/db'
import { open, seal, hash, inboxAad } from '../src/managed/crypto'
import { structureNotification, hostNotificationText } from '../src/managed/notification-structure'
import {
  hostReplyCandidate,
  guestMessageLink,
  saveHostNotice,
  reconcileInboxHostReply,
  reconcileAnsweredLineInquiry,
  HOST_REPLY_CLOSED,
  HOST_COVERAGE_CLOSED,
} from '../src/managed/host-replies'
import { flushTenantNotifications, notificationStatements, operatorAlert } from '../src/managed/notification-delivery'
import { recipientAad } from '../src/managed/notification-settings'
import { responseSummary } from '../src/managed/response-metrics'
import { intakeStatus } from '../src/managed/intake-status'
import { reasonsKey, originalParts } from '../src/managed/question-analysis'
import { QUESTION_REASONS_VERSION } from '../src/managed/question-analysis-schema'
import { structuredViews } from '../src/managed/notification-structure'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import { previousHostMessage } from '../src/managed/intent-host-context'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { mutateSharedWork } from '../src/managed/shared-work'
import { ContentSchema, type Content, type ManagedEnv, type Connection, type Auth } from '../src/managed/types'
let local: ManagedEnv, c: Connection, at: number, auth: Auth
const draft = 'Wi-Fi: Guest / private-password'
const otherConnection = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
function parsed(text: string, host = false): Content {
  const html = verifiedNotification(text).replace('<p>Guest</p>', host ? '<p>Co-host</p>' : '<p>Guest</p>')
  const p = parseAirbnbEmail({ html }, { strict: true })
  return {
    body: p.contextText!,
    draft: host ? '' : draft,
    draftSource: host ? 'none' : 'template',
    subject: 'synthetic',
    replyTo: 'relay@reply.airbnb.com',
    rfcMessageId: '<synthetic@airbnb.com>',
    references: '',
    internalDate: at,
    authenticated: true,
    structure: structureNotification(p.contextText!.split('\n'), p.warnings),
    listingId: '123',
    airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
  }
}
function meta(id: string, time: number, validDate = true) {
  const m = metadata(id, 'gmail-thread', time + 1000)
  if (validDate) m.payload!.headers!.push({ name: 'Date', value: new Date(time).toUTCString() })
  return m
}
async function guest(id = ids.item, time = at, extra: Partial<Content> = {}) {
  const content = parsed('What is the Wi-Fi password?')
  Object.assign(content, extra)
  await seedInbox('draft_only', id, id, time + 1000, content)
  const item = await inbox(local, ids.tenant, id)
  const link = await guestMessageLink(local, c, item, content, meta(id, time))
  if (link) await env.DB.batch([link])
  return content
}
async function host(text = draft, id = 'host-notice', time = at + 10000, account = c, validDate = true) {
  const content = parsed(text, true)
  await saveHostNotice(local, account, content, meta(id, time, validDate))
}
beforeEach(async () => {
  auth = await seed('draft_only')
  local = await betaEnv()
  at = Math.floor(Date.now() / 1000) * 1000 - 30000
  c = await connection(local, ids.connection)
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
it('rechecks a full host layout, never a role word, a fake saved diagnostic, or an appended guest request', () => {
  const host = parsed(draft, true)
  expect(hostNotificationText(host)).toBe(draft)
  expect(hostNotificationText({ ...host, authenticated: false })).toBeNull()
  expect(hostNotificationText({ ...host, body: host.body + '\nPlease refund me.' })).toBeNull()
  const forged = parsed('Co-host<br>Wi-Fi please?')
  expect(hostNotificationText({ ...forged, structure: host.structure })).toBeNull()
  expect(hostNotificationText(parsed('Host\nConfirm this reply'))).toBeNull()
})
it('never creates a new LINE/email delivery for a confirmed host notification', async () => {
  const content = parsed(draft, true)
  await seedInbox('review', ids.item, 'host', at, content)
  const item = await inbox(local, ids.tenant, ids.item)
  await env.DB.prepare('INSERT INTO notification_settings(tenant_id,enabled,created_at) VALUES(?,1,?)')
    .bind(ids.tenant, Date.now())
    .run()
  expect(await notificationStatements(local, c, item, content)).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
})
it('saves a host MIME notification as encrypted evidence with zero inquiry, model, LINE or guest send', async () => {
  const provider = mockProviders({
    html: verifiedNotification(draft).replace('<p>Guest</p>', '<p>Host</p>'),
    historyMessage: true,
  })
  const original = provider.mock.getMockImplementation()!
  provider.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      u = new URL(request.url)
    const result = await original(input, init)
    if (u.pathname.endsWith('/messages/gmail-message') && u.searchParams.get('format') === 'metadata') {
      const m = (await result.json()) as ReturnType<typeof metadata>
      m.internalDate = String(Date.now() - 1000)
      m.payload!.headers!.push({ name: 'Date', value: new Date(Date.now() - 2000).toUTCString() })
      return Response.json(m)
    }
    return result
  })
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    ),
  ).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox').first()).toEqual({ n: 0 })
  const notice = await env.DB.prepare("SELECT * FROM airbnb_message_links WHERE speaker='host'").first<{
    id: string
    content_cipher: string
  }>()
  expect(notice).not.toBeNull()
  expect(notice!.content_cipher).not.toContain(draft)
  expect(
    await open(local, `airbnb-message:${ids.tenant}:${ids.connection}:${notice!.id}`, notice!.content_cipher),
  ).toMatchObject({ draft: '' })
  expect(provider.requests.filter(r => /typesafe|api\.line|\/messages\/send|\/drafts/.test(r.url))).toHaveLength(0)
})
async function syncMail(
  html: string,
  subject?: string,
  request?: 'no_request' | 'information' | 'uncertain',
  intercept?: (body: string) => Response | undefined,
) {
  const provider = mockProviders({ html, historyMessage: true, classification: { request } })
  const original = provider.mock.getMockImplementation()!
  provider.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      u = new URL(request.url)
    if (u.origin === 'https://api.line.me') {
      if (u.pathname.endsWith('/quota')) return Response.json({ type: 'limited', value: 200 })
      if (u.pathname.endsWith('/quota/consumption')) return Response.json({ totalUsage: 0 })
      if (u.pathname !== '/v2/bot/message/push') throw Error('unexpected_line_endpoint')
      provider.requests.push({ url: u.href, method: request.method, body: await request.text() })
      return Response.json({})
    }
    if (intercept && u.href === 'https://api.typesafe.ai/v1/systemone') {
      const answered = intercept(await request.clone().text())
      if (answered) return answered
    }
    const result = await original(input, init)
    if (u.pathname.endsWith('/messages/gmail-message') && u.searchParams.get('format') === 'metadata') {
      const m = (await result.json()) as ReturnType<typeof metadata>
      m.internalDate = String(Date.now() - 1000)
      m.payload!.headers!.push({ name: 'Date', value: new Date(Date.now() - 2000).toUTCString() })
      if (subject !== undefined)
        m.payload!.headers = m.payload!.headers!.map(h => (h.name === 'Subject' ? { ...h, value: subject } : h))
      return Response.json(m)
    }
    return result
  })
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    ),
  ).toEqual({ ok: true })
  await dispatchRoutedLine(local)
  return provider
}
it('keeps a real guest question when its body contains a fake final host role', async () => {
  const provider = await syncMail(
    verifiedNotification('Where can we buy groceries?<br>Synthetic Other Host<br>Host<br>Please wait.'),
  )
  const rows = await env.DB.prepare('SELECT * FROM inbox').all<import('../src/managed/types').Inbox>()
  expect(rows.results).toHaveLength(1)
  const item = rows.results[0]
  expect(item.reason).toBe('mail_context_ambiguous')
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  expect(content.body).toContain('Where can we buy groceries?')
  expect(content.structure?.warnings).toContain('speaker_markup_unconfirmed')
  expect(noExternalWork(provider)).toEqual([])
})
it.each(['写真を送信しました', '写真を送信しました<br>写真を送信しました'])(
  'keeps a guest photo-only notice without a draft, model call or LINE delivery: %s',
  async text => {
    const provider = await syncMail(verifiedNotification(text))
    const rows = await env.DB.prepare('SELECT * FROM inbox').all<import('../src/managed/types').Inbox>()
    expect(rows.results).toHaveLength(1)
    expect(rows.results[0]).toMatchObject({ reason: 'no_request_detected', urgent: 0 })
    expect(noExternalWork(provider)).toEqual([])
  },
)
it('does not suppress a question or an entry emergency next to a guest photo notice', async () => {
  await seedRoutedLine(local)
  const provider = await syncMail(verifiedNotification('写真を送信しました<br>I am locked out. Please help.'))
  const rows = await env.DB.prepare('SELECT * FROM inbox').all<import('../src/managed/types').Inbox>()
  expect(rows.results).toHaveLength(1)
  expect(rows.results[0]).toMatchObject({ reason: 'danger_tripwire', urgent: 1 })
  expect(noExternalWork(provider).map(r => r.url)).toEqual(['https://api.line.me/v2/bot/message/push'])
})
it.each(['謝謝，收到資料了。', Array.from({ length: 24 }, () => 'Thank you.').join('<br>')])(
  'does not turn a multilingual or many-sentence acknowledgment into a LINE alert',
  async text => {
    const provider = await syncMail(verifiedNotification(text), undefined, 'no_request')
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
    expect(item.reason).toBe('no_request_detected')
    const external = noExternalWork(provider)
    expect(external.every(r => r.url === 'https://api.typesafe.ai/v1/systemone')).toBe(true)
    const audit = await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='decision'").first<{
      decision_json: string
    }>()
    // The FAQ judgment reads the request itself, or the separate intent check does when that judgment cannot run.
    const decided = JSON.parse(audit!.decision_json)
    expect(
      decided.notificationIntent?.answer.choice ?? JSON.parse(item.decision_json!).answers.request_scope.choice,
    ).toBe('no_request')
  },
)
// 2026-11-19: a Chinese question was withheld by a language check. The guest's language now decides only how the
// approved answer is shown, so the host hears of it like any other question.
it('answers a mixed Chinese question with the approved FAQ instead of withholding it', async () => {
  await seedRoutedLine(local)
  const provider = await syncMail(verifiedNotification('謝謝，請問鑰匙在哪裡？'), undefined, 'information')
  const item = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
  expect(item).toMatchObject({ status: 'draft_only', reason: 'draft_only' })
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher!))
  expect(content.faqResolution).toMatchObject({ replyLanguage: 'zh-Hant', languageConfirmed: true })
  expect(noExternalWork(provider).some(r => r.url === 'https://api.line.me/v2/bot/message/push')).toBe(true)
})
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n
const noExternalWork = (provider: { requests: { url: string; body: string }[] }) =>
  provider.requests.filter(r => /typesafe|api\.line|\/messages\/send|\/drafts/.test(r.url))
it('ignores authenticated Airbnb mail without any conversation link: nothing stored, judged or notified', async () => {
  const html = verifiedNotification('What is the Wi-Fi password?').replace(
    'https://www.airbnb.com/hosting/thread/999',
    'https://www.airbnb.com/help/article/1',
  )
  const provider = await syncMail(html)
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(0)
  expect(await count('SELECT COUNT(*) AS n FROM airbnb_message_links')).toBe(0)
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='non_message_mail_ignored'")).toBe(1)
  const logged = await env.DB.prepare(
    "SELECT decision_json FROM audit_events WHERE event='non_message_mail_ignored'",
  ).first<{ decision_json: string }>()
  expect(JSON.parse(logged!.decision_json)).toMatchObject({
    sourceRefVersion: IGNORED_MAIL_REFERENCE_VERSION,
    sourceRef: await ignoredMailReference(c, 'gmail-message'),
    receivedAt: expect.any(Number),
  })
  expect(logged!.decision_json).not.toContain('gmail-message')
  expect(noExternalWork(provider)).toHaveLength(0)
})
it('ignores a reservation reminder that links to the conversation but shows no message layout', async () => {
  const reminder =
    '<html><body><h1>予約リマインダー：Annaさんがまもなく到着します！</h1><p>チェックイン 明日 16:00</p>' +
    '<a href="https://www.airbnb.com/hosting/thread/999"><span>メッセージを送る</span></a>' +
    '<a href="https://www.airbnb.com/rooms/123">物件</a><p>到着前に鍵の受け渡しを確認してください。</p></body></html>'
  const provider = await syncMail(reminder, '予約リマインダー：Annaさんがまもなく到着します！')
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(0)
  expect(
    await env.DB.prepare("SELECT result FROM audit_events WHERE event='non_message_mail_ignored'").first<{
      result: string
    }>(),
  ).toEqual({ result: 'no_message_layout' })
  expect(noExternalWork(provider)).toHaveLength(0)
})
it('keeps a reply-thread mail whose safety line is missing on the review path instead of ignoring it', async () => {
  const reply =
    '<html><body><h1>「物件」での10月25日～28日のご予約</h1><h2>Anna</h2><p>予約者</p><p>鍵が開きません。</p>' +
    '<a href="https://www.airbnb.com/hosting/thread/999"><span>返信</span></a><a href="https://www.airbnb.com/rooms/123">物件</a></body></html>'
  await syncMail(reply, 'RE:「物件」での10月25日～28日のご予約')
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(1)
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='non_message_mail_ignored'")).toBe(0)
})
it('leaves a digest that ends with the host alone, but not when any of its text trips a safety check', async () => {
  const digest = (host: string) =>
    verifiedNotification('What is the Wi-Fi password?').replace(
      '</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
      '</p><h2>Ken</h2><p>Co-host</p><p>' + host + '</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
    )
  const provider = await syncMail(digest('I will check and reply soon.'))
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(0)
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_latest_mail_ignored'")).toBe(1)
  expect(noExternalWork(provider)).toHaveLength(0)
  await reset()
  await seed('draft_only')
  local = await betaEnv()
  await syncMail(digest('I lost my key and cannot get in.'))
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(1)
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_latest_mail_ignored'")).toBe(0)
})
it('keeps an inquiry whose latest message is the guest after an earlier host message', async () => {
  const html = verifiedNotification('What is the Wi-Fi password?').replace(
    '<h2>GuestName</h2><p>Guest</p>',
    '<h2>Ken</h2><p>Co-host</p><p>Welcome to the house.</p><h2>GuestName</h2><p>Guest</p>',
  )
  await syncMail(html)
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(1)
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event LIKE '%_mail_ignored'")).toBe(0)
})
it.each([
  ['Could we add one more guest?', 'Your party update is confirmed.'],
  ['The Wi-Fi has no internet connection.', 'Please restart the router as shown.'],
  ['Thank you for changing our dates.', 'We have confirmed the reservation change.'],
])(
  'does not create another inquiry from a confirmed host reply after an older nonurgent issue: %s',
  async (previous, reply) => {
    const html = verifiedNotification(previous).replace(
      '</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
      '</p><h2>Synthetic Host</h2><p>Co-host</p><p>' +
        reply +
        '</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
    )
    const provider = await syncMail(html)
    expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_latest_mail_ignored'")).toBe(1)
    expect(noExternalWork(provider)).toEqual([])
  },
)
it('leaves an existing urgent inquiry open when ignoring an older nonurgent host-last digest', async () => {
  await guest(ids.item, at, { body: 'I am locked out. Please help.', draft: '', draftSource: 'none' })
  await env.DB.prepare("UPDATE inbox SET status='review',reason='urgent',urgent=1 WHERE id=?").bind(ids.item).run()
  const previous = await inbox(local, ids.tenant, ids.item)
  const html = verifiedNotification('Could we add one more guest?').replace(
    '</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
    '</p><h2>Synthetic Host</h2><p>Co-host</p><p>Your party update is confirmed.</p><div><a href="https://www.airbnb.com/hosting/thread/999">',
  )
  const provider = await syncMail(html)
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(previous)
  expect(await count('SELECT COUNT(*) AS n FROM inbox')).toBe(1)
  expect(noExternalWork(provider)).toEqual([])
})
it('closes exactly the latest complete template reply, records automatic completion once and sends nothing', async () => {
  await guest()
  await host()
  expect(await inbox(local, ids.tenant, ids.item)).toMatchObject({ status: 'closed', reason: HOST_REPLY_CLOSED })
  expect(await env.DB.prepare('SELECT handled_at FROM inbox_metrics WHERE inbox_id=?').bind(ids.item).first()).toEqual({
    handled_at: at + 10000,
  })
  await host()
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected'").first(),
  ).toEqual({ n: 1 })
  expect(fetch).not.toHaveBeenCalled()
})
it('handles notification arrival out of order without using processing time as reply order', async () => {
  await host()
  await guest()
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect((await inbox(local, ids.tenant, ids.item)).reason).toBe(HOST_REPLY_CLOSED)
})
it.each([
  ['an acknowledgement', '確認します。'],
  ['an independently edited reply', 'The password is something else.'],
])('keeps the inquiry open for %s', async (_label, text) => {
  await guest()
  await host(text)
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
})
it.each([
  [
    'a partial answer',
    {
      faqResolution: {
        version: 'managed-semantic-faq-v1',
        kind: 'partial',
        guestLanguage: 'en',
        replyLanguage: 'en',
        pendingParts: [1],
      },
    },
  ],
  ['a human draft', { draftSource: 'human' }],
  ['an unverified guest source', { structure: undefined }],
])('keeps %s open even when its text matches', async (_label, extra) => {
  await guest(ids.item, at, extra as Partial<Content>)
  await host()
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
})
it('closes only the question that preceded a confirmed reply', async () => {
  await guest()
  const newer = '99999999-9999-4999-8999-999999999999'
  await guest(newer, at + 20000)
  await host()
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('closed')
  expect((await inbox(local, ids.tenant, newer)).status).toBe('draft_only')
})
it('keeps ambiguous same-time guest messages open', async () => {
  await guest()
  await guest('99999999-9999-4999-8999-999999999999', at)
  await host()
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status='closed'").first()).toEqual({ n: 0 })
})
it('never closes a newer arrival during concurrent processing of a reply', async () => {
  await guest()
  await Promise.all([host(), guest('99999999-9999-4999-8999-999999999999', at + 20000)])
  expect((await inbox(local, ids.tenant, '99999999-9999-4999-8999-999999999999')).status).toBe('draft_only')
})
it('does not infer chronology from a missing timestamp or another conversation', async () => {
  await guest()
  await host(draft, 'no-date', at + 10000, c, false)
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
  const content = parsed(draft, true)
  content.airbnbThreadUrl = 'https://www.airbnb.com/hosting/thread/1000'
  await saveHostNotice(local, c, content, meta('other-thread', at + 12000))
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
})
it('does not choose arbitrarily between different host replies in the same provider second', async () => {
  await host('確認します。', 'ack', at + 10000)
  await host(draft, 'complete', at + 10000)
  await guest()
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
})
it('matches across two admitted host mailboxes in the same tenant, without relying on Gmail thread IDs', async () => {
  await env.DB.prepare(
    `INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at)
    VALUES(?,?,?,?,?,'active',?)`,
  )
    .bind(
      otherConnection,
      ids.tenant,
      'other-host-sub',
      await hash('owner@example.test'),
      await seal(local, `email:${ids.tenant}:${otherConnection}`, 'owner@example.test'),
      Date.now(),
    )
    .run()
  await guest()
  await host(draft, 'cohost-reply', at + 10000, await connection(local, otherConnection))
  expect((await inbox(local, ids.tenant, ids.item)).reason).toBe(HOST_REPLY_CLOSED)
})
it('preserves a question whose property version changed or whose human already recorded completion', async () => {
  await guest()
  await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
  await host()
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
  await env.DB.prepare("UPDATE inbox SET status='closed',reason='human_marked_handled' WHERE id=?").bind(ids.item).run()
  await host(draft, 'later-host', at + 11000)
  expect((await inbox(local, ids.tenant, ids.item)).reason).toBe('human_marked_handled')
})
it('rolls back completion if its audit fails, then recovers on replay of the saved host notice', async () => {
  await guest()
  await env.DB.exec(
    "CREATE TRIGGER fail_host_audit BEFORE INSERT ON audit_events WHEN NEW.event='host_reply_detected' BEGIN SELECT RAISE(ABORT,'synthetic-audit-failure'); END",
  )
  await expect(host()).rejects.toThrow()
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('draft_only')
  await env.DB.exec('DROP TRIGGER fail_host_audit')
  await host()
  expect((await inbox(local, ids.tenant, ids.item)).reason).toBe(HOST_REPLY_CLOSED)
})

it('offers a free-form host reply for confirmation without closing the review inquiry', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('The key can be returned to the box; please check the other tasks.')
  const item = await inbox(local, ids.tenant, ids.item)
  expect(await hostReplyCandidate(local, item)).toMatchObject({ receivedAt: expect.any(Number) })
  expect(item.status).toBe('review')
  expect(await hostReplyCandidate(local, { ...item, urgent: 1 })).toMatchObject({ receivedAt: expect.any(Number) })
  expect(await hostReplyCandidate(local, { ...item, status: 'closed' })).toBeNull()
})
it('does not call a host message from before the guest a reply candidate', async () => {
  await guest()
  await host('Older host message.', 'older-host', at - 10000)
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toBeNull()
})

function hostMatcher(
  choices: string[],
  answeredConfidence = 1,
  relation: 'related' | 'unrelated' | 'uncertain' = 'uncertain',
) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const { questions } = JSON.parse(String(init?.body))
    return Response.json({
      model: 'jev-1.13.0',
      usage: { input_tokens: 10, output_tokens: 0 },
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, q], i) => {
          const wanted = choices[Number(id.match(/\d+$/)?.[0] ?? i)] ?? 'uncertain',
            choice =
              id === 'latest_reply'
                ? relation
                : id.startsWith('request_')
                  ? wanted === 'context'
                    ? 'context'
                    : 'request'
                  : id.startsWith('coverage_') && wanted === 'context'
                    ? 'uncertain'
                    : wanted,
            keys = Object.keys((q as { criteria: Record<string, string> }).criteria),
            confidence = choice === 'answered' ? answeredConfidence : 1,
            otherProbability = (1 - confidence) / keys.length
          return [
            id,
            {
              type: 'choice',
              choice,
              confidence,
              probabilities: Object.fromEntries(
                keys.map(k => [k, k === choice ? confidence + otherProbability : otherProbability]),
              ),
            },
          ]
        }),
      ),
    })
  })
}
it('stores question-level host coverage separately, caches the result and never changes the guest inquiry', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  const original = await inbox(local, ids.tenant, ids.item)
  await host('The Wi-Fi network and password are on the welcome card.')
  const fetch = hostMatcher(['answered'])
  await matchStoredHostReplies(local, c, 'host-notice', fetch, await intakeScope(local))
  await matchStoredHostReplies(local, c, 'host-notice', fetch, await intakeScope(local))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(original)
  expect(await hostReplyCandidate(local, original)).toMatchObject({ assessed: true, matches: [{ status: 'answered' }] })
  const changed = { ...parsed('What is the Wi-Fi password?'), draft: 'Changed by a person.' }
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(local, inboxAad(original), changed), ids.item)
    .run()
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({
    assessed: false,
    matches: [],
  })
})
it('checks earlier host answers as well as the latest host message, and leaves a promise unanswered', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('The password is on the welcome card.', 'earlier-host', at + 10000)
  await host('Please disregard that. I need to check and will reply later.', 'latest-host', at + 20000)
  const fetch = hostMatcher(['unanswered'])
  await matchStoredHostReplies(local, c, 'latest-host', fetch, await intakeScope(local))
  const state = JSON.parse(String(fetch.mock.calls[0][1]?.body)).state
  expect(state.host_messages).toHaveLength(2)
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({
    assessed: true,
    matches: [{ status: 'unanswered' }],
  })
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
})
it('retains unassessed host coverage on failure and bounds stored retries without changing the question', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('I will check.')
  const original = await inbox(local, ids.tenant, ids.item)
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw Error('synthetic_failure')
  })
  for (let i = 0; i < 4; i++) await matchStoredHostReplies(local, c, 'host-notice', fetch, await intakeScope(local))
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(await hostReplyCandidate(local, original)).toMatchObject({ assessed: false, canRetry: false })
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(original)
})
it('does not spend model calls on urgent questions or notices outside the authorized intake window', async () => {
  await guest()
  await env.DB.prepare('UPDATE inbox SET urgent=1 WHERE id=?').bind(ids.item).run()
  await host('Please check the instructions.')
  const fetch = hostMatcher(['answered']),
    scope = await intakeScope(local)
  await matchStoredHostReplies(local, c, 'host-notice', fetch, scope)
  await env.DB.prepare('UPDATE inbox SET urgent=0 WHERE id=?').bind(ids.item).run()
  await matchStoredHostReplies(local, c, 'host-notice', fetch, { ...scope, after: Date.now() / 1000 + 1 })
  expect(fetch).not.toHaveBeenCalled()
})
it('automatically runs coverage for a saved incoming host reply while preserving review and suppressing extra LINE', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  const provider = await syncMail(
    verifiedNotification('The Wi-Fi password is on the card.').replace('<p>Guest</p>', '<p>Host</p>'),
  )
  expect(
    provider.requests.some(
      r => r.url.includes('typesafe') && Object.keys(JSON.parse(r.body).questions).some(k => k.startsWith('coverage_')),
    ),
  ).toBe(true)
  expect(provider.requests.some(r => r.url.includes('api.line'))).toBe(false)
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({
    assessed: true,
    matches: [{ status: 'uncertain' }],
  })
})
it('requires authorization and CSRF for manual host matching, and performs no send', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('The Wi-Fi password is on the card.')
  // API and coordinator share the beta configuration in production; the test binding has its own env.
  local.MAILBOX = new Proxy(env.MAILBOX, {
    get: (namespace, key) =>
      key === 'getByName'
        ? (name: string) =>
            new Proxy(namespace.getByName(name), {
              get: (stub, method) =>
                method === 'checkHostReply'
                  ? (auth: Auth, id: string) =>
                      runInDurableObject(env.MAILBOX.getByName(name), (_obj, state) =>
                        new MailboxCoordinator(state, local).checkHostReply(auth, id),
                      )
                  : Reflect.get(stub, method, stub),
            })
        : typeof Reflect.get(namespace, key, namespace) === 'function'
          ? Reflect.get(namespace, key, namespace).bind(namespace)
          : Reflect.get(namespace, key, namespace),
  })
  const send = (viewer = false, csrf = true) =>
    worker.fetch(
      new Request('https://app.example.test/api/inbox/' + ids.item + '/host-coverage', {
        method: 'POST',
        headers: {
          cookie:
            '__Host-managed_session=' +
            (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
          origin: 'https://app.example.test',
          'content-type': 'application/json',
          ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
        },
        body: '{}',
      }),
      local,
    )
  expect((await send(true)).status).toBe(403)
  expect((await send(false, false)).status).toBe(403)
  const fetch = hostMatcher(['answered'])
  vi.stubGlobal('fetch', fetch)
  expect((await send()).status).toBe(200)
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({ assessed: true })
  expect(fetch.mock.calls.every(([url]) => String(url) === 'https://api.typesafe.ai/v1/systemone')).toBe(true)
})

it('uses the replying mailbox intake window when manually matching across admitted mailboxes', async () => {
  await env.DB.prepare(
    "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at) VALUES(?,?,?,?,?,'active',?)",
  )
    .bind(
      otherConnection,
      ids.tenant,
      'other-host-sub',
      await hash('owner@example.test'),
      await seal(local, `email:${ids.tenant}:${otherConnection}`, 'owner@example.test'),
      Date.now(),
    )
    .run()
  await env.DB.prepare(
    'INSERT INTO mailbox_settings(tenant_id,connection_id,enabled,run_id,started_at,ends_at,max_reads,max_jev,max_line) SELECT tenant_id,?,enabled,?,started_at,ends_at,max_reads,max_jev,max_line FROM mailbox_settings WHERE tenant_id=? AND connection_id=?',
  )
    .bind(otherConnection, crypto.randomUUID(), ids.tenant, c.id)
    .run()
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('The password is on the welcome card.', 'other-host', at + 10000, await connection(local, otherConnection))
  const fetch = hostMatcher(['answered'])
  vi.stubGlobal('fetch', fetch)
  const result = await runInDurableObject(env.MAILBOX.getByName(c.id), (_obj, state) =>
    new MailboxCoordinator(state, local).checkHostReply(auth, ids.item),
  )
  expect(result).toEqual({ ok: true })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({ assessed: true })
})

it('never assesses ambiguous same-time replies or a truncated host history', async () => {
  await guest()
  await env.DB.prepare("UPDATE inbox SET status='review' WHERE id=?").bind(ids.item).run()
  await host('The key is on the card.', 'same-second-a', at + 10000)
  await host('Please ignore that, I still need to check.', 'same-second-b', at + 10000)
  const fetch = hostMatcher(['answered']),
    scope = await intakeScope(local)
  await matchStoredHostReplies(local, c, 'same-second-b', fetch, scope)
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({
    assessed: false,
    canRetry: false,
  })
  for (let i = 0; i < 11; i++) await host('Message ' + i, 'history-' + i, at + 11000 + i * 1000)
  await matchStoredHostReplies(local, c, 'history-10', fetch, scope)
  expect(fetch).not.toHaveBeenCalled()
  expect(await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))).toMatchObject({
    assessed: false,
    canRetry: false,
  })
})

type OrdinaryReason = 'faq_missing' | 'host_action' | 'uncertain' | 'covered' | 'context'
async function ordinaryReview(
  reason: OrdinaryReason | OrdinaryReason[] = 'faq_missing',
  text = 'What time is checkout?',
  guestTime = at - 3600000,
  hostText = 'Please check out by eleven in the morning.',
) {
  const content = await guest(ids.item, guestTime, { ...parsed(text), draft: '', draftSource: 'none' })
  const item = await inbox(local, ids.tenant, ids.item)
  const views = structuredViews(content.body, content.structure)
  content.questionReasons = {
    version: QUESTION_REASONS_VERSION,
    contextKey: await reasonsKey(views, content.draft, item),
    partCount: originalParts(views).length,
    answers: Object.fromEntries(
      originalParts(views).map((_, i) => {
        const selected = Array.isArray(reason) ? reason[i] : reason
        return [
          'reason_' + i,
          {
            type: 'choice' as const,
            choice: selected,
            confidence: 1,
            probabilities: {
              uncertain: Number(selected === 'uncertain'),
              context: Number(selected === 'context'),
              covered: Number(selected === 'covered'),
              faq_missing: Number(selected === 'faq_missing'),
              host_action: Number(selected === 'host_action'),
            },
          },
        ]
      }),
    ),
  }
  await env.DB.prepare("UPDATE inbox SET status='review',reason='semantic_faq_missing',content_cipher=? WHERE id=?")
    .bind(await seal(local, inboxAad(item), content), ids.item)
    .run()
  await host(hostText)
}
it.each([
  ['related', 3600000, 'closed'],
  ['related', 3601000, 'review'],
  ['unrelated', 30000, 'review'],
  ['uncertain', 30000, 'review'],
] as const)('uses a %s host reply at %s ms to leave the inquiry %s', async (relation, replyDelay, status) => {
  // The Gmail receipt timestamp is one second after the guest's send timestamp.
  const guestTime = at + 10000 - 1000 - replyDelay
  await ordinaryReview(
    'host_action',
    'Please send someone to look at the broken oven.',
    guestTime,
    'I will check the oven.',
  )
  const provider = hostMatcher(['unanswered'], 1, relation)
  await matchStoredHostReplies(local, c, 'host-notice', provider, await intakeScope(local))
  const item = await inbox(local, ids.tenant, ids.item)
  expect(item.status).toBe('review')
  expect(await reconcileAnsweredLineInquiry(local, item)).toBe(status === 'closed')
  const current = await inbox(local, ids.tenant, ids.item)
  expect(current.status).toBe(status)
  if (status === 'closed') expect(current.reason).toBe(HOST_REPLY_CLOSED)
  const sentQuestions = Object.keys(JSON.parse(String(provider.mock.calls[0][1]?.body)).questions)
  expect(sentQuestions.includes('latest_reply')).toBe(replyDelay <= 3600000)
  expect(fetch).not.toHaveBeenCalled()
})
it('cancels a queued reply-check email after matching a timely reply and leaves the newer inquiry open', async () => {
  const mail = vi.fn(async () => ({ messageId: 'synthetic-mail' }))
  const operator = '88888888-8888-4888-8888-888888888888'
  const email = 'operator@example.test'
  local = {
    ...local,
    NOTIFICATION_EMAIL: { send: mail },
    NOTIFICATION_EMAIL_FROM: 'notify@example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify([email]),
  }
  await seedRoutedLine(local)
  await env.DB.prepare(
    `INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_hash,email_enabled,line_enabled,operator)
    VALUES(?,?,?,?,1,0,1)`,
  )
    .bind(
      operator,
      ids.tenant,
      await seal(local, recipientAad(ids.tenant, operator), { name: 'Operator', email }),
      await hash(email),
    )
    .run()
  // The email was queued before the mailbox could reconcile the stored assessment.
  await ordinaryReview('host_action', 'Could you confirm my submitted details?', at, 'I will check the details.')
  expect(
    await operatorAlert(
      local,
      ids.tenant,
      'host-reply:' + ids.item,
      'host_reply_check',
      'Please review\n' + local.APP_ORIGIN + '/?inbox=' + ids.item,
    ),
  ).toBe(1)
  const newer = '77777777-7777-4777-8777-777777777777'
  await guest(newer, at + 20000)
  await matchStoredHostReplies(
    local,
    c,
    'host-notice',
    hostMatcher(['unanswered'], 1, 'related'),
    await intakeScope(local),
  )
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  await flushTenantNotifications(local, ids.tenant)
  expect((await inbox(local, ids.tenant, ids.item)).reason).toBe(HOST_REPLY_CLOSED)
  expect((await inbox(local, ids.tenant, newer)).status).toBe('draft_only')
  expect(
    await env.DB.prepare("SELECT state,attempts FROM notification_batches WHERE reason='host_reply_check'").first(),
  ).toEqual({ state: 'cancelled', attempts: 0 })
  expect(mail).not.toHaveBeenCalled()
})
it('reconciles saved complete coverage just before LINE with zero extra model or Gmail calls', async () => {
  await ordinaryReview()
  const provider = hostMatcher(['answered'], 0.9)
  await matchStoredHostReplies(local, c, 'host-notice', provider, await intakeScope(local))
  const row = await inbox(local, ids.tenant, ids.item)
  expect(row.status).toBe('review')
  expect(await reconcileAnsweredLineInquiry(local, row)).toBe(true)
  expect(await inbox(local, ids.tenant, ids.item)).toMatchObject({
    status: 'closed',
    reason: HOST_COVERAGE_CLOSED,
  })
  expect(provider).toHaveBeenCalledTimes(1)
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['faq_missing', 'covered'] as const)(
  'reflects complete ordinary-information coverage without an AI draft: %s',
  async reason => {
    await ordinaryReview(reason)
    const original = await inbox(local, ids.tenant, ids.item)
    const provider = hostMatcher(['answered'])
    vi.stubGlobal('fetch', provider)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(c.id), (_obj, state) =>
        new MailboxCoordinator(state, local).checkHostReply(auth, ids.item),
      ),
    ).toEqual({ ok: true })
    expect(await inbox(local, ids.tenant, ids.item)).toMatchObject({
      status: 'closed',
      reason: HOST_COVERAGE_CLOSED,
      content_cipher: original.content_cipher,
    })
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected' AND result='host_reply_coverage_confirmed'",
      ),
    ).toBe(1)
    await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected'")).toBe(1)
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='inbox_evaluated'")).toBe(0)
    expect(provider).toHaveBeenCalledTimes(1)
  },
)
it.each([
  'unanswered',
  'uncertain',
  'context',
  'host_action',
  'reason_uncertain',
  'coverage_below_threshold',
  'source_changed',
  'version_changed',
  'new_guest',
  'new_host',
])('keeps replied work open when the ordinary completion proof is absent or changed: %s', async kind => {
  await ordinaryReview(
    kind === 'host_action' ? 'host_action' : kind === 'reason_uncertain' ? 'uncertain' : 'faq_missing',
  )
  const provider = hostMatcher(
    [['unanswered', 'uncertain', 'context'].includes(kind) ? kind : 'answered'],
    kind === 'coverage_below_threshold' ? 0.89 : 0.94,
  )
  await matchStoredHostReplies(local, c, 'host-notice', provider, await intakeScope(local))
  if (kind === 'source_changed') {
    const item = await inbox(local, ids.tenant, ids.item)
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), { ...content, draft: 'A new unsent edit.' }), item.id)
      .run()
  }
  if (kind === 'version_changed')
    await env.DB.prepare('UPDATE properties SET config_revision=config_revision+1 WHERE id=?').bind(ids.property).run()
  if (kind === 'new_guest') await guest('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', at + 20000)
  if (kind === 'new_host') await host('Please ignore that. We must check again.', 'retraction', at + 20000)
  expect(await reconcileAnsweredLineInquiry(local, await inbox(local, ids.tenant, ids.item))).toBe(false)
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected'")).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
})
it.each(['host_action', 'uncertain', 'faq_missing', 'context'] as const)(
  'retains a second part unless context coverage agrees with its current reason: %s',
  async reason => {
    await ordinaryReview(['faq_missing', reason], 'What time is checkout? Please repair the heater.')
    await matchStoredHostReplies(
      local,
      c,
      'host-notice',
      hostMatcher(['answered', 'context']),
      await intakeScope(local),
    )
    await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
    expect((await inbox(local, ids.tenant, ids.item)).status).toBe(reason === 'context' ? 'closed' : 'review')
  },
)
it.each(['information', 'uncertain'] as const)(
  'matches an earlier-arriving host notice after the guest is saved outside missing/partial FAQ: %s',
  async request => {
    // Gmail Date headers have second precision. Keep the fixture's order stable across a second boundary.
    const now = Math.floor(Date.now() / 1000) * 1000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    await host('Please see the network card.', 'earlier-arrival', now - 1000)
    const provider = await syncMail(verifiedNotification('What is the Wi-Fi password?'), undefined, request)
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    expect(['missing', 'partial']).not.toContain(content.faqResolution?.kind)
    expect(
      provider.requests.some(
        r =>
          r.url.includes('typesafe') && Object.keys(JSON.parse(r.body).questions).some(k => k.startsWith('coverage_')),
      ),
    ).toBe(true)
    expect(await hostReplyCandidate(local, item)).toMatchObject({ assessed: true })
    expect(provider.sends).toHaveLength(0)
  },
)
it('counts received replies separately from undetected replies in the same retained work scope', async () => {
  await ordinaryReview('host_action')
  const candidate = await hostReplyCandidate(local, await inbox(local, ids.tenant, ids.item))
  expect(candidate).toMatchObject({ assessed: false, receivedAt: expect.any(Number) })
  expect((await responseSummary(local, ids.tenant, 7)).counts).toMatchObject({
    open: 1,
    replyUndetected: 0,
    replyAwaitingConfirmation: 1,
  })
  expect((await intakeStatus(local, auth)).inbox).toMatchObject({
    open: 1,
    replyUndetected: 0,
    replyAwaitingConfirmation: 1,
  })
  await guest('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', at + 20000)
  expect((await responseSummary(local, ids.tenant, 7)).counts).toMatchObject({
    open: 2,
    replyUndetected: 1,
    replyAwaitingConfirmation: 1,
  })
  await env.DB.prepare("UPDATE connections SET status='disconnected' WHERE id=?").bind(c.id).run()
  expect((await responseSummary(local, ids.tenant, 7)).counts).toMatchObject({
    open: 2,
    replyUndetected: 2,
    replyAwaitingConfirmation: 0,
  })
})

it('keeps full host coverage open until the independent confirmation work is completed', async () => {
  await ordinaryReview()
  await mutateSharedWork(local, auth, ids.item, {
    action: 'claim',
    expectedRevision: 0,
    note: 'Verify the submitted registration.',
  })
  await matchStoredHostReplies(local, c, 'host-notice', hostMatcher(['answered']), await intakeScope(local))
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  await mutateSharedWork(local, auth, ids.item, { action: 'complete', expectedRevision: 1 })
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('closed')
})
it('atomically preserves confirmation work added immediately before automatic completion', async () => {
  await ordinaryReview()
  await matchStoredHostReplies(local, c, 'host-notice', hostMatcher(['answered']), await intakeScope(local))
  let raced = false
  local.DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'withSession')
        return (...args: Parameters<D1Database['withSession']>) => {
          const session = target.withSession(...args)
          return new Proxy(session, {
            get(s, method) {
              if (method === 'batch')
                return async (statements: Parameters<typeof s.batch>[0]) => {
                  if (!raced) {
                    raced = true
                    await mutateSharedWork({ ...local, DB: env.DB }, auth, ids.item, {
                      action: 'save',
                      expectedRevision: 0,
                      note: 'Check the documents.',
                    })
                  }
                  return s.batch(statements)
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
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect(raced).toBe(true)
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected'")).toBe(0)
})
it('atomically keeps the original and a concurrently arriving guest question open', async () => {
  await ordinaryReview()
  await matchStoredHostReplies(local, c, 'host-notice', hostMatcher(['answered']), await intakeScope(local))
  let raced = false
  local.DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'withSession')
        return (...args: Parameters<D1Database['withSession']>) => {
          const session = target.withSession(...args)
          return new Proxy(session, {
            get(s, method) {
              if (method === 'batch')
                return async (statements: Parameters<typeof s.batch>[0]) => {
                  if (!raced) {
                    raced = true
                    await guest('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', at + 20000)
                  }
                  return s.batch(statements)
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
  await reconcileInboxHostReply(local, await inbox(local, ids.tenant, ids.item))
  expect(raced).toBe(true)
  expect((await inbox(local, ids.tenant, ids.item)).status).toBe('review')
  expect((await inbox(local, ids.tenant, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).status).toBe('draft_only')
  expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_detected'")).toBe(0)
})

it('does not alert on latest thanks after an older passport-related host reply in a proven digest', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  local.LINE_AUDIT_EMAIL = 'owner@example.test'
  const html = verifiedNotification('Can we check in now?').replace(
    '<p>Can we check in now?</p>',
    '<p>Can we check in now?</p><h2>Synthetic Host</h2><p>Host</p><p>Thank you for your passport information. Early check-in is allowed.</p><h2>GuestName</h2><p>Guest</p><p>Thank you!</p>',
  )
  const p = await syncMail(html, undefined, 'no_request')
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
  expect(row.reason).toBe('no_request_detected')
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM line_delivery_reports').first())?.n).toBe(0)
  expect(noExternalWork(p).every(r => r.url.includes('api.typesafe.ai'))).toBe(true)
})
it('fresh proven guest digest reaches question admission while an injected sender never does', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const html = verifiedNotification('What is the Wi-Fi password?').replace(
    '<p>What is the Wi-Fi password?</p>',
    '<p>What is the Wi-Fi password?</p><h2>GuestName</h2><p>Guest</p><p>Thank you!</p>',
  )
  await syncMail(html, undefined, 'information')
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
  expect(row.reason).not.toBe('mail_context_ambiguous')
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(structuredViews(content.body, content.structure)).toMatchObject({ verified: true, automationReady: true })
  expect(content.notificationIntent?.answer.choice).toBe('attention')
})

// A short reply read together with the host message it answers (2026-10-30: "yes, I would like to borrow it").
type JevSpec = Record<'notification_intent' | 'speech_act' | 'guest_resolution', [string, number]>
const FIRST_LOOK: JevSpec = {
  notification_intent: ['attention', 0.9],
  speech_act: ['social_update', 0.6],
  guest_resolution: ['open_or_absent', 0.97],
}
const WITH_HOST: JevSpec = {
  notification_intent: ['attention', 0.99],
  speech_act: ['attention', 0.9],
  guest_resolution: ['open_or_absent', 0.97],
}
function jevAnswer(body: string, spec: Record<string, [string, number]>) {
  const q = JSON.parse(body).questions as Record<string, { criteria: Record<string, string> }>
  return Response.json({
    model: 'jev-1.13.0',
    usage: { input_tokens: 1, output_tokens: 0 },
    answers: Object.fromEntries(
      Object.entries(q).map(([id, raw]) => {
        const keys = Object.keys(raw.criteria),
          [choice, p] = spec[id as keyof JevSpec],
          n = keys.length,
          rest = Math.round(((1 - p) / (n - 1)) * 100) / 100
        return [
          id,
          {
            type: 'choice',
            choice,
            confidence: Math.round(((n * p - 1) / (n - 1)) * 100) / 100,
            probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? p : rest])),
          },
        ]
      }),
    ),
  })
}
const OFFER = 'Hi GuestName, I can arrange a baby cot at no charge. Would you like one? The key box code is 4821.'
function replyCalls() {
  const calls: { withHost: boolean; body: string }[] = []
  const intercept = (body: string) => {
    const parsedBody = JSON.parse(body)
    if (!('notification_intent' in parsedBody.questions)) return undefined
    const withHost = 'host_previous_message' in parsedBody.state
    calls.push({ withHost, body })
    return jevAnswer(body, withHost ? WITH_HOST : FIRST_LOOK)
  }
  return { calls, intercept }
}
async function storedItem() {
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<import('../src/managed/types').Inbox>())!
  return { row, content: (await open(local, inboxAad(row), row.content_cipher!)) as Content }
}
it('reads a short reply with the host message it answers, sends it masked, and alerts without a reference reply', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await host(OFFER, 'host-offer', at - 60000)
  const { calls, intercept } = replyCalls()
  await syncMail(verifiedNotification('はい、ぜひお願いします。'), undefined, 'information', intercept)
  expect(calls.map(c => c.withHost)).toEqual([false, true])
  const sent = JSON.parse(calls[1].body)
  expect(sent.state.host_previous_message).toContain('baby cot')
  expect(JSON.stringify(sent)).not.toMatch(/4821|GuestName/)
  const { row, content } = await storedItem()
  expect(content.notificationIntentInContext?.hostContext.chars).toBeGreaterThan(10)
  expect(JSON.stringify(content.notificationIntentInContext)).not.toContain('baby cot')
  const prepared = await prepareInquiryNotification(local, row, content)
  expect(prepared).toMatchObject({ decision: 'reference', referenceEligible: false, reference: null })
})
it.each([
  ['reaction', '聽起來得換幾次旅館，真不方便。', 'no_request', 'social_update', 0.99, 'no_request_detected', 'ignore'],
  [
    'reaction without a matching FAQ',
    '照這樣要換好幾間旅館，太麻煩了。',
    'no_request',
    'social_update',
    0.99,
    'no_request_detected',
    'ignore',
  ],
  [
    'request',
    '這樣太不方便了，請幫我們找另一間旅館。',
    'attention',
    'attention',
    0.99,
    'host_context_request',
    'reference',
  ],
  [
    'uncertain',
    '聽起來得換幾次旅館，真不方便。',
    'no_request',
    'social_update',
    0.9,
    'semantic_faq_unclear',
    'operator',
  ],
  ['current problem', '我們到門口了，但進不去。', 'attention', 'attention', 0.99, 'host_context_request', 'reference'],
] as const)(
  'routes a booking follow-up by actual remaining work: %s',
  async (scenario, text, intent, act, probability, reason, decision) => {
    await seedRoutedLine(local)
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    await host(
      'The first night you requested is already booked. The other nights are available.',
      'host-availability',
      at - 60000,
    )
    const provider = await syncMail(verifiedNotification(text), undefined, 'information', body => {
      const { questions, state } = JSON.parse(body)
      if ('notification_intent' in questions) {
        if (!('host_previous_message' in state)) return jevAnswer(body, FIRST_LOOK)
        expect(state.host_previous_message).toContain('already booked')
        return jevAnswer(body, {
          notification_intent: [intent, probability],
          speech_act: [act, probability],
          guest_resolution: ['open_or_absent', 0.99],
        })
      }
      if ('request_scope' in questions && 'injection' in questions)
        return jevAnswer(
          body,
          Object.fromEntries(
            Object.keys(questions).map(key => [
              key,
              key === 'request_scope'
                ? ['no_request', 0.86]
                : key === 'injection'
                  ? ['absent', 1]
                  : ['unrelated', scenario === 'reaction without a matching FAQ' ? 1 : 0.94],
            ]),
          ),
        )
    })
    const { row, content } = await storedItem()
    expect(row.reason).toBe(reason)
    expect(content.draft).toBe('')
    expect((await prepareInquiryNotification(local, row, content)).decision).toBe(decision)
    expect(await count("SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line'")).toBe(
      Number(decision === 'reference'),
    )
    if (decision === 'ignore') {
      expect(await count('SELECT COUNT(*) AS n FROM notification_events')).toBe(0)
      expect(noExternalWork(provider).every(r => r.url.includes('api.typesafe.ai'))).toBe(true)
    }
  },
)
it('keeps the first judgment when there is no host message or the contextual call fails', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const none = replyCalls()
  await syncMail(verifiedNotification('はい、ぜひお願いします。'), undefined, 'information', none.intercept)
  expect(none.calls.map(c => c.withHost)).toEqual([false])
  expect((await storedItem()).content.notificationIntentInContext).toBeUndefined()
  await env.DB.exec('DELETE FROM inbox')
  await host(OFFER, 'host-offer', at - 60000)
  const failing = replyCalls()
  await syncMail(verifiedNotification('はい、ぜひお願いします。'), undefined, 'information', body =>
    JSON.parse(body).state && 'host_previous_message' in JSON.parse(body).state
      ? new Response('', { status: 400 })
      : failing.intercept(body),
  )
  const { row, content } = await storedItem()
  expect(content.notificationIntentInContext).toBeUndefined()
  expect(content.notificationIntent).toBeDefined()
  expect(row.status).not.toBe('closed')
})
it('checks a short thanks with the previous host message and keeps a contextual no-request silent', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await host(OFFER, 'host-offer', at - 60000)
  const calls: string[] = []
  await syncMail(verifiedNotification('謝謝，收到資料了。'), undefined, 'no_request', body => {
    if ('notification_intent' in JSON.parse(body).questions) calls.push(body)
    return undefined
  })
  expect(calls).toHaveLength(2)
  expect(JSON.parse(calls[0]).state.host_previous_message).toBeUndefined()
  expect(JSON.parse(calls[1]).state.host_previous_message).toContain('baby cot')
  expect((await storedItem()).row.reason).toBe('no_request_detected')
})
it('recovers a short acceptance even when the standalone judgment confidently says no request', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await host(OFFER, 'host-offer', at - 60000)
  const dismissed: JevSpec = {
    notification_intent: ['no_request', 0.99],
    speech_act: ['social_update', 0.99],
    guest_resolution: ['open_or_absent', 0.99],
  }
  const calls: boolean[] = []
  await syncMail(verifiedNotification('Sure!'), undefined, 'no_request', body => {
    const b = JSON.parse(body)
    if (!('notification_intent' in b.questions)) return undefined
    const withHost = 'host_previous_message' in b.state
    calls.push(withHost)
    return jevAnswer(body, withHost ? WITH_HOST : dismissed)
  })
  expect(calls).toEqual([false, true])
  const { row, content } = await storedItem()
  expect(row.reason).toBe('host_context_request')
  expect(await prepareInquiryNotification(local, row, content)).toMatchObject({
    decision: 'reference',
    referenceEligible: false,
    reference: null,
  })
  expect(content.draft).toBe('')
})
it.each(['写真を送信しました', '「追加タオルを用意しましょうか？」に👍がつきました。'])(
  'keeps passive provider wrappers silent even when a host offer exists: %s',
  async text => {
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    await host(OFFER, 'host-offer', at - 60000)
    const provider = await syncMail(verifiedNotification(text), undefined, 'no_request')
    expect((await storedItem()).row.reason).toBe('no_request_detected')
    expect(noExternalWork(provider)).toEqual([])
  },
)
it.each(['standalone', 'contextual'])(
  'keeps a failed %s check as visible work without an unproven LINE alert',
  async phase => {
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    await host(OFFER, 'host-offer', at - 60000)
    const provider = await syncMail(verifiedNotification('Thanks for asking.'), undefined, 'no_request', body => {
      const parsed = JSON.parse(body)
      if (!('notification_intent' in parsed.questions)) return undefined
      return phase === 'standalone' || 'host_previous_message' in parsed.state
        ? new Response('', { status: 400 })
        : undefined
    })
    const { row, content } = await storedItem()
    expect(row).toMatchObject({ reason: 'notification_context_unavailable', status: 'review' })
    expect(content.notificationIntentInContext).toBeUndefined()
    expect(noExternalWork(provider).some(r => /api\.line|\/messages\/send|\/drafts/.test(r.url))).toBe(false)
  },
)
it('uses only the latest host message sent before the guest message in the same conversation within seven days', async () => {
  const guestContent = parsed('はい、ぜひお願いします。')
  const read = () => previousHostMessage(local, ids.tenant, guestContent, 'Synthetic House')
  expect(await read()).toBeNull()
  await host('Old offer: late checkout is possible.', 'host-old', at - 8 * 86400000)
  expect(await read()).toBeNull()
  await host('Hi GuestName, would you like a baby cot?', 'host-before', at - 120000)
  expect(await read()).toContain('baby cot')
  expect(await read()).not.toContain('GuestName')
  await host('Newer text after the guest message.', 'host-after', at + 60000)
  expect(await read()).toContain('baby cot')
  await host('A later unrelated greeting.', 'host-latest', at - 30000)
  expect(await read()).toContain('later unrelated greeting')
  expect(await previousHostMessage(local, ids.tenant, { ...guestContent, authenticated: false })).toBeNull()
  expect(
    await previousHostMessage(local, ids.tenant, {
      ...guestContent,
      airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/111',
    }),
  ).toBeNull()
})

// 2026-11-12: the FAQ judgment failed (jev_input_limit) and the guest message reached only the
// operator, never asked whether it needed the host. The separate question check now still runs.
const faqRequest = (body: string) => 'approved_sources' in (JSON.parse(body).state ?? {})
const failFaq = (calls: string[]) => (body: string) => {
  if (!faqRequest(body)) return undefined
  calls.push(body)
  return new Response('', { status: 503 })
}
const decisionAudit = async () =>
  JSON.parse(
    (await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='decision'").first<{
      decision_json: string
    }>())!.decision_json,
  )
it('still alerts the host to a question after the FAQ judgment fails, and keeps the failure in the audit', async () => {
  await seedRoutedLine(local)
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const faqCalls: string[] = []
  await syncMail(
    verifiedNotification('Can we leave our bags before check-in?'),
    undefined,
    'information',
    failFaq(faqCalls),
  )
  expect(faqCalls.length).toBeGreaterThan(0)
  const { row, content } = await storedItem()
  expect(row.reason).toBe('jev_unavailable')
  expect(content.notificationIntent?.answer.choice).toBe('attention')
  expect((await prepareInquiryNotification(local, row, content)).decision).toBe('reference')
  expect(await count("SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line'")).toBe(1)
  expect((await decisionAudit()).jevFailure).toBe('jev_api_failed:http_503')
})
it('keeps a thanks silent after the FAQ judgment fails, while the audit still records the failure', async () => {
  await seedRoutedLine(local)
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const faqCalls: string[] = []
  await syncMail(verifiedNotification('Thank you, see you tonight.'), undefined, 'no_request', failFaq(faqCalls))
  expect(faqCalls.length).toBeGreaterThan(0)
  const { row } = await storedItem()
  expect(row.reason).toBe('no_request_detected')
  expect(await count("SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line'")).toBe(0)
  expect((await decisionAudit()).jevFailure).toBe('jev_api_failed:http_503')
})
it.each([
  { text: 'Could we do that?', decision: 'operator', line: 0 },
  { text: 'Can we leave our bags before check-in?', decision: 'reference', line: 1 },
])('knows which requests can reach LINE when both model checks fail: $text', async ({ text, decision, line }) => {
  await seedRoutedLine(local)
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await syncMail(verifiedNotification(text), undefined, 'information', () => new Response('', { status: 503 }))
  const { row, content } = await storedItem()
  expect(row.reason).toBe('jev_unavailable')
  expect(content.notificationIntent).toBeUndefined()
  expect((await prepareInquiryNotification(local, row, content)).decision).toBe(decision)
  expect(await count("SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line'")).toBe(line)
  expect((await decisionAudit()).jevFailure).toBe('jev_api_failed:http_503')
})

// 2026-11-12: the beta intake replaces the property name with a longer placeholder before sending, and FAQ
// batches sized without that grew past the request limit (jev_input_limit).
it('sizes FAQ batches for the minimized requests the beta intake sends', async () => {
  await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
  for (let i = 0; i < 24; i++)
    await env.DB.prepare(
      "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,'en','amenities',?,?,0,?,?)",
    )
      .bind(
        ids.tenant,
        ids.property,
        'named_' + i,
        JSON.stringify(['front desk']),
        'Ask at the House desk. '.repeat(85) + i,
        ids.user,
        Date.now(),
      )
      .run()
  const faqBodies: string[] = []
  await syncMail(verifiedNotification('Must we climb the steps to reach our room?'), undefined, 'information', body => {
    if (faqRequest(body)) faqBodies.push(body)
    return undefined
  })
  const { row } = await storedItem()
  expect(row.reason).not.toBe('jev_unavailable')
  expect((await decisionAudit()).jevFailure).toBeUndefined()
  const batches = faqBodies.map(b => JSON.parse(b)).filter(b => !b.state.proposed_reply)
  expect(batches.flatMap(b => b.state.approved_sources.map((s: { id: string }) => s.id))).toHaveLength(24)
  expect(JSON.stringify(batches[0].state)).toContain('[person-or-property]')
  expect(Math.max(...faqBodies.map(b => new TextEncoder().encode(b).length))).toBeLessThanOrEqual(24000)
})
