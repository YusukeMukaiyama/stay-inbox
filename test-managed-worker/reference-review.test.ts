import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  seed,
  ids,
  betaEnv,
  lineProviders,
  metadata,
  verifiedNotification,
  seedRoutedLine,
  seedInbox,
  routedLineRecipientId,
  req,
  type Classification,
} from './fixtures'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification } from '../src/managed/notification-structure'
import { saveHostNotice } from '../src/managed/host-replies'
import { matchesReferenceContext, predictionModel, referenceContext } from '../src/managed/reference-context'
import { referenceReview, confirmReference } from '../src/managed/reference-review'
import { connection, inbox } from '../src/managed/db'
import { hash, inboxAad, open, seal } from '../src/managed/crypto'
import { ContentSchema, type Content, type ManagedEnv, type Auth } from '../src/managed/types'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import { flushTenantNotifications } from '../src/managed/notification-delivery'
import { accountAad, recipientAad, recipientLineAad } from '../src/managed/notification-settings'
import worker from '../src/managed/index'

const comparisons = ['request', 'condition', 'assumption', 'language', 'concreteness'].map(axis => ({
  axis,
  sourceJa: '元依頼',
  answerJa: '対応案',
  matched: true,
  noteJa: '',
}))

it('reports the shared reference and translation quota before making an AI call', async () => {
  const bucket = new Date().toISOString().slice(0, 10)
  await env.DB.prepare("INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,'draft_calls',30)")
    .bind(ids.tenant, bucket)
    .run()
  const run = local.AI!.run
  await expect(
    predictionModel(
      local,
      ids.tenant,
    )({
      stage: 'generate',
      payload: {},
      instructions: 'Synthetic test',
      jsonSchema: {},
      maxInputBytes: 1000,
      maxOutputTokens: 20,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('quota_exhausted')
  expect(run).not.toHaveBeenCalled()
})

let local: ManagedEnv, auth: Auth
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-29T05:00:00Z'))
  auth = await seed('draft_only')
  local = {
    ...(await betaEnv()),
    REFERENCE_REPLIES_ENABLED: 'true',
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    AI: {
      run: vi.fn(async (_model: string, raw: unknown) => {
        const body = raw as { response_format: { json_schema: { name: string } }; messages: { content: string }[] }
        const stage = body.response_format.json_schema.name
        if (stage.startsWith('line_language_')) {
          const payload = JSON.parse(body.messages[1].content) as { jobs: { id: string; original: string }[] }
          const value = stage.endsWith('review')
            ? { checks: payload.jobs.map(j => ({ id: j.id, faithful: true, complete: true, japanese: true })) }
            : {
                translations: payload.jobs.map(j => ({
                  id: j.id,
                  text:
                    j.id === 'reply'
                      ? 'Wi-Fiのネットワークとパスワード：' +
                        (j.original.match(/\[\[LINEVALUE_[^\]]+\]\]/g) ?? []).join(' / ')
                      : j.original.includes('Wi-Fi')
                        ? 'Wi-Fiのパスワードを教えてください。'
                        : '入室の可否・対応について確認したいです。' +
                          (j.original.match(/\[\[LINEVALUE_[^\]]+\]\]/g) ?? []).join('と'),
                })),
              }
          return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }
        }
        const { latestGuestMessage } = JSON.parse(body.messages[1].content) as { latestGuestMessage?: string }
        const netflix = latestGuestMessage === 'Please log out of Netflix for us.'
        const requestJa = netflix ? 'Netflixからログアウトしてほしい' : '13時に入室できるか'
        const sentenceJa = netflix
          ? 'Netflixのログアウトは【お受けできます／お受けできません】。'
          : '13時からのチェックインは【お受けできます／お受けできません】。'
        const value =
          stage === 'reference_generate'
            ? {
                summaryJa: requestJa,
                requestsJa: [requestJa],
                knownFacts: [],
                replyParts: [
                  {
                    textJa: sentenceJa,
                    use: 'proposal',
                    factSourceIds: [],
                  },
                ],
                checks: [
                  {
                    sentenceJa,
                    labelJa: netflix ? 'Netflixログアウトの可否' : '今回の13時入室と料金',
                    kind: netflix ? 'action_acceptance' : 'permission',
                    reasonJa: '直接の根拠はなく、今回の可否を推測せず空欄にしています。',
                    basis: 'general_guess',
                    sourceIds: [],
                    scope: 'this_case',
                  },
                ],
              }
            : stage === 'reference_review'
              ? {
                  partAudits: [
                    {
                      part: 1,
                      latestGuestQuote: latestGuestMessage,
                      unverifiedJa: [requestJa],
                    },
                  ],
                  comparisons,
                  revisedPlan: null,
                  issuesJa: [],
                  requestsCovered: true,
                  actorsAndStagesCorrect: true,
                  assumptionsDisclosed: true,
                  substantive: true,
                }
              : stage === 'reference_backtranslate'
                ? {
                    partsJa: [
                      body.messages.some(m => m.content.includes('unavailable'))
                        ? '今回は13時からのチェックインはできません。'
                        : '今回のご予約は13時からチェックインできます。',
                    ],
                  }
                : {
                    partsNative: [
                      body.messages.some(m => m.content.includes('できません'))
                        ? 'For this reservation, check-in from 13:00 is unavailable.'
                        : 'For this reservation, you may check in from 13:00.',
                    ],
                  }
        return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }
      }) as unknown as NonNullable<ManagedEnv['AI']>['run'],
    },
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
async function reviewedInbox(id: string) {
  const row = await inbox(local, ids.tenant, id)
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  if (!content.referenceDraft) return row
  await vi.waitFor(async () => {
    const result = await env.DB.prepare(
      "SELECT result FROM audit_events WHERE event='reference_review_result' AND inbox_id=?",
    )
      .bind(id)
      .first()
    expect(result).not.toBeNull()
  })
  return inbox(local, ids.tenant, id)
}
async function ingest(
  body = 'Can we check in at 13:00 for free?',
  language = 'en',
  classification: Classification = {},
) {
  const providers = lineProviders({
    body,
    classification: { faq: 'none', request: 'information', language, ...classification },
  })
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  const row = (await env.DB.prepare("SELECT id FROM inbox WHERE message_id='gmail-message'").first<{ id: string }>())!
  return { providers, row: await reviewedInbox(row.id) }
}

const confirmedValues = {
  kind: 'prediction',
  confirmedAssumptionIds: ['a1'],
  valuesJa: ['13時からのチェックインはお受けできます。'],
  assumptionsApproved: true,
}
const predictionCalls = () =>
  (local.AI!.run as ReturnType<typeof vi.fn>).mock.calls.filter(args =>
    (args[1] as { response_format: { json_schema: { name: string } } }).response_format.json_schema.name.startsWith(
      'reference_',
    ),
  )
it.each([
  ['uses time beyond the old per-call limit', 30000, 60000, 'ready'],
  ['falls back after 45 seconds of review', 46000, 60000, 'timeout'],
  ['falls back at the existing LINE batch deadline', 30000, 10000, 'timeout'],
] as const)(
  'schedules one LINE before verification and %s',
  async (_case, delay, timeUntilDelivery, expectedResult) => {
    local.REFERENCE_REPLIES_LINE_ENABLED = 'true'
    local.NOTIFICATION_EMAIL = { send: vi.fn(async () => ({ messageId: 'synthetic' })) }
    await seedRoutedLine(local)
    const startedAt = Date.now()
    const scheduledAt = startedAt + 23000 + timeUntilDelivery
    if (timeUntilDelivery < 60000) {
      await seedInbox('review', ids.item, 'older-inquiry')
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO notification_events(id,tenant_id,source_hash,not_before,urgent,created_at,expires_at)
          VALUES(?,?,'synthetic',?,0,?,?)`,
        ).bind(ids.item, ids.tenant, scheduledAt, startedAt, startedAt + 3600000),
        env.DB.prepare('INSERT INTO notification_deliveries(event_id,recipient_id) VALUES(?,?)').bind(
          ids.item,
          routedLineRecipientId,
        ),
      ])
    }
    const run = local.AI!.run as ReturnType<typeof vi.fn>
    const underlying = run.getMockImplementation()! as (...args: unknown[]) => Promise<unknown>
    let due: number | null | undefined
    let storedDraft: boolean | undefined
    let draftKeptPrivate: boolean | undefined
    run.mockImplementation(async (...args: unknown[]) => {
      const stage = (args[1] as { response_format: { json_schema: { name: string } } }).response_format.json_schema.name
      const value = await underlying(...args)
      if (stage === 'reference_generate') vi.spyOn(Date, 'now').mockReturnValue(startedAt + 23000)
      if (stage === 'reference_review') {
        due = await env.DB.prepare(
          "SELECT not_before FROM notification_events WHERE id IN (SELECT id FROM inbox WHERE message_id='gmail-message')",
        ).first<number>('not_before')
        const row = await env.DB.prepare(
          "SELECT id,tenant_id,connection_id,content_cipher FROM inbox WHERE message_id='gmail-message'",
        ).first<{
          id: string
          tenant_id: string
          connection_id: string
          content_cipher: string
        }>()
        if (row) {
          const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher))
          storedDraft = Boolean(content.referenceDraft) && content.predictionReference?.status === 'checks_only'
          const detail = await req('/api/inbox/' + row.id)
          draftKeptPrivate = detail.ok && !(await detail.text()).includes('referenceDraft')
        }
        vi.spyOn(Date, 'now').mockReturnValue(startedAt + 23000 + delay)
      }
      return value
    })
    const { row, providers } = await ingest()
    const mock = providers.mock.getMockImplementation()!
    providers.mock.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://api.line.me/v2/bot/info')
        return Response.json({ userId: 'U' + 'f'.repeat(32), basicId: '@synthetic' })
      return mock(input, init)
    })
    expect(storedDraft).toBe(true)
    expect(draftKeptPrivate).toBe(true)
    expect(due).toBe(scheduledAt)
    const review = await env.DB.prepare(
      "SELECT result FROM audit_events WHERE event='reference_review_result' AND inbox_id=?",
    )
      .bind(row.id)
      .first<string>('result')
    expect(review).toBe(expectedResult)
    expect(providers.line).toEqual([])
    vi.spyOn(Date, 'now').mockReturnValue(Math.max(Date.now(), scheduledAt + 1))
    await flushTenantNotifications(local, ids.tenant)
    await flushTenantNotifications(local, ids.tenant)
    expect(providers.line).toHaveLength(1)
    expect(providers.line[0].body).toContain(expectedResult === 'ready' ? '参考返信文' : '判定保留')
    expect(providers.sends).toEqual([])
    expect(local.NOTIFICATION_EMAIL!.send).not.toHaveBeenCalled()
  },
)

it('shows a connectivity check on the Wi-Fi incident card even when a reference needs confirmation', async () => {
  const { row, providers } = await ingest('The Wi-Fi is not working. Can you help us?')
  expect(row.reason).toBe('wifi_service_issue')
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  expect(content.predictionReference?.plan?.assumptions.length).toBeGreaterThan(0)
  const result = await prepareInquiryNotification({ ...local, REFERENCE_REPLIES_LINE_ENABLED: 'true' }, row, content)
  expect(result.decision).toBe('reference')
  expect(result.reference).toBeNull()
  expect(result.card.altText).toContain('Wi-Fiの接続不具合')
  expect(JSON.stringify(result.card)).toContain('ほかの端末もつながらないか')
  expect(JSON.stringify(result.card)).not.toContain('13時')
  expect(providers.sends).toEqual([])
})

it('requires every disclosed assumption to be confirmed before completing a reply', async () => {
  const { row } = await ingest()
  const review = (await referenceReview(local, row))!
  expect(review.proposal.assumptions).toHaveLength(1)
  const body = { sourceKey: review.sourceKey, revisionKey: review.revisionKey, values: confirmedValues }
  await expect(
    confirmReference(local, auth, row.id, { ...body, values: { ...confirmedValues, confirmedAssumptionIds: [] } }),
  ).rejects.toThrow('reference_incomplete')
  const result = await confirmReference(local, auth, row.id, body)
  expect(result?.confirmed?.replyJa).toContain('13時')
  expect(predictionCalls()).toHaveLength(4)
})

it('completes a real ingestion reference, persists conditions, and leaves draft, FAQ, delivery and status unchanged', async () => {
  const { providers, row } = await ingest()
  const review = (await referenceReview(local, row))!
  expect(review?.confirmed).toBeNull()
  expect(review?.proposal.kind).toBe('prediction')
  const counts = async () =>
    Promise.all(
      ['notification_events', 'notification_deliveries', 'line_outbox', 'faq_versions'].map(t =>
        env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first(),
      ),
    )
  const before = await counts(),
    requests = providers.requests.length
  const result = await confirmReference(local, auth, row.id, {
    sourceKey: review.sourceKey,
    revisionKey: review.revisionKey,
    values: confirmedValues,
  })
  expect(result?.confirmed?.replyNative).toContain('13:00')
  const current = await inbox(local, ids.tenant, row.id)
  const content = ContentSchema.parse(await open(local, inboxAad(current), current.content_cipher!))
  expect(content).toMatchObject({ draft: '', draftSource: 'none', faqResolution: { kind: 'missing' } })
  expect(current.status).toBe('review')
  expect(await counts()).toEqual(before)
  expect(providers.requests).toHaveLength(requests)
  expect(providers.sends).toEqual([])
  await expect(
    confirmReference(local, auth, row.id, {
      sourceKey: review.sourceKey,
      revisionKey: review.revisionKey,
      values: confirmedValues,
    }),
  ).rejects.toThrow('reference_changed')
})

it('adds the alpha reference to the existing question card only when the separate LINE switch is enabled', async () => {
  const { row } = await ingest()
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  const normal = await prepareInquiryNotification(local, row, content)
  const enabled = await prepareInquiryNotification({ ...local, REFERENCE_REPLIES_LINE_ENABLED: 'true' }, row, content)
  expect(normal.decision).toBe('reference')
  expect(enabled.decision).toBe(normal.decision)
  expect(JSON.stringify(normal.card)).not.toContain('参考返信文')
  expect(JSON.stringify(enabled.card)).toContain('参考返信文')
  expect(JSON.stringify(enabled.card)).not.toContain('clipboard')
  expect(await referenceReview({ ...local, REFERENCE_REPLIES_ENABLED: 'false' }, row)).toBeNull()
})

// The provider boundary is intercepted: these checks exercise real ingestion, D1/DO,
// batching and saved HTTP payloads, without sending a message outside the test runtime.
it.each(['faq', 'reference'] as const)(
  'preserves the %s answer through ingestion, delivery and the durable LINE report',
  async kind => {
    local.REFERENCE_REPLIES_LINE_ENABLED = 'true'
    local.LINE_AUDIT_EMAIL = 'owner@example.test'
    local.NOTIFICATION_EMAIL_FROM = 'notify@verified.example.test'
    local.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['owner@example.test'])
    local.NOTIFICATION_EMAIL = { send: vi.fn(async () => ({ messageId: 'synthetic-report' })) }
    const account = 'U' + 'd'.repeat(32)
    await env.DB.prepare('INSERT INTO notification_settings(tenant_id,revision,enabled,created_at) VALUES(?,1,1,?)')
      .bind(ids.tenant, Date.now())
      .run()
    await env.DB.prepare(
      'INSERT INTO tenant_line_accounts(tenant_id,account_key,official_id,credentials_cipher,updated_at) VALUES(?,?,?,?,?)',
    )
      .bind(
        ids.tenant,
        account,
        '@synthetic',
        await seal(local, accountAad(ids.tenant), {
          accessToken: 'synthetic-channel-token',
          channelSecret: 'a'.repeat(32),
        }),
        Date.now(),
      )
      .run()
    await env.DB.prepare(
      'INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled,operator,line_cipher,line_hash) VALUES(?,?,?,0,1,0,?,?)',
    )
      .bind(
        ids.user,
        ids.tenant,
        await seal(local, recipientAad(ids.tenant, ids.user), { name: 'Synthetic host', email: null }),
        await seal(local, recipientLineAad(ids.tenant, ids.user), 'U' + 'a'.repeat(32)),
        await hash('U' + 'a'.repeat(32)),
      )
      .run()
    const providers = lineProviders({
      body: kind === 'faq' ? 'What is the Wi-Fi password?' : 'Can we check in at 13:00 for free?',
      classification: { faq: kind === 'faq' ? 'wifi' : 'none', request: 'information', language: 'en' },
    })
    const original = providers.mock.getMockImplementation()!
    providers.mock.mockImplementation(async (input, init) => {
      const request = new Request(input, init),
        path = new URL(request.url).pathname
      if (new URL(request.url).origin === 'https://api.line.me') {
        if (path === '/v2/bot/info') return Response.json({ userId: account, basicId: '@synthetic' })
        if (path === '/v2/bot/message/quota') return Response.json({ type: 'limited', value: 200 })
        if (path === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: 0 })
        if (path !== '/v2/bot/message/push') throw Error('unexpected_line_endpoint')
      }
      return original(input, init)
    })
    const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      new MailboxCoordinator(state, local).sync(ids.connection),
    )
    expect(result).toEqual({ ok: true })
    await reviewedInbox((await env.DB.prepare('SELECT id FROM inbox').first<string>('id'))!)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
    await flushTenantNotifications(local, ids.tenant)
    expect(providers.line).toHaveLength(1)
    const payload = JSON.parse(providers.line[0].body) as { messages: unknown[] }
    expect(JSON.stringify(payload.messages)).toContain(kind === 'faq' ? 'FAQに基づく返信案' : '参考返信文')
    expect(JSON.stringify(payload.messages)).toContain(kind === 'faq' ? 'private-password' : '13時')
    const reports = await env.DB.prepare(
      'SELECT id,state,payload_cipher FROM line_delivery_reports WHERE source_kind=?',
    )
      .bind('routed')
      .all<{ id: string; state: string; payload_cipher: string }>()
    expect(reports.results).toHaveLength(1)
    expect(reports.results[0].state).toBe('accepted')
    const saved = (await open(
      local,
      `line-report:${ids.tenant}:${reports.results[0].id}`,
      reports.results[0].payload_cipher,
    )) as { messages: unknown[] }
    expect(saved.messages).toEqual(payload.messages)
    await flushTenantNotifications(local, ids.tenant)
    expect(providers.line).toHaveLength(1)
    expect(providers.sends).toEqual([])
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status IN ('sending','sent','send_unknown')").first(),
    ).toEqual({ n: 0 })
    if (kind === 'faq') {
      expect(predictionCalls()).toHaveLength(0)
      expect(JSON.stringify(payload.messages)).toContain('Wi-Fiのネットワークとパスワード')
      expect(JSON.stringify(payload.messages)).toContain('What is the Wi-Fi password?')
    }
  },
)

it('rejects changed source text, property versions, closed cases and unknown values', async () => {
  const { row } = await ingest()
  const review = (await referenceReview(local, row))!
  await expect(confirmReference(local, auth, row.id, { ...review, values: confirmedValues })).rejects.toThrow()
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  const changed = await seal(local, inboxAad(row), { ...content, body: content.body.replace('13:00', '14:00') })
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind(changed, row.id).run()
  expect(await referenceReview(local, await inbox(local, ids.tenant, row.id))).toBeNull()
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind(row.content_cipher, row.id).run()
  await env.DB.prepare('UPDATE properties SET faq_revision=2 WHERE id=?').bind(ids.property).run()
  expect(await referenceReview(local, row)).toBeNull()
  await env.DB.prepare('UPDATE properties SET faq_revision=1 WHERE id=?').bind(ids.property).run()
  await env.DB.prepare("UPDATE inbox SET status='closed' WHERE id=?").bind(row.id).run()
  expect(await referenceReview(local, await inbox(local, ids.tenant, row.id))).toBeNull()
})

it('authorizes the API for an acting tenant member, requires CSRF and refuses viewer access', async () => {
  const { row } = await ingest()
  const request = (
    method: string,
    session = 'session-owner-00000000000000000000000000000',
    csrf = 'csrf-owner',
    body?: unknown,
  ) =>
    worker.fetch(
      new Request(local.APP_ORIGIN + '/api/inbox/' + row.id + '/reference', {
        method,
        headers: {
          cookie: '__Host-managed_session=' + session,
          origin: local.APP_ORIGIN,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      local,
    )
  expect((await request('GET', 'session-viewer-0000000000000000000000000000')).status).toBe(403)
  const review = (await referenceReview(local, row))!
  const body = {
    sourceKey: review.sourceKey,
    revisionKey: review.revisionKey,
    values: confirmedValues,
  }
  expect((await request('PUT', 'session-owner-00000000000000000000000000000', 'wrong', body)).status).toBe(403)
  expect((await request('PUT', 'session-owner-00000000000000000000000000000', 'csrf-owner', body)).status).toBe(200)
  expect(await hash('not-a-cipher')).not.toBe(review.revisionKey)
})

it('allows only one concurrent confirmation and rolls back confirmation when audit fails', async () => {
  const { row } = await ingest()
  const review = (await referenceReview(local, row))!
  const body = {
    sourceKey: review.sourceKey,
    revisionKey: review.revisionKey,
    values: confirmedValues,
  }
  const results = await Promise.allSettled([
    confirmReference(local, auth, row.id, body),
    confirmReference(local, auth, row.id, body),
  ])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const current = await inbox(local, ids.tenant, row.id)
  const fresh = (await referenceReview(local, current))!
  await env.DB.prepare(
    "CREATE TRIGGER reference_audit_failure BEFORE INSERT ON audit_events WHEN NEW.event='reference_reply_confirmed' BEGIN SELECT RAISE(ABORT,'synthetic audit error'); END",
  ).run()
  await expect(confirmReference(local, auth, row.id, { ...body, revisionKey: fresh.revisionKey })).rejects.toThrow()
  expect((await inbox(local, ids.tenant, row.id)).content_cipher).toBe(current.content_cipher)
})

it.each(['host', 'guest'])(
  'invalidates a completed reply after a newer %s notice and after disconnection',
  async speaker => {
    const { row } = await ingest()
    const review = (await referenceReview(local, row))!
    await confirmReference(local, auth, row.id, {
      sourceKey: review.sourceKey,
      revisionKey: review.revisionKey,
      values: confirmedValues,
    })
    const current = await inbox(local, ids.tenant, row.id)
    await env.DB.prepare("UPDATE connections SET status='disconnected' WHERE id=?").bind(ids.connection).run()
    expect(await referenceReview(local, current)).toBeNull()
    await env.DB.prepare("UPDATE connections SET status='active' WHERE id=?").bind(ids.connection).run()
    expect((await referenceReview(local, current))?.confirmed).not.toBeNull()
    // Reuse a saved, synthetic guest-link shape; its host counterpart must invalidate the answer.
    await env.DB.prepare(
      `INSERT INTO airbnb_message_links(id,tenant_id,connection_id,message_id,listing_id,conversation_hash,speaker,sent_at,received_at,content_cipher,expires_at)
    SELECT 'new-host-link',tenant_id,connection_id,'new-host-message',listing_id,conversation_hash,?,sent_at+1,received_at+1,content_cipher,expires_at
    FROM airbnb_message_links WHERE inbox_id=? LIMIT 1`,
    )
      .bind(speaker, row.id)
      .run()
    expect(await referenceReview(local, current)).toBeNull()
  },
)

it('falls back to specific checks without a guest reply when the provider review fails', async () => {
  const run = local.AI!.run as ReturnType<typeof vi.fn>
  const original = run.getMockImplementation()! as (...args: unknown[]) => Promise<unknown>
  run.mockImplementation(async (...args: unknown[]) => {
    const body = args[1] as { response_format: { json_schema: { name: string } } }
    if (body.response_format.json_schema.name === 'reference_review')
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                partAudits: [
                  {
                    part: 1,
                    latestGuestQuote: 'Can we check in at 13:00 for free?',
                    unverifiedJa: ['13時からのチェックインは【'],
                  },
                ],
                comparisons,
                revisedPlan: null,
                issuesJa: ['依頼が未解決'],
                requestsCovered: false,
                actorsAndStagesCorrect: true,
                assumptionsDisclosed: true,
                substantive: true,
              }),
            },
          },
        ],
      }
    return original(...args)
  })
  local.REFERENCE_REPLIES_LINE_ENABLED = 'true'
  const { row, providers } = await ingest()
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  expect(content.predictionReference?.status).toBe('checks_only')
  const audit = await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='decision' AND inbox_id=?")
    .bind(row.id)
    .first<{ decision_json: string }>()
  expect(JSON.parse(audit!.decision_json)).toMatchObject({
    referenceContextCounts: { previousHostTurns: 0, previousGuestTurns: 0, approvedRules: expect.any(Number) },
  })
  const review = await env.DB.prepare(
    "SELECT decision_json FROM audit_events WHERE event='reference_review_result' AND inbox_id=?",
  )
    .bind(row.id)
    .first<string>('decision_json')
  expect(JSON.parse(review!)).toMatchObject({
    referenceDiagnostic: { stage: 'review', reason: 'request_review_failed', detail: 'review_verdict', calls: 2 },
  })
  expect(review).not.toContain('依頼が未解決')
  const prepared = await prepareInquiryNotification(local, row, content)
  expect(prepared.reference).toBeNull()
  expect(JSON.stringify(prepared.card)).toContain('今回の13時入室と料金')
  expect(JSON.stringify(prepared.card)).not.toContain('13時からのチェックインは')
  expect(providers.sends).toEqual([])
})

it('completes an edited confirmation from the host sentence and translates only the completed reply', async () => {
  const { row } = await ingest()
  const review = (await referenceReview(local, row))!
  const result = await confirmReference(local, auth, row.id, {
    sourceKey: review.sourceKey,
    revisionKey: review.revisionKey,
    values: { ...confirmedValues, valuesJa: ['今回は13時からのチェックインはできません。'] },
  })
  expect(result?.confirmed?.replyJa).toBe('今回は13時からのチェックインはできません。')
  expect(result?.confirmed?.replyNative).toContain('unavailable')
  expect(result?.confirmed?.replyNative).not.toContain('no extra charge')
  // generate and review, then the translation of the completed reply and its read-back; the blank reply was not translated.
  expect(predictionCalls()).toHaveLength(4)
})

it('keeps a complete, current FAQ answer separate from alpha references and does not generate another answer', async () => {
  const { row, providers } = await ingest('What is the Wi-Fi password?', 'en', { faq: 'wifi' })
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  const prepared = await prepareInquiryNotification(local, row, content)
  expect(content.notificationIntent?.answer.choice).toBe('attention')
  expect(prepared.decision).toBe('answer')
  expect(JSON.stringify(prepared.card)).toContain('FAQに基づく返信案')
  expect(JSON.stringify(prepared.card)).not.toContain('アルファ')
  expect(predictionCalls()).toHaveLength(0)
  expect(providers.sends).toEqual([])
})
it.each([
  ['Can we check in at 13:00 for free?', 'decision'],
  ['Please log out of Netflix for us.', 'decision'],
])('prepares a reference for a non-FAQ guest action request: %s', async (body, request) => {
  const { row, providers } = await ingest(body, 'en', { request: request as Classification['request'] })
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  const prepared = await prepareInquiryNotification({ ...local, REFERENCE_REPLIES_LINE_ENABLED: 'true' }, row, content)
  expect(prepared.decision).toBe('reference')
  expect(prepared.referenceEligible).toBe(true)
  expect(content.predictionReference?.status).toBe('candidate')
  expect(JSON.stringify(prepared.card)).toContain('返信前に確認が必要です')
  expect(providers.sends).toEqual([])
})
it.each([
  ['Thank you!', 'no_request'],
  ['We have arrived.', 'no_request'],
  ['Maybe tomorrow.', 'uncertain'],
])('does not create LINE delivery or a prediction for non-request or uncertain mail: %s', async (body, request) => {
  const { row, providers } = await ingest(body, 'en', { request: request as Classification['request'] })
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  expect(['ignore', 'operator']).toContain((await prepareInquiryNotification(local, row, content)).decision)
  expect(providers.line).toEqual([])
  expect(local.AI!.run).not.toHaveBeenCalled()
})
it('stops the remaining prediction stages if the owner stops intake during generation', async () => {
  const run = local.AI!.run as ReturnType<typeof vi.fn>
  const original = run.getMockImplementation()! as (...args: unknown[]) => Promise<unknown>
  run.mockImplementation(async (...args: unknown[]) => {
    const value = await original(...args)
    await env.DB.prepare('UPDATE mailbox_settings SET enabled=0 WHERE tenant_id=? AND connection_id=?')
      .bind(ids.tenant, ids.connection)
      .run()
    return value
  })
  const { row, providers } = await ingest()
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  expect(content.predictionReference?.status).not.toBe('candidate')
  expect(run).toHaveBeenCalledTimes(1)
  expect(providers.line).toEqual([])
})

// A host's reply on one listing says nothing about another: a different house has its own rules.
function hostNotice(text: string, thread: string, listing: string, at: number): Content {
  const html = verifiedNotification(text).replace('<p>Guest</p>', '<p>Co-host</p>')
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
    listingId: listing,
    airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/' + thread,
  }
}
it("takes past host answers only from the property's own listing, never from another listing of the tenant", async () => {
  const { row } = await ingest()
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  // Past answers are read only before a known send time of the guest's message.
  const cutoff = content.internalDate
  const own = content.listingId!
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind(own, ids.property).run()
  const c = await connection(local, ids.connection, ids.tenant)
  const earlier = content.internalDate - 120000
  const meta = (id: string) => {
    const m = metadata(id, 'gmail-' + id, earlier + 1000)
    m.payload!.headers!.push({ name: 'Date', value: new Date(earlier).toUTCString() })
    return m
  }
  await saveHostNotice(
    local,
    c,
    hostNotice('Please put used towels in the bathroom basket.', '111', own, earlier),
    meta('own'),
  )
  await saveHostNotice(
    local,
    c,
    hostNotice('Please put used towels in the garden shed.', '222', '456', earlier),
    meta('other'),
  )
  const past = (await referenceContext(local, row, content, cutoff)).input.sources
    .filter(s => s.kind === 'past_answer')
    .map(s => s.text)
    .join('\n')
  expect(past).toContain('bathroom basket')
  expect(past).not.toContain('garden shed')
})

it('keeps the actual earlier conversation ahead of the property-wide limit and validates legacy saved context', async () => {
  const { row } = await ingest('Can we take the same shuttle?')
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  const listing = content.listingId!
  const thread = content.airbnbThreadUrl!.split('/').at(-1)!
  const cutoff = content.internalDate
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind(listing, ids.property).run()
  const c = await connection(local, ids.connection, ids.tenant)
  const sent = cutoff - 120000
  const hostText = 'For this booking, use the North shuttle.'
  for (const id of ['prior-host', 'prior-copy']) {
    const meta = metadata(id, id, sent + 1000)
    meta.payload!.headers!.push({ name: 'Date', value: new Date(sent).toUTCString() })
    await saveHostNotice(local, c, hostNotice(hostText, thread, listing, sent), meta)
  }
  await env.DB.batch(
    Array.from({ length: 40 }, (_, i) => {
      const id = 'other-conversation-' + i
      return env.DB.prepare(
        "INSERT INTO airbnb_message_links(id,tenant_id,connection_id,message_id,listing_id,conversation_hash,speaker,sent_at,received_at,expires_at) VALUES(?,?,?,?,?,?,'host',?,?,?)",
      ).bind(id, ids.tenant, ids.connection, id, listing, 'other', cutoff - 1000 - i, cutoff - 500, Date.now() + 60000)
    }),
  )
  const old = await referenceContext(local, row, content, cutoff, true)
  const current = await referenceContext(local, row, content, cutoff)
  expect(current.input.latestGuestMessage).toBe('Can we take the same shuttle?')
  expect(old.input.previousTurns).toEqual([])
  expect(current.input.previousTurns).toEqual([{ id: 't1', role: 'host', text: hostText }])
  expect(current.contextKey).not.toBe(old.contextKey)
  expect(
    await matchesReferenceContext(local, row, {
      ...content,
      predictionReference: { ...content.predictionReference!, sourceCutoffAt: cutoff, contextKey: old.contextKey },
    }),
  ).toBe(true)
})

it('keeps unconfirmed Latin-script reference replies in Japanese for the host to verify', async () => {
  local.REFERENCE_REPLIES_LINE_ENABLED = 'true'
  const { row, providers } = await ingest('Puis-je entrer à 13 h gratuitement ?', 'other')
  const content = ContentSchema.parse(await open(local, inboxAad(row), row.content_cipher!))
  expect(content.predictionReference).toMatchObject({ status: 'candidate', language: 'ja', replyNative: '' })
  const prepared = await prepareInquiryNotification(local, row, content)
  expect(prepared.reference).toMatchObject({ languageNeedsReview: true, language: 'ja', replyNative: '' })
  expect(JSON.stringify(prepared.card)).toContain('ゲストの言語をAirbnbの会話で確認')
  expect(JSON.stringify(prepared.card)).not.toContain('clipboardText')
  const review = (await referenceReview(local, row))!
  const completed = await confirmReference(local, auth, row.id, {
    sourceKey: review.sourceKey,
    revisionKey: review.revisionKey,
    values: confirmedValues,
  })
  expect(completed.confirmed).toMatchObject({ replyJa: confirmedValues.valuesJa[0], replyNative: '' })
  expect(predictionCalls()).toHaveLength(2)
  expect(providers.sends).toEqual([])
})
