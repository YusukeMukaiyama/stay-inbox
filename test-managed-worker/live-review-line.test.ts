import { notificationMonth, recipientAad, recipientLineAad } from '../src/managed/notification-settings'
import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MailboxCoordinator } from '../src/managed/mailbox'
import worker from '../src/managed/index'
import {
  cfg,
  ids,
  seed,
  mockProviders,
  req,
  betaEnv,
  seedRoutedLine,
  dispatchRoutedLine,
  routedLineRecipientId,
  intakeScope,
  updateIntake,
  verifiedNotification,
  type Classification,
} from './fixtures'
import { hash, open, seal, inboxAad } from '../src/managed/crypto'
import { CONVERSATION_DAILY_JUDGMENTS, CONVERSATION_DAILY_LIMIT_REASON, reserveLive } from '../src/managed/live-review'
import { airbnbConversation } from '../src/managed/host-reply-matching'
import type { ManagedEnv, Inbox, Content } from '../src/managed/types'
import { jevRetry, JEV_MESSAGE_CALL_LIMIT } from '../src/managed/jev'
import { parseAirbnbEmail } from '../src/parser'
import { NOTIFICATION_BODY_MAX_CHARS } from '../src/managed/notification-structure'
import { notificationIntentViews } from '../src/managed/notification-intent'

let local: ManagedEnv, now: number
const target = 'U' + 'a'.repeat(32)
beforeEach(async () => {
  await seed('draft_only')
  now = Math.floor(Date.now() / 1000)
  local = await betaEnv()
  await seedRoutedLine(local)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
function providers(
  options: {
    body?: string
    lineStatus?: number
    accepted?: boolean
    rawFailure?: boolean
    date?: number
    label?: string
    jevFailure?: boolean
    complete?: number
    risks?: Record<string, number>
    request?: Classification['request']
  } = {},
) {
  const p = mockProviders({
      historyMessage: true,
      body: options.body,
      jevFailure: options.jevFailure,
      classification: { complete: options.complete, risks: options.risks, request: options.request },
    }),
    original = p.mock.getMockImplementation()!,
    line: { key: string; body: string }[] = []
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.origin === 'https://api.line.me') {
      if (url.pathname.endsWith('/quota')) return Response.json({ type: 'limited', value: 200 })
      if (url.pathname.endsWith('/quota/consumption')) return Response.json({ totalUsage: 0 })
      line.push({ key: request.headers.get('x-line-retry-key') ?? '', body: await request.text() })
      return new Response('PRIVATE_PROVIDER_ERROR', {
        status: options.lineStatus ?? 200,
        headers: options.accepted ? { 'x-line-accepted-request-id': 'accepted-request' } : {},
      })
    }
    if (options.rawFailure && url.searchParams.get('format') === 'raw') return new Response('', { status: 503 })
    const response = await original(input, init)
    if (url.pathname.endsWith('/messages/gmail-message')) {
      const m = (await response.json()) as Record<string, unknown>
      m.internalDate = String((options.date ?? now) * 1000)
      m.labelIds = [options.label ?? 'INBOX']
      return Response.json(m)
    }
    return response
  })
  return { ...p, line }
}
const sync = async () => {
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  if (result.ok) await dispatchRoutedLine(local)
  return result
}
it('receives new labelled mail, judges with Jev, saves an approved draft and sends only one LINE notification', async () => {
  const p = providers()
  expect(await sync()).toEqual({ ok: true })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  expect(row).toMatchObject({ status: 'draft_only', faq_id: 'wifi' })
  expect(await open(local, inboxAad(row), row.content_cipher!)).toMatchObject({
    draft: 'Wi-Fi: Guest / private-password',
    draftSource: 'template',
    // Read from Airbnb's own reply button in the authenticated notification.
    airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
  })
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(2)
  expect(p.line).toHaveLength(1)
  expect(p.line[0].key).toMatch(/^[a-f0-9-]{36}$/)
  expect(JSON.parse(p.line[0].body)).toMatchObject({
    to: target,
    messages: [{ type: 'flex', contents: { type: 'bubble' } }],
  })
  // The reply remains the first action and the link comes from the authenticated notification.
  const buttons = (
    JSON.parse(p.line[0].body) as {
      messages: { contents: { footer: { contents: { action: Record<string, string> }[] } } }[]
    }
  ).messages[0].contents.footer.contents.map(b => b.action)
  expect(buttons[0]).toEqual({
    type: 'clipboard',
    label: 'ゲスト向け返信をコピー',
    clipboardText: 'Wi-Fi: Guest / private-password',
  })
  expect(buttons.slice(1)).toEqual([
    {
      type: 'uri',
      label: 'Airbnbで会話を開く',
      uri: 'https://www.airbnb.com/hosting/thread/999?openExternalBrowser=1',
    },
  ])
  expect(p.line[0].body).toContain('private-password')
  expect(p.line[0].body).not.toContain('relay@reply.airbnb.com')
  expect(p.line[0].body).not.toContain('GuestName')
  expect(p.sends).toEqual([])
  expect(p.requests.some(r => /\/drafts/.test(r.url))).toBe(false)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'accepted',
    attempts: 1,
  })
  expect(await env.DB.prepare('SELECT payload_cipher FROM notification_batches').first()).toEqual({
    payload_cipher: null,
  })
  expect((await env.DB.prepare('SELECT metric,value FROM live_review_budgets ORDER BY metric').all()).results).toEqual([
    { metric: 'jev', value: 2 },
    { metric: 'reads', value: 1 },
  ])
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual({ used: 1 })
  expect(JSON.stringify((await env.DB.prepare('SELECT * FROM audit_events').all()).results)).not.toMatch(
    /private-password|synthetic-line-token|GuestName|PRIVATE_PROVIDER_ERROR/,
  )
})
// The synthetic notification's Airbnb conversation (thread 999, listing 123).
const conversationUsage = async () => {
  const key = await airbnbConversation({
    authenticated: true,
    airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
    listingId: '123',
  } as Content)
  return { bucket: new Date().toISOString().slice(0, 10), metric: 'conversation:' + key }
}
async function fillConversationAllowance() {
  const { bucket, metric } = await conversationUsage()
  await env.DB.prepare('INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,?)')
    .bind(ids.tenant, bucket, metric, CONVERSATION_DAILY_JUDGMENTS)
    .run()
}
it('counts each new message of a conversation against its daily allowance', async () => {
  providers()
  expect(await sync()).toEqual({ ok: true })
  const { bucket, metric } = await conversationUsage()
  expect(
    await env.DB.prepare('SELECT value FROM usage WHERE tenant_id=? AND bucket=? AND metric=?')
      .bind(ids.tenant, bucket, metric)
      .first(),
  ).toEqual({ value: 1 })
})
it('holds a conversation over its daily allowance for review without AI or LINE, and tells the operator once', async () => {
  const operator = crypto.randomUUID(),
    email = 'operator@example.test'
  local = {
    ...local,
    NOTIFICATION_EMAIL: { send: vi.fn(async () => ({ messageId: 'synthetic-mail' })) },
    NOTIFICATION_EMAIL_FROM: 'notify@example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify([email]),
  }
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
  await fillConversationAllowance()
  const p = providers()
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  expect(row).toMatchObject({ status: 'review', reason: CONVERSATION_DAILY_LIMIT_REASON, urgent: 0 })
  expect((await open(local, inboxAad(row), row.content_cipher!)) as Content).toMatchObject({ draft: '' })
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  expect(p.line).toHaveLength(0)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_delivery_reports').first()).toEqual({ n: 0 })
  expect((await env.DB.prepare('SELECT channel,reason,recipient_id FROM notification_batches').all()).results).toEqual([
    { channel: 'email', reason: 'quota', recipient_id: operator },
  ])
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='jev'").first()).toBeNull()
})
it('still notifies an urgent message in a conversation over its daily allowance', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await fillConversationAllowance()
  const p = providers({ body: 'I lost the key and cannot enter', request: 'no_request' })
  expect(await sync()).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT status,reason,urgent FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'danger_tripwire',
    urgent: 1,
  })
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  expect(p.line).toHaveLength(1)
  expect(p.line[0].body).toContain('至急確認')
})
it('persists and displays pending FAQ coverage past part 16 after normal intake', async () => {
  const parts = Array.from({ length: 20 }, (_, i) => `What is the Wi-Fi password for device ${i + 1}?`)
  const p = providers({ body: parts.join(' '), complete: 0 })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  expect(row).toMatchObject({ status: 'review', reason: 'supported_review' })
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  const indexes = parts.map((_, i) => i)
  expect(content.faqResolution).toMatchObject({ kind: 'partial', pendingParts: indexes })
  expect(content.replySupport?.reviewParts).toEqual(indexes)
  const response = await req('/api/inbox')
  expect(response.ok).toBe(true)
  const listed = (await response.json()) as {
    resolution: { questions: string[] }
    evidence: { reviewQuestions: string[] }
  }[]
  expect(listed[0].resolution.questions).toEqual(parts)
  expect(listed[0].evidence.reviewQuestions).toEqual(parts)
  const jevCalls = p.requests.filter(r => r.url.includes('typesafe'))
  expect(jevCalls.length).toBeLessThanOrEqual(12)
  expect(jevCalls.every(r => new TextEncoder().encode(r.body).length <= 24000)).toBe(true)
  expect(p.sends).toEqual([])
})
it('routes a verified urgent guest notice without waiting for the optional intent model', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const p = providers({ body: 'I lost the key and cannot enter', request: 'no_request' })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(row).toMatchObject({ status: 'review', reason: 'danger_tripwire', urgent: 1 })
  expect(content.notificationIntent).toBeUndefined()
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  expect(p.line).toHaveLength(1)
  expect(p.line[0].body).toContain('至急確認')
  expect(p.sends).toEqual([])
})
it('retains the independent notification slot when the FAQ stage retries', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const p = providers({ body: 'Is Wi-Fi available? '.repeat(130).trim() })
  const base = p.mock.getMockImplementation()!
  const attempts: ('faq' | 'intent')[] = []
  let retry = true
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    if (new URL(request.url).hostname === 'api.typesafe.ai') {
      const { questions } = await request.json<{ questions: Record<string, unknown> }>()
      const intent = 'notification_intent' in questions
      attempts.push(intent ? 'intent' : 'faq')
      if (retry && !intent) {
        retry = false
        return new Response('', { status: 503 })
      }
    }
    return base(input, init)
  })
  const delays = jevRetry.delaysMs
  jevRetry.delaysMs = [0, 0]
  try {
    expect(await sync()).toEqual({ ok: true })
  } finally {
    jevRetry.delaysMs = delays
  }
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(row.reason).toBe('ai_message_call_limit')
  expect(attempts).toHaveLength(JEV_MESSAGE_CALL_LIMIT)
  expect(attempts.at(-1)).toBe('intent')
  expect(content.notificationIntent?.answer.choice).toBe('attention')
  expect(content.draft).toBe('')
  expect(p.line).toHaveLength(1)
  expect(p.sends).toEqual([])
})
it('uses semantic planning for verified source over the former 4,000-character limit', async () => {
  const p = providers({ body: 'x'.repeat(4200) + ' Could you provide the Wi-Fi password?' })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  expect(row).toMatchObject({ status: 'draft_only', faq_id: 'wifi' })
  expect(p.requests.filter(r => r.url.includes('typesafe')).length).toBeGreaterThan(0)
  expect(p.sends).toEqual([])
})
it('retains a preview for an overlong source, records the truncation and never judges the excerpt', async () => {
  const p = providers({ body: 'x'.repeat(8000) + ' Could you provide the Wi-Fi password?' })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(row).toMatchObject({ status: 'review', reason: 'message_truncated', urgent: 0 })
  expect(content.body).toHaveLength(8000)
  expect(content.structure?.warnings).toContain('context_truncated')
  expect(content.draft).toBe('')
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  expect(p.line).toHaveLength(0)
  expect(p.sends).toEqual([])
})
it('distinguishes a complete source at the storage ceiling from an unknown legacy excerpt', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const question = ' Could you provide the Wi-Fi password?'
  const initial = parseAirbnbEmail({ html: verifiedNotification('x' + question) }, { strict: true }).contextText!
  const body = 'x'.repeat(NOTIFICATION_BODY_MAX_CHARS - initial.length + 1) + question
  const p = providers({ body })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  const content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(content.body).toHaveLength(NOTIFICATION_BODY_MAX_CHARS)
  expect(content.fullContextAtLimit).toBe(true)
  expect(content.structure?.warnings).not.toContain('context_truncated')
  expect(notificationIntentViews({ ...content, fullContextAtLimit: undefined })).toBeNull()
  expect({
    usable: notificationIntentViews(content, true)?.verified,
    storedReason: row.reason,
    issues: content.structure?.issues,
    warnings: content.structure?.warnings,
  }).toMatchObject({ usable: true, storedReason: 'draft_only' })
  expect(content.notificationIntent?.answer.choice).toBe('attention')
  expect(row.status).toBe('draft_only')
  expect(p.line).toHaveLength(1)
  expect(p.sends).toEqual([])
})
// Production (semantic FAQ matching) answers the safe Wi-Fi part and leaves the refund
// for the owner; the card asks to decide the rest without quoting the guest.
it('answers the Wi-Fi part of a refund request and asks the owner to decide the rest', async () => {
  const p = providers({ body: 'Wi-Fi and a refund please' })
  expect(await sync()).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT status,reason,urgent FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'supported_review',
    urgent: 0,
  })
  expect(p.line).toHaveLength(1)
  for (const text of ['要確認の返信案です', '残りの質問への回答・可否を判断', 'Wi-Fi: Guest / private-password'])
    expect(p.line[0].body).toContain(text)
  expect(p.line[0].body).toContain('Wi-Fi and a refund please')
  expect(p.sends).toEqual([])
})
it.each([
  { body: 'I lost the key and cannot enter', urgent: true, heading: '至急確認', point: '鍵・入室の確認が必要' },
])(
  'notifies review without a partial factual answer or AI for $body, naming what the tripwire reacted to',
  async ({ body, urgent, heading, point }) => {
    const p = providers({ body })
    expect(await sync()).toEqual({ ok: true })
    expect(p.requests.filter(r => r.url.includes('typesafe'))).toEqual([])
    expect(p.line).toHaveLength(1)
    expect(await env.DB.prepare('SELECT urgent FROM inbox').first()).toEqual({ urgent: Number(urgent) })
    expect(p.line[0].body).toContain(heading)
    expect(p.line[0].body).not.toContain('private-password')
    // The verified guest original is shown, without a speculative factual answer.
    expect(p.line[0].body).toContain('確認すること')
    expect(p.line[0].body).toContain(point)
    expect(p.line[0].body).toContain(body)
    expect(p.line[0].body).not.toContain('refund please')
    const listed = (await (await req('/api/inbox')).json()) as { focus: { checks: string[] } | null }[]
    expect(listed[0].focus?.checks).toContain(point)
    expect(p.sends).toEqual([])
  },
)
it.each([
  {
    name: 'a ready draft',
    body: undefined,
    risks: undefined,
    reason: 'draft_only',
    shown: ['返信案ができました', 'Wi-Fiの接続情報', 'private-password'],
    hidden: ['確認すること'],
  },
  {
    name: 'a stop by the risk check',
    body: 'What is the Wi-Fi password? Could we arrive around noon instead?',
    risks: { reservation_change: 1 },
    reason: 'supported_review',
    shown: ['要確認の返信案です', 'Wi-Fiの接続情報', '確認すること', '残りの質問への回答・可否を判断'],
    hidden: ['reservation_change', 'supported_review'],
  },
])(
  'names the topic and what to decide for $name from the stored judgment',
  async ({ body, risks, reason, shown, hidden }) => {
    const p = providers({ body, risks })
    expect(await sync()).toEqual({ ok: true })
    expect(await env.DB.prepare('SELECT reason,urgent FROM inbox').first()).toEqual({ reason, urgent: 0 })
    expect(p.line).toHaveLength(1)
    for (const text of [...shown, 'メールは送信していません']) expect(p.line[0].body).toContain(text)
    for (const text of [...hidden, 'GuestName', 'relay@reply.airbnb.com']) expect(p.line[0].body).not.toContain(text)
    expect(p.sends).toEqual([])
  },
)
it('retries a timeout/server failure with the exact same payload/key after eviction, accepts a confirmed duplicate using one monthly reservation', async () => {
  const p = providers({ lineStatus: 503 })
  await sync()
  expect(p.line).toHaveLength(1)
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
  await evictDurableObject(env.MAILBOX.getByName(ids.connection))
  const q = providers({ lineStatus: 409, accepted: true })
  await sync()
  expect(q.line).toEqual(p.line)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'accepted',
    attempts: 2,
  })
  expect(q.requests.filter(r => r.url.includes('typesafe'))).toEqual([])
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual({ used: 1 })
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='line'").first()).toBeNull()
}, 15000)
it('retries LINE rate limits with the same payload and retry key', async () => {
  const first = providers({ lineStatus: 429 })
  await sync()
  expect(first.line).toHaveLength(1)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'pending',
    attempts: 1,
  })
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
  await evictDurableObject(env.MAILBOX.getByName(ids.connection))
  const second = providers({ accepted: true })
  await sync()
  expect(second.line).toEqual(first.line)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'accepted',
    attempts: 2,
  })
}, 15000)
it('leaves a historical mailbox counter unchanged during a LINE request and its retry', async () => {
  await updateIntake({ maxNotifications: 1 })
  await reserveLive(local, await intakeScope(local), 'line')
  const p = providers({ lineStatus: 503 })
  expect(await sync()).toEqual({ ok: true })
  expect(p.line).toHaveLength(1)
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
  await evictDurableObject(env.MAILBOX.getByName(ids.connection))
  const q = providers({ lineStatus: 409, accepted: true })
  expect(await sync()).toEqual({ ok: true })
  expect(q.line).toEqual(p.line)
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='line'").first()).toEqual({
    value: 1,
  })
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'accepted',
    attempts: 2,
  })
  expect(q.sends).toEqual([])
}, 15000)
it('retries an unconfirmed 409 as ambiguous with the same payload and retry key', async () => {
  const p = providers({ lineStatus: 409 })
  await sync()
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'pending',
    attempts: 1,
  })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
  await sync()
  expect(p.line).toHaveLength(2)
  expect(p.line[1]).toEqual(p.line[0])
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'pending',
    attempts: 2,
  })
})
it('stops before providers while the intake is paused or its window has expired', async () => {
  const p = providers()
  await updateIntake({ enabled: false })
  expect(await sync()).toEqual({ ok: true })
  await updateIntake({ enabled: true, before: now - 1 })
  expect(await sync()).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  expect(p.line).toEqual([])
})
it('stops before body retrieval when the 10-read cap is consumed', async () => {
  const scope = await intakeScope(local)
  for (let i = 0; i < 10; i++) await reserveLive(local, scope, 'reads')
  const p = providers({ rawFailure: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='reads'").first()).toEqual({
    value: 10,
  })
  expect(p.mock.mock.calls.filter(([u]) => String(u).includes('format=raw'))).toHaveLength(0)
  expect(p.line).toEqual([])
})
it('counts a failed body retrieval and preserves review without an answerless LINE', async () => {
  const p = providers({ rawFailure: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await sync()).toEqual({ ok: true })
  expect(p.mock.mock.calls.filter(([u]) => String(u).includes('format=raw'))).toHaveLength(1)
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'live_mail_unavailable',
  })
  expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='reads'").first()).toEqual({
    value: 1,
  })
  expect(p.line).toHaveLength(0)
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toEqual([])
})
it.each([{ date: 1 }, { label: 'SPAM' }])('does not read old or out-of-label bodies: %j', async options => {
  const p = providers(options)
  expect(await sync()).toEqual({ ok: true })
  expect(p.mock.mock.calls.filter(([u]) => String(u).includes('format=raw'))).toEqual([])
  expect((await env.DB.prepare('SELECT * FROM live_review_budgets').all()).results).toEqual([])
  expect(p.line).toEqual([])
})
it('stops at the Jev cap and preserves review while withholding answerless LINE', async () => {
  await updateIntake({ maxJevCalls: 1 })
  const p = providers()
  expect(await sync()).toEqual({ ok: true })
  expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(1)
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'ai_quota_exhausted',
  })
  expect(p.line).toHaveLength(0)
})
it.each(['What is the Wi-Fi password?', 'Wi-Fiのパスワードを教えてください。'])(
  'delivers a verified direct question at the AI cap as a held LINE card: %s',
  async body => {
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    await updateIntake({ maxJevCalls: 1 })
    expect(await reserveLive(local, await intakeScope(local), 'jev')).toBe(true)
    const p = providers({ body })
    expect(await sync()).toEqual({ ok: true })
    expect(p.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
      status: 'review',
      reason: 'ai_quota_exhausted',
    })
    const audit = await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='decision'").first<string>(
      'decision_json',
    )
    expect(JSON.parse(audit!)).toMatchObject({ notificationNeed: 'direct_question' })
    expect(p.line).toHaveLength(1)
    expect(p.line[0].body).toContain('判定保留')
    expect(p.line[0].body).toContain(body)
    expect(p.line[0].body).not.toMatch(/private-password|clipboardText/)
    expect(p.sends).toEqual([])
  },
)
it.each([
  'Thank you!',
  'What is the Wi-Fi password? I found it. Thank you!',
  'The host wrote "What is the Wi-Fi password?" in the instructions.',
  'Can I?',
  'We checked out. Thank you!',
])('does not route passive, resolved or ambiguous content at the AI cap: %s', async body => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  await updateIntake({ maxJevCalls: 1 })
  const p = providers({ body })
  expect(await sync()).toEqual({ ok: true })
  expect(p.line).toEqual([])
  expect(p.sends).toEqual([])
})
it.each([false, true])(
  'lets the notification judgment settle a direct question after a FAQ no-request (%s)',
  async available => {
    local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
    const p = providers({ body: 'What is the Wi-Fi password?', request: 'no_request' })
    const original = p.mock.getMockImplementation()!
    const intentCalls = vi.fn()
    p.mock.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (
        new URL(request.url).hostname === 'api.typesafe.ai' &&
        'notification_intent' in (await request.json<{ questions: Record<string, unknown> }>()).questions
      ) {
        intentCalls()
        if (!available) return new Response(null, { status: 400 })
      }
      return original(input, init)
    })
    expect(await sync()).toEqual({ ok: true })
    expect(intentCalls).toHaveBeenCalled()
    expect(await env.DB.prepare('SELECT reason FROM inbox').first('reason')).toBe(
      available ? 'no_request_detected' : 'direct_question_review',
    )
    expect(p.line).toHaveLength(available ? 0 : 1)
    expect(p.sends).toEqual([])
  },
)
it('holds answerless LINE on Jev failure without losing the saved review', async () => {
  const p = providers({ jevFailure: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'jev_unavailable',
  })
  expect(p.line).toHaveLength(0)
  expect(p.sends).toEqual([])
})
it('retries a failing Jev call twice, then records only the kind of failure in the decision audit', async () => {
  const p = providers({ jevFailure: true })
  expect(await sync()).toEqual({ ok: true })
  // The FAQ judgment and then the separate question check are each tried three times.
  const jev = p.requests.filter(r => r.url.includes('typesafe')),
    intent = jev.filter(r => 'notification_intent' in JSON.parse(r.body).questions)
  expect(jev).toHaveLength(6)
  expect(intent).toHaveLength(3)
  const audit = await env.DB.prepare("SELECT result,decision_json FROM audit_events WHERE event='decision'").first<{
    result: string
    decision_json: string
  }>()
  expect(audit!.result).toBe('jev_unavailable')
  expect(JSON.parse(audit!.decision_json).jevFailure).toBe('jev_api_failed:http_529')
  expect(audit!.decision_json).not.toMatch(/private-password|fictional|@/)
})
it('holds LINE for a new unbound thread without guessing the property', async () => {
  await env.DB.prepare('DELETE FROM thread_bindings').run()
  const p = providers()
  await sync()
  expect(await env.DB.prepare('SELECT property_id,reason FROM inbox').first()).toEqual({
    property_id: null,
    reason: 'property_confirmation_required',
  })
  const triage = p.requests.filter(r => r.url.includes('typesafe'))
  expect(triage).toHaveLength(1)
  expect(Object.keys(JSON.parse(triage[0].body).questions)).toEqual([
    'notification_intent',
    'speech_act',
    'guest_resolution',
  ])
  expect(JSON.parse(triage[0].body).state).not.toHaveProperty('approved_sources')
  expect(p.line).toHaveLength(0)
})
it('cancels pending delivery when its destination changes, without sending the old payload to the new user', async () => {
  const p = providers({ lineStatus: 503 })
  await sync()
  expect(p.line).toHaveLength(1)
  const newUser = 'U' + 'b'.repeat(32)
  await env.DB.prepare('UPDATE notification_recipients SET line_cipher=?,line_hash=? WHERE id=?')
    .bind(
      await seal(local, recipientLineAad(ids.tenant, routedLineRecipientId), newUser),
      await hash(newUser),
      routedLineRecipientId,
    )
    .run()
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
  const q = providers()
  await sync()
  expect(q.line).toEqual([])
  expect(await env.DB.prepare('SELECT state FROM notification_batches').first()).toEqual({ state: 'cancelled' })
})
it('exposes only scoped usage and the linked item, and rejects a recipient supplied to manual sync', async () => {
  const p = providers()
  await sync()
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  const get = (path: string) =>
    worker.fetch(
      new Request(cfg.APP_ORIGIN + path, {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      local,
    )
  const status = await (await get('/api/live-review')).json()
  expect(status).toMatchObject({
    enabled: true,
    lineEnabled: true,
    limits: { reads: 10, jev: 20, line: 10 },
    usage: { reads: 1, jev: 2, line: 0 },
    notifications: { pending: 0, accepted: 1, failed: 0 },
  })
  expect(JSON.stringify(status)).not.toMatch(/synthetic-line-token|private-password|Uaaaaaaaa/)
  expect(await (await get('/api/inbox/' + row.id)).json()).toMatchObject({
    id: row.id,
    content: { draft: 'Wi-Fi: Guest / private-password' },
  })
  const invalid = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/gmail/' + ids.connection + '/sync', {
      method: 'POST',
      headers: {
        cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': 'csrf-owner',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ to: target }),
    }),
    local,
  )
  expect(invalid.status).toBe(400)
  await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')")
    .bind(ids.other, ids.user)
    .run()
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
  expect((await get('/api/inbox/' + row.id)).status).toBe(404)
  expect(await (await get('/api/live-review')).json()).toMatchObject({ enabled: false })
  expect(p.line).toHaveLength(1)
})
it('reuses an accepted request after the final delivery audit fails, without changing the payload', async () => {
  await env.DB.exec(
    "CREATE TRIGGER deny_line_result BEFORE INSERT ON audit_events WHEN NEW.event='notification_delivery_result' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
  )
  const p = providers()
  await expect(sync()).rejects.toThrow('audit unavailable')
  expect(p.line).toHaveLength(1)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'pending',
    attempts: 1,
  })
  await env.DB.exec('DROP TRIGGER deny_line_result')
  const q = providers({ lineStatus: 409, accepted: true })
  expect(await sync()).toEqual({ ok: true })
  expect(q.line).toEqual(p.line)
  expect(await env.DB.prepare('SELECT state,attempts FROM notification_batches').first()).toEqual({
    state: 'accepted',
    attempts: 2,
  })
})
it('labels an available low-coverage template as a review draft, never as an automatic answer', async () => {
  const p = providers({ complete: 0.8 })
  await sync()
  expect(await env.DB.prepare('SELECT status,reason FROM inbox').first()).toEqual({
    status: 'review',
    reason: 'supported_review',
  })
  expect(p.line[0].body).toContain('要確認の返信案')
  expect(p.line[0].body).toContain('確認すること')
  expect(p.line[0].body).toContain('private-password')
  expect(p.sends).toEqual([])
})
it('stops LINE attempts at three while preserving one monthly reservation and the immutable retry key', async () => {
  const p = providers({ lineStatus: 503 })
  await sync()
  for (let i = 0; i < 3; i++) {
    await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
    await sync()
  }
  expect(p.line).toHaveLength(3)
  expect(p.line.every(v => v.key === p.line[0].key && v.body === p.line[0].body)).toBe(true)
  expect(await env.DB.prepare('SELECT state,attempts,payload_cipher FROM notification_batches').first()).toEqual({
    state: 'failed',
    attempts: 3,
    payload_cipher: null,
  })
  expect(await env.DB.prepare('SELECT used FROM notification_months').first()).toEqual({ used: 1 })
})
it('does not retry after the notification deadline and erases the encrypted delivery payload', async () => {
  providers({ lineStatus: 503 })
  await sync()
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0,expires_at=0').run()
  const q = providers()
  await sync()
  expect(q.line).toEqual([])
  expect(await env.DB.prepare('SELECT state,payload_cipher FROM notification_batches').first()).toEqual({
    state: 'failed',
    payload_cipher: null,
  })
})
it('keeps the saved draft when the account monthly LINE quota is already consumed', async () => {
  await env.DB.prepare(
    'INSERT INTO notification_months(account_key,month,used,stopped) SELECT account_key,?,180,1 FROM tenant_line_accounts WHERE tenant_id=?',
  )
    .bind(notificationMonth(), ids.tenant)
    .run()
  const p = providers()
  await sync()
  expect(p.line).toEqual([])
  expect(await env.DB.prepare('SELECT status FROM inbox').first()).toEqual({ status: 'draft_only' })
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_batches WHERE channel='line'").first('n')).toBe(0)
})

it('cancels a pending LINE retry when the saved inquiry becomes a non-request', async () => {
  const failed = providers({ lineStatus: 503 })
  await sync()
  expect(failed.line).toHaveLength(1)
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected',status='review'").run()
  await env.DB.prepare('UPDATE notification_batches SET next_attempt_at=0').run()
  const next = providers()
  await dispatchRoutedLine(local)
  expect(next.line).toHaveLength(0)
  expect(await env.DB.prepare('SELECT state FROM notification_batches').first()).toEqual({ state: 'cancelled' })
  expect(next.sends).toHaveLength(0)
})
