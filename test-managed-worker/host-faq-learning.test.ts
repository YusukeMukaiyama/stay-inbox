import { env } from 'cloudflare:workers'
import worker from '../src/managed/index'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { ids, seed, seedInbox, betaEnv, metadata, verifiedNotification, intakeScope, mockProviders } from './fixtures'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { connection, faqs, inbox, property } from '../src/managed/db'
import { guestMessageLink, saveHostNotice } from '../src/managed/host-replies'
import { recordHostFeedback, HOST_FEEDBACK_DAILY_LIMIT } from '../src/managed/host-feedback'
import { lineReportAttemptStatements, lineReportResultStatements } from '../src/managed/line-delivery-reports'
import { auditTenant } from '../src/managed/daily-audit'
import { notificationCard } from '../src/managed/line-presentation'
import { learnStoredHostReply } from '../src/managed/host-faq-learning'
import { hostFaqRetryObjectName, scheduleHostFaqLearning } from '../src/managed/host-faq-learning-jobs'
import { jevRetry } from '../src/managed/jev'
import { backfillHostFaq } from '../src/managed/host-faq-backfill'
import { hostFaqReview } from '../src/managed/host-faq-review'
import { open, seal, inboxAad } from '../src/managed/crypto'
import type { Content, ManagedEnv, Connection, Faq } from '../src/managed/types'
import { originalParts } from '../src/managed/question-analysis'
import { semanticCatalog, assessSemanticFaq, semanticFaqReply } from '../src/managed/semantic-faq'
import { evidenceReference } from '../src/managed/reply-evidence'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import { assessNotificationIntent } from '../src/managed/notification-intent'
import { MailboxCoordinator } from '../src/managed/mailbox'
import {
  reusablePlainText,
  assessFaqLearning,
  hostAnswerSpans,
  hasCondition,
} from '../src/managed/host-faq-learning-model'

let local: ManagedEnv, c: Connection, at: number
const question = 'Where should we leave used towels?'
const answer = 'Our standard checkout rule is to leave used towels in the bathroom basket.'
const japaneseAnswer = '当施設では、使用済みのタオルは浴室のかごに入れてください。'
function parsed(text: string, host = false): Content {
  const html = verifiedNotification(text).replace('<p>Guest</p>', host ? '<p>Co-host</p>' : '<p>Guest</p>')
  const p = parseAirbnbEmail({ html }, { strict: true })
  return {
    body: p.contextText!,
    draft: '',
    draftSource: 'none',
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
function meta(id: string, time: number) {
  const m = metadata(id, 'gmail-thread', time + 1000)
  m.payload!.headers!.push({ name: 'Date', value: new Date(time).toUTCString() })
  return m
}
async function prepare(
  text = question,
  reply = answer,
  resolution: 'missing' | 'unclear' | 'faq' | null = 'missing',
  replyAfter = 10000,
  schedule = false,
) {
  const content = {
    ...parsed(text),
    ...(resolution
      ? {
          faqResolution: {
            version: 'managed-semantic-faq-v1' as const,
            kind: resolution,
            guestLanguage: 'en' as const,
            replyLanguage: 'en' as const,
            pendingParts: originalParts(structuredViews(parsed(text).body, parsed(text).structure)).map((_x, i) => i),
          },
        }
      : {}),
  }
  await seedInbox('review', ids.item, 'guest-notice', at + 1000, content)
  const item = await inbox(local, ids.tenant, ids.item),
    link = await guestMessageLink(local, c, item, content, meta('guest-notice', at))
  if (link) await env.DB.batch([link])
  await saveHostNotice(
    local,
    c,
    parsed(reply, true),
    meta('host-notice', at + replyAfter),
    schedule ? await intakeScope(local) : undefined,
  )
  return item
}
function model(reuse = 'new', mutate?: () => Promise<void>, selectSpan?: (text: string) => boolean, language?: string) {
  return vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe('https://api.typesafe.ai/v1/systemone')
    const b = JSON.parse(String(init?.body))
    if (mutate) await mutate()
    return Response.json({
      model: 'jev-1.13.0',
      usage: { input_tokens: 1, output_tokens: 0 },
      answers: Object.fromEntries(
        Object.entries(b.questions).map(([id, q]) => {
          const options = (q as { criteria: Record<string, string> }).criteria
          const selected = id.startsWith('probe_')
            ? reuse === 'regression_fail'
              ? 'fail'
              : 'pass'
            : id === 'need'
              ? 'request'
              : id === 'quality'
                ? 'no_line'
                : id === 'issue'
                  ? 'unanswered'
                  : id.startsWith('answer_')
                    ? selectSpan
                      ? (b.state.answer_spans.find((a: { text: string }) => selectSpan(a.text))?.id ?? 'none')
                      : reuse === 'mixed'
                        ? 'span_' + Number(id.split('_')[1])
                        : b.state.parts.length > 1 && !/[?？]/u.test(b.state.parts[Number(id.split('_')[1])].text)
                          ? 'none'
                          : 'span_0'
                    : id.startsWith('category_')
                      ? 'checkout'
                      : id.startsWith('language')
                        ? (language ??
                          (/[ぁ-んァ-ン]/u.test(b.state.guest_message)
                            ? 'ja'
                            : /[\u3400-\u9fff\uac00-\ud7af]/u.test(b.state.guest_message)
                              ? 'other'
                              : 'en'))
                        : id.startsWith('kind_')
                          ? reuse === 'defer'
                            ? 'uncertain'
                            : reuse === 'conditional' || reuse === 'special' || reuse === 'one_off'
                              ? reuse
                              : reuse === 'mixed' && id === 'kind_1'
                                ? 'conditional'
                                : 'fact'
                          : id.startsWith('faithful_')
                            ? 'complete'
                            : id.startsWith('privacy_')
                              ? 'public'
                              : reuse === 'duplicate' || reuse === 'conflict'
                                ? reuse
                                : 'novel'
          return [
            id,
            {
              type: 'choice',
              choice: selected,
              confidence: 1,
              probabilities: Object.fromEntries(Object.keys(options).map(k => [k, k === selected ? 1 : 0])),
            },
          ]
        }),
      ),
    })
  })
}
async function run(fetchFn: typeof fetch, messageId = 'host-notice') {
  const scope = await intakeScope({ ...local, SEND_ENABLED: 'false' })
  await learnStoredHostReply(local, c, messageId, fetchFn, scope)
}
async function saveGuest(text: string, reason: string, sentAt: number) {
  const id = crypto.randomUUID(),
    messageId = 'later-' + id,
    content = { ...parsed(text), internalDate: sentAt + 1000 }
  await seedInbox('review', id, messageId, sentAt + 1000, content)
  await env.DB.prepare('UPDATE inbox SET reason=? WHERE id=?').bind(reason, id).run()
  const link = await guestMessageLink(local, c, await inbox(local, ids.tenant, id), content, meta(messageId, sentAt))
  expect(link).not.toBeNull()
  await env.DB.batch([link!])
}
function translation(japanese: string, english: string, back = japanese) {
  const run = vi.fn(async (_name: string, input: { messages: { content: string }[] }) => {
    const payload = JSON.parse(input.messages[1].content)
    const value = payload.language === 'en' ? english : back
    expect(payload.answers).toEqual([payload.language === 'en' ? japanese : english])
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answers: [value] }) } }] }
  })
  local = {
    ...local,
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    REFERENCE_REPLIES_ENABLED: 'true',
    AI: { run },
  } as unknown as ManagedEnv
  return run
}
async function noticeContent() {
  const h = (await env.DB.prepare("SELECT id,content_cipher FROM airbnb_message_links WHERE speaker='host'").first<{
    id: string
    content_cipher: string
  }>())!
  return open(local, `airbnb-message:${ids.tenant}:${ids.connection}:${h.id}`, h.content_cipher) as Promise<Content>
}
beforeEach(async () => {
  await seed('draft_only')
  local = await betaEnv()
  c = await connection(local, ids.connection)
  at = Math.floor(Date.now() / 1000) * 1000 - 30000
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

it('automatically publishes an exact host answer as a property FAQ and makes it available to the next query without sending', async () => {
  const original = await prepare(),
    fetchFn = model()
  await run(fetchFn)
  const p = await property(local, ids.tenant, ids.property),
    published = await faqs(local, p)
  const learned = published.find(f => f.id.startsWith('learned_'))!
  expect(p).toMatchObject({ faq_revision: 2, config_revision: 2 })
  expect(learned).toMatchObject({ patterns: [question], template: answer, autoSendOk: false })
  expect(published.find(f => f.id === 'wifi')?.autoSendOk).toBe(true)
  const next = parsed('Where do we put used towels at checkout?')
  expect(semanticCatalog(structuredViews(next.body, next.structure), published, {}).map(f => f.id)).toContain(
    learned.id,
  )
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(original)
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({ state: 'learned', faqIds: [learned.id] })
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learned'").first()).toEqual(
    { n: 1 },
  )
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status IN ('sending','sent','send_unknown')").first(),
  ).toEqual({ n: 0 })
  expect(fetch).not.toHaveBeenCalled()
  expect(fetchFn).toHaveBeenCalledTimes(3)
  await run(fetchFn)
  expect(fetchFn).toHaveBeenCalledTimes(3)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
})
it.each(['defer', 'duplicate'])(
  'retains the host evidence without changing FAQ when verification says %s',
  async reuse => {
    await prepare()
    await run(model(reuse))
    expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
    expect((await noticeContent()).hostLearning?.[0].state).toBe('deferred')
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learned'").first(),
    ).toEqual({ n: 0 })
  },
)
it('rejects a version change during assessment without leaving an orphan FAQ revision', async () => {
  await prepare()
  await run(
    model('new', async () => {
      await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
    }),
  )
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM faq_versions WHERE revision=2').first()).toEqual({ n: 0 })
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({
    state: 'failed',
    reason: 'source_or_version_changed',
  })
})
it('rolls back every FAQ write when audit insertion fails', async () => {
  await prepare()
  await env.DB.exec(
    "CREATE TRIGGER fail_learning_audit BEFORE INSERT ON audit_events WHEN NEW.event='host_faq_learned' BEGIN SELECT RAISE(ABORT,'synthetic'); END",
  )
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM faq_versions WHERE revision=2').first()).toEqual({ n: 0 })
  expect((await noticeContent()).hostLearning?.[0].state).toBe('failed')
})
it('preserves the guest inquiry on a provider failure and caps repeated learning attempts', async () => {
  const original = await prepare(),
    fail = vi.fn<typeof fetch>(async () => {
      throw Error('synthetic')
    })
  for (let i = 0; i < 5; i++) await run(fail)
  expect(fail).toHaveBeenCalledTimes(3)
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({ state: 'failed', attempts: 3 })
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(original)
})
const faqJob = () =>
  env.DB.prepare('SELECT notice_id,due_at,expires_at,source_key FROM host_faq_learning_jobs').first<{
    notice_id: string
    due_at: number
    expires_at: number
    source_key: string | null
  }>()

async function runFaqJob() {
  return runInDurableObject(env.MAILBOX.getByName(hostFaqRetryObjectName(ids.connection)), (_obj, state) =>
    new MailboxCoordinator(state, local).retryHostFaqLearning(ids.connection),
  )
}

it('queues a transient failure and publishes once from the retry without running Gmail or notifications', async () => {
  await prepare()
  const retryDelays = jevRetry.delaysMs
  jevRetry.delaysMs = [0, 0]
  try {
    await run(async () => new Response('private provider message', { status: 503 }))
  } finally {
    jevRetry.delaysMs = retryDelays
  }
  const job = (await faqJob())!
  expect(job.source_key).toBeTruthy()
  const first = await learningDetail()
  expect(first).toMatchObject({
    result: 'failed',
    source: 'natural',
    stage: 'assessment',
    trigger: 'intake',
    reason: 'jev_api_failed:http_503',
    attempts: 1,
    retryAt: job.due_at,
  })
  expect(JSON.stringify(first)).not.toContain('private provider message')
  const enqueue = vi.fn(async () => {})
  const scheduler = { ...local, JOBS: { send: enqueue } as unknown as Queue }
  await scheduleHostFaqLearning(scheduler)
  expect(enqueue).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(job.due_at + 1)
  await scheduleHostFaqLearning(scheduler)
  expect(enqueue).toHaveBeenCalledExactlyOnceWith({ connectionId: ids.connection, kind: 'host_faq_learning' })
  const provider = model()
  vi.stubGlobal('fetch', provider)
  expect(await runFaqJob()).toEqual({ ok: true })
  const firstCalls = provider.mock.calls.length
  expect(firstCalls).toBeGreaterThan(0)
  expect(await runFaqJob()).toEqual({ ok: true })
  expect(provider.mock.calls).toHaveLength(firstCalls)
  expect(await faqJob()).toBeNull()
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
  const publication = await env.DB.prepare(
    "SELECT decision_json FROM audit_events WHERE event='host_faq_learned'",
  ).first<string>('decision_json')
  expect(JSON.parse(publication!)).toMatchObject({
    source: 'natural',
    stage: 'publication',
    trigger: 'retry',
    attempts: 2,
    retryAt: null,
  })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_batches').first('n')).toBe(0)
})

it.each([false, true])('handles newly saved work after a restart when still in scope=%s', async stillInScope => {
  await prepare(question, answer, 'missing', 10000, true)
  await saveHostNotice(
    local,
    c,
    { ...parsed(answer, true), airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/888' },
    meta('old-storage-only', at + 12000),
  )
  const job = (await faqJob())!
  expect(job.source_key).toBeNull()
  expect(await env.DB.prepare('SELECT count(*) AS n FROM host_faq_learning_jobs').first('n')).toBe(1)
  const enqueue = vi.fn(async () => {})
  const scheduler = { ...local, JOBS: { send: enqueue } as unknown as Queue }
  vi.spyOn(Date, 'now').mockReturnValue(job.due_at + 1)
  await scheduleHostFaqLearning(scheduler)
  expect(enqueue).toHaveBeenCalledExactlyOnceWith({ connectionId: ids.connection, kind: 'host_faq_learning' })
  if (stillInScope) {
    const provider = model()
    vi.stubGlobal('fetch', provider)
    expect(await runFaqJob()).toEqual({ ok: true })
    expect(provider).toHaveBeenCalled()
    expect(await faqJob()).toBeNull()
    expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
    return
  }
  enqueue.mockClear()
  vi.spyOn(Date, 'now').mockReturnValue(job.expires_at + 1)
  await scheduleHostFaqLearning(scheduler)
  expect(enqueue).not.toHaveBeenCalled()
  expect(await faqJob()).toBeNull()
  expect(await learningDetail()).toMatchObject({ result: 'skipped', stage: 'retry', reason: 'retry_window_expired' })
  expect(fetch).not.toHaveBeenCalled()
})

it('does not schedule a rejected model request or retry evidence that was edited', async () => {
  local = await betaEnv({ before: Math.floor(Date.now() / 1000) + 2 * 3600 })
  const original = await prepare()
  await run(async () => new Response(null, { status: 403 }))
  expect(await faqJob()).toBeNull()
  expect(await learningDetail()).toMatchObject({ reason: 'jev_api_failed:http_403', retryAt: null })
  const retryDelays = jevRetry.delaysMs
  jevRetry.delaysMs = [0, 0]
  try {
    await run(async () => new Response(null, { status: 529 }))
  } finally {
    jevRetry.delaysMs = retryDelays
  }
  const job = (await faqJob())!
  const content = (await open(local, inboxAad(original), original.content_cipher!)) as Content
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(local, inboxAad(original), { ...content, draft: 'edited draft' }), original.id)
    .run()
  vi.spyOn(Date, 'now').mockReturnValue(job.due_at + 1)
  expect(await runFaqJob()).toEqual({ ok: true })
  expect(await faqJob()).toBeNull()
  expect(await learningDetail()).toMatchObject({
    result: 'skipped',
    stage: 'retry',
    reason: 'source_or_version_changed',
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('acknowledges exhausted FAQ queue jobs without marking Gmail as degraded', async () => {
  const ack = vi.fn(),
    retry = vi.fn()
  await worker.queue(
    {
      queue: 'managed-gmail-dlq',
      messages: [{ id: 'faq', body: { connectionId: ids.connection, kind: 'host_faq_learning' }, ack, retry }],
    } as unknown as MessageBatch,
    local,
  )
  expect(ack).toHaveBeenCalledOnce()
  expect(retry).not.toHaveBeenCalled()
  expect(await connection(local, ids.connection)).toMatchObject({ status: 'active', last_error: null })
  expect(fetch).not.toHaveBeenCalled()
})
it('does not learn while guest sending is enabled, the source property differs, or the source is expired', async () => {
  await prepare()
  const f = model()
  const original = local
  local = { ...local, SEND_ENABLED: 'true' }
  await run(f)
  local = original
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('999', ids.property).run()
  await run(f)
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  await env.DB.prepare('UPDATE inbox SET expires_at=1 WHERE id=?').bind(ids.item).run()
  await run(f)
  expect(f).not.toHaveBeenCalled()
})
it('rejects source edits during inference rather than learning from stale question text', async () => {
  await prepare()
  const updated = await seal(
    local,
    inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: ids.item }),
    parsed('Another question?'),
  )
  await run(
    model('new', async () => {
      await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind(updated, ids.item).run()
    }),
  )
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it.each([
  'This time you may check out late.',
  'The PIN is 4321.',
  'Please use https://example.test.',
  'Hello GuestName, leave towels here.',
  'Tomorrow we have one cot in stock.',
])('blocks private or individual text even if the extraction model accepts it: %s', async reply => {
  await prepare(question, reply)
  const f = model()
  await run(f)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(f).not.toHaveBeenCalled()
})
it('has a deterministic privacy boundary and sends only minimized context to the model', async () => {
  expect(reusablePlainText('Hello GuestName', ['GuestName'])).toBe(false)
  const g = parsed(question)
  const f = model('defer')
  await assessFaqLearning(local, structuredViews(g.body, g.structure), [answer], [], [], f)
  expect(f).toHaveBeenCalledTimes(2)
})
async function expectNextLine(nextQuestion: string, faqId: string, expectedAnswer: string) {
  const p = await property(local, ids.tenant, ids.property),
    published = await faqs(local, p)
  const next = parsed(nextQuestion),
    views = structuredViews(next.body, next.structure)
  const category = published.find(f => f.id === faqId)!.category
  const provider = mockProviders({ classification: { faq: faqId, category } })
  const facts = { wifi_ssid: 'Guest', wifi_password: 'private-password' }
  const assessment = await assessSemanticFaq(local, views, published, facts, provider.mock)
  const reply = await semanticFaqReply(assessment, views, published, facts)
  expect(reply.draft).toBe(expectedAnswer)
  const prepared: Content = {
    ...next,
    draft: reply.draft,
    preparedDraft: reply.draft,
    draftSource: 'template',
    preparedDraftSource: 'template',
    faqResolution: reply.resolution,
    replySupport: evidenceReference(p, reply.faqIds, reply.reviewParts, assessment.replyLanguage),
    notificationIntent: await assessNotificationIntent(local, views, provider.mock),
  }
  const id = crypto.randomUUID()
  await seedInbox('draft_only', id, 'next-question', Date.now(), prepared)
  await env.DB.prepare(
    'UPDATE inbox SET config_revision=?,facts_revision=?,faq_revision=?,reason=?,decision_json=? WHERE id=?',
  )
    .bind(p.config_revision, p.facts_revision, p.faq_revision, reply.reason, JSON.stringify(assessment), id)
    .run()
  const notification = await prepareInquiryNotification(local, await inbox(local, ids.tenant, id), prepared)
  expect(notification.decision).toBe('answer')
  expect(JSON.stringify(notification.card)).toContain(expectedAnswer)
  expect(provider.requests.every(r => r.url.startsWith('https://api.typesafe.ai/'))).toBe(true)
  expect(provider.sends).toEqual([])
}
it.each([answer, japaneseAnswer])(
  'uses the learned FAQ through next-question judgment and the LINE card: %s',
  async hostAnswer => {
    const translate = hostAnswer === japaneseAnswer ? translation(japaneseAnswer, answer) : null
    await prepare(question, hostAnswer)
    await run(model())
    if (translate) expect(translate).toHaveBeenCalledTimes(2)
    const learned = (await faqs(local, await property(local, ids.tenant, ids.property))).find(f =>
      f.id.startsWith('learned_'),
    )!
    await expectNextLine('Where do we put used towels at checkout?', learned.id, answer)
  },
)
it('keeps a Japanese location follow-up as one English approval candidate after an intervening thanks', async () => {
  const guestQuestion = 'Where can we smoke nearby?'
  const promise = '具体的な場所は後ほどお送りします。'
  const place = '近隣の青葉喫茶店には喫煙可能なスペースがあります。'
  const english = 'There is a smoking area at the nearby Aoba Cafe.'
  const item = await prepare(guestQuestion, promise)
  const translate = translation(place, english)
  const judge = model('new', undefined, text => text.includes('青葉喫茶店'))
  await run(judge)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  await saveGuest('Thank you!', 'no_request_detected', at + 15000)
  await saveHostNotice(
    local,
    c,
    parsed(place + '\nhttps://maps.example.test/synthetic', true),
    meta('location', at + 20000),
  )
  await Promise.all([run(judge, 'location'), run(judge, 'location')])
  const review = await hostFaqReview(local, item)
  expect(review).toMatchObject({
    question: guestQuestion,
    state: 'deferred',
    reason: 'external_pending_approval',
    pending: [{ question: guestQuestion, language: 'en', answer: english }],
  })
  expect(review?.pending).toHaveLength(1)
  expect(review?.hostReplies.map(r => r.text)).toEqual([promise, place + '\nhttps://maps.example.test/synthetic'])
  expect(translate).toHaveBeenCalledTimes(2)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  const propertyBefore = await property(local, ids.tenant, ids.property)
  const pending = review!.pending![0]
  const path = '/api/properties/' + ids.property + '/faqs'
  const approve = (confirmed: boolean) =>
    worker.fetch(
      new Request(local.APP_ORIGIN + path, {
        method: 'PUT',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: local.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          faqs: [
            ...published,
            {
              id: 'reviewed_location',
              language: pending.language,
              category: 'checkout',
              patterns: [pending.question],
              template: pending.answer,
              autoSendOk: false,
            },
          ],
          approved: true,
          expectedConfigRevision: propertyBefore.config_revision,
          learningSource: review!.source,
          ...(confirmed ? { standingRuleConfirmed: true, conditionsConfirmed: true } : {}),
        }),
      }),
      local,
    )
  const published = await faqs(local, propertyBefore)
  expect((await approve(false)).status).toBe(409)
  expect((await approve(true)).status).toBe(200)
  await expectNextLine('Is there somewhere I can smoke close by?', 'reviewed_location', english)
})
it('does not leap over a different guest question to learn an older one', async () => {
  await prepare()
  await saveGuest('Can I borrow a charger?', 'semantic_faq_missing', at + 15000)
  await saveHostNotice(local, c, parsed(japaneseAnswer, true), meta('follow-up', at + 20000))
  const judge = model('new', undefined, () => false)
  await run(judge, 'follow-up')
  // The reply is judged as the answer to the newer question only, never to the older one.
  const asked = judge.mock.calls.map(call => JSON.parse(String(call[1]?.body)).state.guest_message as string)
  expect(asked.length).toBeGreaterThan(0)
  expect(asked.every(m => m.includes('charger') && !m.includes(question))).toBe(true)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it('blocks a cross-language FAQ when the translation changes a time', async () => {
  const jp = 'チェックインは16時からです。'
  const translate = translation(jp, 'Check-in starts at 15:00.', 'チェックインは15時からです。')
  await prepare('What time does check-in start?', jp)
  await run(model())
  expect(translate).toHaveBeenCalledTimes(2)
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({
    state: 'deferred',
    reason: 'translation_unverified',
  })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it('keeps a new intervening question from changing the source during inference', async () => {
  await prepare()
  let inserted = false
  await run(
    model('new', async () => {
      if (inserted) return
      inserted = true
      await saveGuest('Can I borrow a charger?', 'semantic_faq_missing', at + 5000)
    }),
  )
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({
    state: 'failed',
    reason: 'source_or_version_changed',
  })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it('allows only one publication when concurrent workers observe the same host notice', async () => {
  await prepare()
  const f = model()
  await Promise.all([run(f), run(f)])
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learned'").first()).toEqual(
    { n: 1 },
  )
})
it('separates Japanese standing instructions from a later individual exception without dropping either from context', async () => {
  const ordinary = '当物件の通常ルールでは、使用済みタオルは洗面台の近くのかごに入れてください。'
  const exception = '今回だけは玄関に置いていただいて大丈夫です。'
  expect(hostAnswerSpans([ordinary + exception])).toEqual([ordinary])
  const g = parsed('使用済みのタオルはどこに置きますか？'),
    f = model()
  const result = await assessFaqLearning(local, structuredViews(g.body, g.structure), [ordinary + exception], [], [], f)
  expect(result.faqs.map(x => x.template)).toEqual([ordinary])
  expect(JSON.parse(String(f.mock.calls[1][1]?.body)).state.host_replies).toEqual([ordinary + exception])
})
it('keeps the following restriction in the same selectable excerpt', () => {
  const rule = 'Our standard policy allows luggage inside the entrance after 11:30.'
  const limit = 'This does not permit entering the bedroom before normal check-in.'
  expect(hostAnswerSpans([rule + ' ' + limit])).toEqual([rule + '\n' + limit])
})
const indoorQuestion = 'Is there a smoking area in the building?'
const indoorSmokingFact = 'There is no smoking area inside the building.'
const outdoorOption = 'You may smoke outside near a public park.'

it('publishes the checked indoor rule and uses it on the LINE card for a later question', async () => {
  await prepare(indoorQuestion, indoorSmokingFact + ' ' + outdoorOption)
  await run(model('new', undefined, span => span === indoorSmokingFact))
  const current = await faqs(local, await property(local, ids.tenant, ids.property))
  const learned = current.find(f => f.id.startsWith('learned_'))
  expect(learned).toMatchObject({ template: indoorSmokingFact, autoSendOk: false })
  await expectNextLine('Is there a place to smoke inside the building?', learned!.id, indoorSmokingFact)
})

it('learns the indoor smoking facility rule when the same reply also gives an outdoor option', async () => {
  const guest = parsed(indoorQuestion)
  const reply = 'The shared laundry area closes at 19:00. ' + indoorSmokingFact + ' ' + outdoorOption
  const judge = model('new', undefined, span => span === indoorSmokingFact)
  const learned = await assessFaqLearning(local, structuredViews(guest.body, guest.structure), [reply], [], [], judge)
  expect(learned.faqs.map(faq => faq.template)).toEqual([indoorSmokingFact])
  expect(judge.mock.calls).toHaveLength(3)
  for (const call of judge.mock.calls) expect(JSON.parse(String(call[1]?.body)).state.host_replies).toEqual([reply])
})

it.each([
  ['a question asking about both scopes', 'Is there a smoking area in the building or outside?', indoorSmokingFact],
  ['a temporary restriction', indoorQuestion, 'For now there is no smoking area inside the building.'],
  [
    'an additional facility with a condition',
    indoorQuestion,
    indoorSmokingFact + ' The indoor smoking room is open only during events.',
  ],
])('keeps the entire answer context in the offered span for %s', async (_label, question, fact) => {
  const guest = parsed(question)
  const reply = fact + ' ' + outdoorOption
  const judge = model('new', undefined, span => span === indoorSmokingFact)
  const learned = await assessFaqLearning(local, structuredViews(guest.body, guest.structure), [reply], [], [], judge)
  expect(learned.faqs).toEqual([])
  const sent = JSON.parse(String(judge.mock.calls[0][1]?.body))
  expect(sent.state.answer_spans.map((span: { text: string }) => span.text)).toEqual(hostAnswerSpans([reply]))
})

it('does not start learning old host evidence just because it is fetched again', async () => {
  await prepare()
  const f = model()
  await learnStoredHostReply(local, c, 'host-notice', f, await intakeScope(local), true)
  expect(f).not.toHaveBeenCalled()
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it('learns on natural guest ingestion when the later host reply arrived first', async () => {
  await saveHostNotice(local, c, parsed(answer, true), meta('host-before-guest', at + 10000))
  const provider = mockProviders({
    html: verifiedNotification(question),
    historyMessage: true,
    classification: { faq: 'none', faqs: [], category: 'checkout' },
  })
  const original = provider.mock.getMockImplementation()!,
    learning = model()
  provider.mock.mockImplementation(async (input, init) => {
    const req = new Request(input, init),
      u = new URL(req.url)
    if (u.origin === 'https://api.typesafe.ai') {
      const b = JSON.parse(String(init?.body))
      if ('answer_0' in b.questions || 'kind_0' in b.questions || 'probe_0' in b.questions || 'need' in b.questions)
        return learning(input, init)
    }
    const r = await original(input, init)
    if (u.pathname.endsWith('/messages/gmail-message') && u.searchParams.get('format') === 'metadata') {
      const m = (await r.json()) as ReturnType<typeof metadata>
      m.internalDate = String(at + 1000)
      m.payload!.headers = m.payload!.headers!.filter(h => h.name.toLowerCase() !== 'date')
      m.payload!.headers.push({ name: 'Date', value: new Date(at).toUTCString() })
      return Response.json(m)
    }
    return r
  })
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  expect(result).toEqual({ ok: true })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
  expect(learning).toHaveBeenCalledTimes(4)
  expect(provider.sends).toEqual([])
})

it('validates a standing answer before publication and keeps a failed candidate encrypted for investigation', async () => {
  await prepare()
  await run(model('regression_fail'))
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({
    state: 'deferred',
    reason: 'regression_failed',
    candidates: [{ template: answer, autoSendOk: false }],
  })
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learning_result'").first(),
  ).toEqual({ n: 1 })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
})

it.each([
  ['probe_0', 'pass', true],
  ['probe_scope_0', 'pass', true],
  ['probe_scope_0', 'fail', false],
] as const)('checks both probes and routes %s with choice %s appropriately', async (probe, choice, reviewable) => {
  await prepare(indoorQuestion, indoorSmokingFact + ' ' + outdoorOption)
  const judge = model('new', undefined, span => span === indoorSmokingFact)
  await run(async (input, init) => {
    const response = await judge(input, init)
    const result = await response.json<{ answers: Record<string, unknown> }>()
    if (result.answers[probe]) {
      result.answers[probe] = {
        type: 'choice',
        choice,
        confidence: 0.88,
        probabilities: {
          uncertain: 0.04,
          fail: choice === 'fail' ? 0.92 : 0.04,
          pass: choice === 'pass' ? 0.92 : 0.04,
        },
      }
    }
    return Response.json(result)
  })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
  const item = await inbox(local, ids.tenant, ids.item)
  const owner = await hostFaqReview(local, item, true)
  expect(owner?.reason).toBe(reviewable ? 'verification_pending_approval' : 'regression_failed')
  expect(owner?.pending).toEqual(
    reviewable
      ? [{ language: 'en', question: indoorQuestion, answer: indoorSmokingFact, reason: 'verification' }]
      : undefined,
  )
  expect((await hostFaqReview(local, item, false))?.pending).toBeUndefined()
})
it('learns a real question surrounded by six sentences without dropping the full original context', async () => {
  const text =
    'Hello. Thank you for the information. We are leaving soon. ' + question + ' Many thanks. Have a good day.'
  await prepare(text)
  const f = model()
  await run(f)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
  expect(f.mock.calls.length).toBeGreaterThan(3)
  expect(JSON.parse(String(f.mock.calls[0][1]?.body)).state.guest_message).toContain(text)
})
it('can learn an approved answer to the last part after the old 16-part limit', async () => {
  const text = Array.from({ length: 18 }, (_, i) => `This is background item ${i}. `).join('') + question
  const g = parsed(text)
  const f = model()
  const result = await assessFaqLearning(local, structuredViews(g.body, g.structure), [answer], [], [], f)
  expect(result.faqs.map(x => x.template)).toEqual([answer])
  const requests = f.mock.calls.map(([, init]) => String(init?.body))
  expect(requests.length).toBeLessThanOrEqual(12)
  expect(requests.every(body => new TextEncoder().encode(body).byteLength <= 24000)).toBe(true)
  expect(requests.some(body => 'answer_18' in JSON.parse(body).questions)).toBe(true)
})
it('records missing LINE separately from delivery success, with no raw text in feedback audit and no notifications', async () => {
  await prepare()
  const f = model(),
    scope = await intakeScope(local)
  await recordHostFeedback(local, c, 'host-notice', f, scope)
  expect((await noticeContent()).hostFeedback?.[0]).toMatchObject({
    state: 'complete',
    quality: 'no_line',
    issue: 'uncertain',
  })
  const events = await env.DB.prepare("SELECT * FROM audit_events WHERE event='host_reply_feedback'").all()
  expect(events.results).toHaveLength(1)
  expect(JSON.stringify(events)).not.toContain(question)
  expect(JSON.stringify(events)).not.toContain(answer)
  await recordHostFeedback(local, c, 'host-notice', f, scope)
  expect(f).toHaveBeenCalledTimes(1)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_batches').first()).toEqual({ n: 0 })
})
it('compares the actual accepted card, not just a saved draft, without claiming the host used it', async () => {
  const row = await prepare()
  local = { ...local, LINE_AUDIT_EMAIL: 'owner@example.test' }
  const card = notificationCard({
    origin: local.APP_ORIGIN,
    inboxId: row.id,
    propertyName: 'Synthetic',
    receivedAt: at,
    reason: 'draft_only',
    urgent: false,
    draft: answer,
    draftAllowed: true,
    ready: true,
  })
  await env.DB.batch(
    await lineReportAttemptStatements(local, ids.tenant, 'routed', 'synthetic-batch', [row.id], [card]),
  )
  await env.DB.batch(
    await lineReportResultStatements(local, ids.tenant, 'routed', 'synthetic-batch', 'accepted', 'provider_accepted'),
  )
  const f = model()
  await recordHostFeedback(local, c, 'host-notice', f, await intakeScope(local))
  const state = JSON.parse(String(f.mock.calls[0][1]?.body)).state
  expect(state.actual_line_cards).toHaveLength(1)
  expect(state.actual_line_cards[0]).toContain(answer)
  expect(fetch).not.toHaveBeenCalled()
})
it('never starts feedback for historical replay or enabled sending, and caps provider failure retries', async () => {
  await prepare()
  const f = vi.fn<typeof fetch>(async () => {
    throw Error('provider')
  })
  const scope = await intakeScope(local)
  await recordHostFeedback(local, c, 'host-notice', f, scope, true)
  await recordHostFeedback({ ...local, SEND_ENABLED: 'true' }, c, 'host-notice', f, scope)
  expect(f).not.toHaveBeenCalled()
  for (let i = 0; i < 4; i++) await recordHostFeedback(local, c, 'host-notice', f, scope)
  expect(f).toHaveBeenCalledTimes(3)
  expect((await noticeContent()).hostFeedback?.[0]).toMatchObject({ state: 'failed', attempts: 3 })
})

it('records why an evaluation failed as a fixed label, without any text', async () => {
  await prepare()
  const f = vi.fn<typeof fetch>(async () => {
    throw Error('provider says: ' + answer)
  })
  await recordHostFeedback(local, c, 'host-notice', f, await intakeScope(local))
  const event = await env.DB.prepare(
    "SELECT result,decision_json FROM audit_events WHERE event='host_reply_feedback'",
  ).first<{
    result: string
    decision_json: string
  }>()
  expect(event!.result).toBe('failed')
  expect(JSON.parse(event!.decision_json).failureKind).toMatch(/^[a-zA-Z0-9_:.-]{1,60}$/)
  expect(event!.decision_json).not.toContain(answer)
})
it('leaves a case untouched when the daily quota is used up, then evaluates it once budget exists', async () => {
  await prepare()
  const f = model(),
    scope = await intakeScope(local)
  const bucket = new Date().toISOString().slice(0, 10)
  await env.DB.prepare('INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,?)')
    .bind(ids.tenant, bucket, 'host_feedback', HOST_FEEDBACK_DAILY_LIMIT)
    .run()
  for (let i = 0; i < 4; i++) await recordHostFeedback(local, c, 'host-notice', f, scope)
  // Four refusals neither call the model nor count as attempts, nor mark the case failed.
  expect(f).not.toHaveBeenCalled()
  expect((await noticeContent()).hostFeedback).toBeUndefined()
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_reply_feedback'").first(),
  ).toEqual({
    n: 0,
  })
  await env.DB.prepare("UPDATE usage SET value=0 WHERE metric='host_feedback'").run()
  await recordHostFeedback(local, c, 'host-notice', f, scope)
  expect(f).toHaveBeenCalledTimes(1)
  expect((await noticeContent()).hostFeedback?.[0]).toMatchObject({ state: 'complete', attempts: 1 })
})
it('keeps an accepted question in feedback when a later thank-you precedes the host notice', async () => {
  const original = await prepare()
  local = { ...local, LINE_AUDIT_EMAIL: 'owner@example.test' }
  const card = notificationCard({
    origin: local.APP_ORIGIN,
    inboxId: original.id,
    propertyName: 'Synthetic',
    receivedAt: at,
    reason: 'draft_only',
    urgent: false,
    draft: answer,
    draftAllowed: true,
    ready: true,
  })
  await env.DB.batch(
    await lineReportAttemptStatements(local, ids.tenant, 'routed', 'sent-question', [original.id], [card]),
  )
  await env.DB.batch(
    await lineReportResultStatements(local, ids.tenant, 'routed', 'sent-question', 'accepted', 'provider_accepted'),
  )
  const thanksId = crypto.randomUUID(),
    thanks = { ...parsed('Thank you!'), internalDate: at + 5000 }
  await seedInbox('review', thanksId, 'thanks-notice', at + 6000, thanks)
  const link = await guestMessageLink(
    local,
    c,
    await inbox(local, ids.tenant, thanksId),
    thanks,
    meta('thanks-notice', at + 5000),
  )
  if (link) await env.DB.batch([link])
  const f = model()
  await recordHostFeedback(local, c, 'host-notice', f, await intakeScope(local))
  const states = f.mock.calls.map(x => JSON.parse(String(x[1]?.body)).state)
  expect(
    states.some(x => x.guest_message.includes(question) && x.actual_line_cards.some((t: string) => t.includes(answer))),
  ).toBe(true)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_batches').first()).toEqual({ n: 0 })
})
it('does not repeatedly compare an old delivered question when the next host notice only follows thanks', async () => {
  const original = await prepare()
  local = { ...local, LINE_AUDIT_EMAIL: 'owner@example.test' }
  const card = notificationCard({
    origin: local.APP_ORIGIN,
    inboxId: original.id,
    propertyName: 'Synthetic',
    receivedAt: at,
    reason: 'draft_only',
    urgent: false,
    draft: answer,
    draftAllowed: true,
    ready: true,
  })
  await env.DB.batch(
    await lineReportAttemptStatements(local, ids.tenant, 'routed', 'old-answer', [original.id], [card]),
  )
  await env.DB.batch(
    await lineReportResultStatements(local, ids.tenant, 'routed', 'old-answer', 'accepted', 'provider_accepted'),
  )
  const thanksId = crypto.randomUUID(),
    thanks = { ...parsed('Thank you!'), internalDate: at + 12000 }
  await seedInbox('review', thanksId, 'later-thanks', at + 13000, thanks)
  const link = await guestMessageLink(
    local,
    c,
    await inbox(local, ids.tenant, thanksId),
    thanks,
    meta('later-thanks', at + 12000),
  )
  if (link) await env.DB.batch([link])
  await saveHostNotice(
    local,
    c,
    { ...parsed('You are welcome.', true), internalDate: at + 20000 },
    meta('courtesy-host', at + 20000),
  )
  const f = model()
  await recordHostFeedback(local, c, 'courtesy-host', f, await intakeScope(local))
  expect(f).toHaveBeenCalledTimes(1)
  const state = JSON.parse(String(f.mock.calls[0][1]?.body)).state
  expect(state.guest_message).toBe('Thank you!')
  expect(state.actual_line_cards).toEqual([])
})
it('includes a follow-up host clarification in the same guest turn', async () => {
  await prepare()
  const f = model(),
    scope = await intakeScope(local)
  await recordHostFeedback(local, c, 'host-notice', f, scope)
  await saveHostNotice(
    local,
    c,
    { ...parsed('The basket is next to the sink.', true), internalDate: at + 20000 },
    meta('host-clarification', at + 20000),
  )
  await recordHostFeedback(local, c, 'host-clarification', f, scope)
  expect(f).toHaveBeenCalledTimes(2)
  const state = JSON.parse(String(f.mock.calls[1][1]?.body)).state
  expect(state.guest_message).toBe(question)
  expect(state.host_replies).toHaveLength(2)
})

// A host answer is a fact, a conditional answer, a special arrangement or a one-off. Only a fact is published
// without a person; a conditional answer waits for the operator; the other two never become a FAQ.
const conditionalAnswer = 'You can enter the room before check-in if cleaning is finished.'
const published = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learned'").first<{
    n: number
  }>())!.n
it.each([
  ['conditional', 'conditional_pending_approval', true],
  ['special', 'special_arrangement', false],
  ['one_off', 'one_off', false],
  ['conflict', 'conflict', true],
] as const)('publishes nothing for a %s answer and records why', async (kind, reason, keeps) => {
  await prepare()
  await run(model(kind))
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await published()).toBe(0)
  const entry = (await noticeContent()).hostLearning?.[0]
  expect(entry).toMatchObject({ state: 'deferred', reason })
  // A special arrangement or a one-off is not kept as text at all.
  expect(entry?.candidates?.map(f => f.template) ?? []).toEqual(keeps ? [answer] : [])
})
it('does not believe a model that calls an answer with a condition a fact', async () => {
  await prepare(question, conditionalAnswer)
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await published()).toBe(0)
  expect((await noticeContent()).hostLearning?.[0]).toMatchObject({
    state: 'deferred',
    reason: 'conditional_pending_approval',
    candidates: [{ template: conditionalAnswer, autoSendOk: false }],
  })
})
it('publishes the fact and keeps the conditional answer of the same reply for the operator', async () => {
  const second = 'Can we enter before check-in?'
  await prepare(question + ' ' + second, answer + ' Thank you for staying with us this time. ' + conditionalAnswer)
  await run(model('mixed'))
  const p = await property(local, ids.tenant, ids.property),
    current = await faqs(local, p)
  expect(p.faq_revision).toBe(2)
  expect(current.filter(f => f.id.startsWith('learned_')).map(f => f.template)).toEqual([answer])
  expect(await published()).toBe(1)
  const entry = (await noticeContent()).hostLearning?.[0]
  expect(entry).toMatchObject({ state: 'learned', candidates: [{ template: conditionalAnswer, autoSendOk: false }] })
  // The operator sees only the conditional one as waiting, and may start a draft from it.
  const review = await hostFaqReview(local, await inbox(local, ids.tenant, ids.item))
  expect(review?.pending).toEqual([{ language: 'en', question: second, answer: conditionalAnswer }])
})
it('offers a pending approval for a conditional answer', async () => {
  await prepare()
  await run(model('conditional'))
  const waiting = await hostFaqReview(local, await inbox(local, ids.tenant, ids.item))
  expect(waiting).toMatchObject({ state: 'deferred', reason: 'conditional_pending_approval' })
  expect(waiting?.pending).toEqual([{ language: 'en', question, answer }])
})
it.each(['conflict', 'duplicate', 'special', 'one_off'])('offers no pending approval after a %s result', async kind => {
  await prepare()
  await run(model(kind))
  const review = await hostFaqReview(local, await inbox(local, ids.tenant, ids.item))
  expect(review?.state).toBe('deferred')
  expect(review?.pending).toBeUndefined()
})
it('learns up to forty times a day, and stops there', async () => {
  const day = new Date().toISOString().slice(0, 10)
  const use = (n: number) =>
    env.DB.prepare('INSERT OR REPLACE INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,?)')
      .bind(ids.tenant, day, 'host_faq_learning', n)
      .run()
  await prepare()
  await use(39)
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
})
it('does not learn once the forty runs of the day are used', async () => {
  await prepare()
  await env.DB.prepare('INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,?)')
    .bind(ids.tenant, new Date().toISOString().slice(0, 10), 'host_faq_learning', 40)
    .run()
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect((await noticeContent()).hostLearning?.[0].state).toBe('failed')
})
it.each([
  'You can enter the room before check-in if cleaning is finished.',
  'The room can be used only when it is free.',
  '清掃が終わっていれば、チェックイン前でも入室できます。',
  'スタッフがいる場合は荷物をお預かりします。',
  '空き状況によっては延長できます。',
])('treats an answer that depends on a state as conditional: %s', text => expect(hasCondition(text)).toBe(true))
it.each([
  'Our standard checkout rule is to leave used towels in the bathroom basket.',
  'Check-in starts at 4 pm.',
  'The Wi-Fi network is shown on the card by the router.',
  '使用済みのタオルは浴室のかごに入れてください。',
  'ごみの収集は火曜日と金曜日です。',
])('does not treat a plain fact as conditional: %s', text => expect(hasCondition(text)).toBe(false))
// A property catalog the size of the real ones (48 FAQs, Japanese and English pairs). Its compact JSON alone is
// close to the request limit, so the one-request check failed with jev_input_limit (2026-11-15〜20).
function largeCatalog(): Faq[] {
  return Array.from({ length: 24 }, (_x, i) => [
    {
      id: `amenity_${i}_ja`,
      language: 'ja' as const,
      category: 'amenities' as const,
      patterns: [`設備${i}はありますか`, `設備${i}の場所を教えてください`, `設備${i}は使えますか`],
      template: `設備${i}は各部屋の収納棚の上段にご用意しています。ご利用後は元の場所へお戻しください。故障や不足がある場合は、メッセージでお知らせください。追加の貸し出しや交換はできません。`,
      autoSendOk: false,
    },
    {
      id: `amenity_${i}_en`,
      language: 'en' as const,
      category: 'amenities' as const,
      patterns: [`Is there equipment ${i}?`, `Where is equipment ${i}?`, `Can we use equipment ${i}?`],
      template: `Equipment ${i} is on the upper shelf of the storage in each room. Please return it to the same place after use and let us know by message if anything is broken or missing. Extra items cannot be lent.`,
      autoSendOk: false,
    },
  ]).flat()
}
// A guest message with background before the question, like the conversations that failed in production.
const longConversation =
  Array.from(
    { length: 10 },
    (_x, i) =>
      `Background note ${i}: we are a family travelling with two children and we read the house guide before arriving, so we only want to confirm a few details about item ${i}.`,
  ).join(' ') +
  ' ' +
  question
function catalogRequests(f: ReturnType<typeof vi.fn<typeof fetch>>) {
  return f.mock.calls
    .map(call => JSON.parse(String(call[1]?.body)))
    .filter(body => Object.keys(body.questions).some(id => id.startsWith('catalog_')))
}
it('compares a candidate with every FAQ of a large catalog in requests that each fit the limit', async () => {
  const existing = largeCatalog()
  const whole = existing.map(x => ({ id: x.id, questions: x.patterns, answer: x.template }))
  const g = parsed(longConversation),
    f = model()
  const result = await assessFaqLearning(local, structuredViews(g.body, g.structure), [answer], existing, [], f)
  expect(result.faqs.map(x => x.template)).toEqual([answer])
  for (const call of f.mock.calls)
    expect(new TextEncoder().encode(String(call[1]?.body)).length).toBeLessThanOrEqual(24000)
  const requests = catalogRequests(f)
  // The old single request with the whole list could not be sent.
  const single = {
    model: 'jev-1.13.0',
    state: { ...requests[0].state, existing_faqs: whole },
    questions: requests[0].questions,
  }
  expect(new TextEncoder().encode(JSON.stringify(single)).length).toBeGreaterThan(24000)
  expect(requests.length).toBeGreaterThan(1)
  // Each FAQ is compared exactly once, and only the first request asks the other checks.
  expect(requests.flatMap(b => b.state.existing_faqs.map((x: { id: string }) => x.id)).sort()).toEqual(
    existing.map(x => x.id).sort(),
  )
  expect(Object.keys(requests[0].questions).sort()).toEqual(['catalog_0', 'faithful_0', 'kind_0', 'privacy_0'])
  for (const later of requests.slice(1)) expect(Object.keys(later.questions)).toEqual(['catalog_0'])
})
it('does not publish when an FAQ in a later share conflicts or one share is unsure', async () => {
  const existing = largeCatalog(),
    last = existing[existing.length - 1].id
  for (const [answerForLast, reason] of [
    ['conflict', 'conflict'],
    ['uncertain', 'not_reusable'],
    ['duplicate', 'duplicate'],
  ] as const) {
    const base = model()
    const f = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(String(init?.body))
      const response = await (await base(input, init)).json<{ answers: Record<string, unknown> }>()
      if (body.state.existing_faqs?.some((x: { id: string }) => x.id === last))
        response.answers.catalog_0 = {
          type: 'choice',
          choice: answerForLast,
          confidence: 1,
          probabilities: { uncertain: 0, conflict: 0, duplicate: 0, novel: 0, [answerForLast]: 1 },
        }
      return Response.json(response)
    })
    const g = parsed(longConversation)
    const result = await assessFaqLearning(local, structuredViews(g.body, g.structure), [answer], existing, [], f)
    expect(catalogRequests(f).length).toBeGreaterThan(1)
    expect(catalogRequests(f)[0].state.existing_faqs.some((x: { id: string }) => x.id === last)).toBe(false)
    expect(result.faqs).toEqual([])
    expect(result.reason).toBe(reason)
  }
})
it('leaves a conversation too long for any request unlearned without calling the model', async () => {
  // Few parts, but each one long: it passes the early count checks and is stopped by the size check.
  const long = Array.from(
    { length: 4 },
    (_x, i) => `質問${i}：${'お部屋の設備の場所と使い方、'.repeat(140)}教えてください？`,
  ).join('\n')
  const g = parsed(long),
    f = model()
  const result = await assessFaqLearning(local, structuredViews(g.body, g.structure), [japaneseAnswer], [], [], f)
  expect(f).not.toHaveBeenCalled()
  expect(result).toEqual({ faqs: [], reason: 'input_limit', detail: 'request_too_large' })
})

// 2026-11-05〜28: an unclear or absent intake check kept standing answers (checkout cleaning, the passport deadline,
// towels) out of learning. Only a question the existing FAQ fully answered is skipped now.
it.each(['unclear', null] as const)('learns from a question whose intake FAQ check was %s', async resolution => {
  await prepare(question, answer, resolution)
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
})
it('does not assess a question the existing FAQ already answered', async () => {
  await prepare(question, answer, 'faq')
  const f = model()
  await run(f)
  expect(f).not.toHaveBeenCalled()
  expect(await learningDetail()).toMatchObject({
    result: 'skipped',
    source: 'natural',
    stage: 'inquiry',
    reason: 'already_answered_by_faq',
  })
})
// Checkout instructions and review requests sent days later followed the old question and re-ran learning.
it.each([
  [23, 2],
  [25, 1],
])('treats a host reply sent %i hours after the question as its answer only within a day', async (hours, revision) => {
  at = Date.now() - 26 * 3600000
  local = await betaEnv({ after: Math.floor(at / 1000) - 60 })
  c = await connection(local, ids.connection)
  await prepare(question, answer, 'missing', hours * 3600000)
  await run(model())
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(revision)
})
async function learningDetail() {
  const row = await env.DB.prepare(
    "SELECT result,decision_json FROM audit_events WHERE event='host_faq_learning_result' ORDER BY created_at DESC LIMIT 1",
  ).first<{ result: string; decision_json: string }>()
  return { result: row?.result, ...JSON.parse(row?.decision_json ?? '{}') }
}
it.each([
  ['no_candidate', question, () => model('new', undefined, () => false), { answer_none: 1 }],
  ['kind_uncertain', question, () => model('defer'), undefined],
] as const)('records the step that ended an assessment as the fixed code %s', async (detail, text, f, extraction) => {
  await prepare(text, answer, null)
  await run(f())
  const recorded = await learningDetail()
  expect(recorded).toMatchObject({ result: 'deferred', reason: 'not_reusable', detail })
  expect(recorded.extraction).toEqual(extraction)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
// 18 inquiries deferred as `no_candidate` (2026-11-28〜12-02) had to be read by hand: the model's choices are not
// kept. The audit now counts, per question part, the first extraction check it failed, without any text.
it('counts each question part by the extraction check that stopped it, without text', async () => {
  await prepare('Where should we leave used towels tomorrow?', answer, null)
  await run(model())
  const recorded = await learningDetail()
  expect(recorded).toMatchObject({ detail: 'no_candidate', stage: 'extraction', extraction: { question_unusable: 1 } })
  expect(JSON.stringify(recorded.extraction)).not.toMatch(/towel|tomorrow|basket/iu)
})

// Chinese and Korean questions were a third of the requests and were never learned (2026-11-05〜28). The FAQ is
// kept in the language of the catalog the same guests search: Japanese for Chinese and Korean, English for Latin.
async function learned() {
  const published = await faqs(local, await property(local, ids.tenant, ids.property))
  return { published, faq: published.find(f => f.id.startsWith('learned_')) }
}
it('learns a Chinese question with the host Japanese answer as a Japanese FAQ that the next Chinese guest finds', async () => {
  const zh = '請問用過的毛巾要放在哪裡？'
  await prepare(zh, japaneseAnswer, null)
  await run(model())
  const { published, faq } = await learned()
  expect(faq).toMatchObject({ language: 'ja', patterns: [zh], template: japaneseAnswer, autoSendOk: false })
  const next = parsed('毛巾用完要放哪裡？')
  expect(semanticCatalog(structuredViews(next.body, next.structure), published, {}).map(f => f.id)).toContain(faq!.id)
})
it('learns a Korean question answered in English as a checked Japanese translation', async () => {
  const ko = '사용한 수건은 어디에 두면 되나요?'
  const run_ = translation(japaneseAnswer, answer)
  await prepare(ko, answer, null)
  await run(model())
  expect(run_).toHaveBeenCalled()
  expect((await learned()).faq).toMatchObject({ language: 'ja', patterns: [ko], template: japaneseAnswer })
})
it('learns a question in another Latin-script language as an English FAQ', async () => {
  const fr = 'Où devons-nous laisser les serviettes utilisées ?'
  await prepare(fr, answer, null)
  await run(model('new', undefined, undefined, 'other'))
  expect((await learned()).faq).toMatchObject({ language: 'en', patterns: [fr], template: answer })
})
it('does not learn when the model names English or Japanese for a question in another language', async () => {
  await prepare('請問用過的毛巾要放在哪裡？', japaneseAnswer, null)
  await run(model('new', undefined, undefined, 'ja'))
  expect((await learned()).faq).toBeUndefined()
  expect(await learningDetail()).toMatchObject({ detail: 'no_candidate', extraction: { language_mismatch: 1 } })
})

// Questions asked before 2026-11-28 never reached learning. The backfill judges the replies sent within a day of
// a stored question with the same assessment, publishes only a sure fact and sends nothing.
async function backfillFixture(laterReply = 'Checkout is at 11:00. Thank you very much for staying with us.') {
  at = Math.floor(Date.now() / 1000) * 1000 - 3 * 86400000
  local = await betaEnv({ after: Math.floor(at / 1000) - 60 })
  c = await connection(local, ids.connection)
  const original = await prepare(question, answer, 'unclear')
  await saveHostNotice(local, c, parsed(laterReply, true), meta('later-notice', at + 2 * 86400000))
  return original
}
it('backfills a past question from the reply sent within a day and ignores later host messages', async () => {
  const original = await backfillFixture()
  const f = model()
  const result = await backfillHostFaq(local, ids.tenant, ids.item, f)
  expect(result).toMatchObject({ result: 'published', reason: 'new_standing_answer' })
  const sent = f.mock.calls.map(call => JSON.parse(String(call[1]?.body)).state.host_replies as string[])
  expect(sent.every(r => r.length === 1 && r[0].includes('towels') && !r[0].includes('Checkout is at'))).toBe(true)
  expect((await learned()).faq).toMatchObject({ patterns: [question], template: answer, autoSendOk: false })
  expect(
    await env.DB.prepare(
      "SELECT actor_id FROM audit_events WHERE event='host_faq_learned' ORDER BY created_at DESC LIMIT 1",
    ).first(),
  ).toEqual({ actor_id: 'system:host-faq-backfill' })
  expect(await inbox(local, ids.tenant, ids.item)).toEqual(original)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
  // Running it again adds nothing.
  expect(await backfillHostFaq(local, ids.tenant, ids.item, model())).toMatchObject({
    result: 'deferred',
    reason: 'duplicate',
  })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(2)
})
it('keeps a backfilled candidate for owner review and counts its next accepted copyable LINE reply once', async () => {
  const item = await backfillFixture()
  const judge = model()
  const result = await backfillHostFaq(local, ids.tenant, item.id, async (input, init) => {
    const response = await judge(input, init)
    const assessment = await response.json<{ answers: Record<string, unknown> }>()
    if (assessment.answers.probe_scope_0)
      assessment.answers.probe_scope_0 = {
        type: 'choice',
        choice: 'pass',
        confidence: 0.88,
        probabilities: { uncertain: 0.04, fail: 0.04, pass: 0.92 },
      }
    return Response.json(assessment)
  })
  expect(result).toMatchObject({ result: 'deferred', reason: 'verification_pending_approval', pending: 1 })
  expect(await backfillHostFaq(local, ids.tenant, item.id, judge)).toEqual(result)
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  const owner = await hostFaqReview(local, item, true)
  expect(owner?.hostReplies).toEqual([{ text: answer, sentAt: at + 10000 }])
  expect(owner?.pending).toEqual([{ language: 'en', question, answer, reason: 'verification' }])
  expect((await hostFaqReview(local, item, false))?.pending).toBeUndefined()
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })

  const p = await property(local, ids.tenant, ids.property)
  const faqId = 'reviewed_' + 'a'.repeat(32)
  const approved = await worker.fetch(
    new Request(local.APP_ORIGIN + '/api/properties/' + p.id + '/faqs', {
      method: 'PUT',
      headers: {
        origin: local.APP_ORIGIN,
        cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
        'x-csrf-token': 'csrf-owner',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        faqs: [
          ...(await faqs(local, p)),
          {
            id: faqId,
            language: 'en',
            category: 'checkout',
            patterns: [question],
            template: answer,
            autoSendOk: false,
          },
        ],
        approved: true,
        expectedConfigRevision: p.config_revision,
        learningSource: owner!.source,
        standingRuleConfirmed: true,
        conditionsConfirmed: true,
      }),
    }),
    local,
  )
  expect(approved.status).toBe(200)
  expect((await hostFaqReview(local, item, true))?.pending).toBeUndefined()

  const active = await property(local, ids.tenant, ids.property)
  const catalog = await faqs(local, active)
  const next = parsed('Where do we put used towels at checkout?')
  const views = structuredViews(next.body, next.structure)
  const provider = mockProviders({ classification: { faq: faqId, category: 'checkout' } })
  const facts = { wifi_ssid: 'Guest', wifi_password: 'private-password' }
  const semantic = await assessSemanticFaq(local, views, catalog, facts, provider.mock)
  const reply = await semanticFaqReply(semantic, views, catalog, facts)
  expect(reply).toMatchObject({ draft: answer, faqIds: [faqId], status: 'draft_only' })
  const nextId = crypto.randomUUID()
  const saved = await seedInbox('draft_only', nextId, 'next-inquiry', Date.now(), {
    ...next,
    draft: answer,
    preparedDraft: answer,
    draftSource: 'template',
    replySupport: evidenceReference(active, reply.faqIds),
    faqResolution: reply.resolution,
    notificationIntent: await assessNotificationIntent(local, views, provider.mock),
  })
  await env.DB.prepare('UPDATE inbox SET config_revision=?,faq_revision=?,decision_json=? WHERE id=?')
    .bind(active.config_revision, active.faq_revision, JSON.stringify(semantic), nextId)
    .run()
  local = {
    ...local,
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    DAILY_AUDIT_ENABLED: 'true',
    LINE_AUDIT_EMAIL: 'owner@example.test',
    AI: { run: vi.fn(async () => ({ choices: [{ finish_reason: 'stop', message: { content: '{"findings":[]}' } }] })) },
  } as unknown as ManagedEnv
  const prepared = await prepareInquiryNotification(local, await inbox(local, ids.tenant, nextId), saved)
  expect(prepared.decision).toBe('answer')
  expect(prepared.card.contents.footer.contents[0]).toMatchObject({
    action: { type: 'clipboard', clipboardText: answer },
  })
  for (const batch of ['synthetic-first', 'synthetic-second']) {
    await env.DB.batch(
      await lineReportAttemptStatements(local, ids.tenant, 'routed', batch, [nextId], [prepared.card], [nextId]),
    )
    await env.DB.batch(
      await lineReportResultStatements(local, ids.tenant, 'routed', batch, 'accepted', 'provider_accepted'),
    )
  }
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
  await auditTenant(local, ids.tenant)
  const counts = await env.DB.prepare('SELECT counts_json FROM daily_audit_runs').first<string>('counts_json')
  expect(JSON.parse(counts!)).toMatchObject({ learnedFaqReuse: { acceptedInquiries: 1, trackedCopyable: 1 } })
  expect(provider.sends).toEqual([])
  expect(provider.requests.every(r => r.url === 'https://api.typesafe.ai/v1/systemone')).toBe(true)
})
it('does not save a backfilled candidate if a different guest question arrives inside the reply window', async () => {
  await backfillFixture()
  const judge = model('new', () => saveGuest('What time does the bus leave?', 'semantic_faq_missing', at + 5000))
  expect(await backfillHostFaq(local, ids.tenant, ids.item, judge)).toMatchObject({
    result: 'skipped',
    reason: 'source_or_version_changed',
  })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='host_faq_learned'").first()).toEqual(
    { n: 0 },
  )
})
it('does not offer a one-off backfilled reply as an owner FAQ candidate', async () => {
  const item = await prepare()
  const result = await backfillHostFaq(local, ids.tenant, item.id, model('one_off'))
  expect(result).toMatchObject({ result: 'deferred', reason: 'one_off', pending: 0, faqIds: [] })
  expect(await hostFaqReview(local, item, true)).toMatchObject({ reason: 'one_off', candidate: null })
  expect((await property(local, ids.tenant, ids.property)).faq_revision).toBe(1)
})
it('backfills nothing for an answered question or one whose only reply came more than a day later', async () => {
  await backfillFixture()
  const answered = await seal(local, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: ids.item }), {
    ...parsed(question),
    faqResolution: {
      version: 'managed-semantic-faq-v1' as const,
      kind: 'faq' as const,
      guestLanguage: 'en' as const,
      replyLanguage: 'en' as const,
      pendingParts: [],
    },
  })
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind(answered, ids.item).run()
  const f = model()
  expect(await backfillHostFaq(local, ids.tenant, ids.item, f)).toMatchObject({
    result: 'skipped',
    reason: 'already_answered',
  })
  await reset()
  await seed('draft_only')
  at = Date.now() - 3 * 86400000
  local = await betaEnv({ after: Math.floor(at / 1000) - 60 })
  c = await connection(local, ids.connection)
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  await prepare(question, answer, 'unclear', 25 * 3600000)
  expect(await backfillHostFaq(local, ids.tenant, ids.item, f)).toMatchObject({
    result: 'skipped',
    reason: 'no_reply_within_a_day',
  })
  expect(f).not.toHaveBeenCalled()
})
