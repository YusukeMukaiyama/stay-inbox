import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cfg, ids, seed, seedInbox, req, mockProviders, faq, verifiedNotification } from './fixtures'
import { DRAFT_QUESTION_VERSION } from '../src/managed/draft-judgment'
import { POLICY_VERSION } from '../src/managed/safety'
import { authenticatedAirbnb } from '../src/managed/gmail'
import { decodeGmailRaw } from '../src/gmail-push'
import PostalMime from 'postal-mime'
import { hash, seal } from '../src/managed/crypto'
import type { FaqsResponseDto, AuditDto } from '../src/managed/ui-contracts'

// Cases come from the product contract. Providers are healthy unless a case explicitly
// injects an outage: a failure in one gate must not hide a missing independent gate.
beforeEach(async () => {
  await seed('auto')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

async function outcome() {
  return env.DB.prepare('SELECT status,reason,urgent FROM inbox WHERE tenant_id=? AND message_id=?')
    .bind(ids.tenant, 'gmail-message')
    .first()
}
describe('automatic reply acceptance contract', () => {
  it('a Wi-Fi outage bypasses healthy Jev and generation and stays review-only', async () => {
    const providers = mockProviders({ historyMessage: true, body: 'The Wi-Fi is connected but there is no Internet.' })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toEqual({ status: 'review', reason: 'wifi_service_issue', urgent: 0 })
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(providers.sends).toHaveLength(0)
    const items = (await (await req('/api/inbox')).json()) as { content: { draft: string; draftSource: string } }[]
    expect(items[0].content).toMatchObject({ draft: '', draftSource: 'none' })
  })
  it('keeps identical Gmail IDs isolated between two connected accounts', async () => {
    const second = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,watch_expires_at,watch_renewed_at,created_at) VALUES(?,?,?,?,?,?,'active',?,?,?)",
    )
      .bind(
        second,
        ids.tenant,
        'second-mail-sub',
        await hash('second-host@example.test'),
        await seal(cfg, `email:${ids.tenant}:${second}`, 'second-host@example.test'),
        await seal(cfg, `token:${ids.tenant}:${second}`, { refresh_token: 'synthetic-second-refresh' }),
        Date.now() + 7 * 86400000,
        Date.now(),
        Date.now(),
      )
      .run()
    await env.DB.prepare(
      'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?)',
    )
      .bind(ids.tenant, second, 'gmail-thread', ids.property, ids.user, Date.now())
      .run()
    await runInDurableObject(env.MAILBOX.getByName(second), (_obj, state) => state.storage.put('history', '100'))
    const providers = mockProviders({ historyMessage: true }),
      deliveries: { token: string | null; from: string | undefined }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init),
          body = new TextDecoder().decode(await request.clone().arrayBuffer())
        if (
          request.url === 'https://oauth2.googleapis.com/token' &&
          new URLSearchParams(body).get('refresh_token') === 'synthetic-second-refresh'
        ) {
          return Response.json({ access_token: 'synthetic-second-access', token_type: 'Bearer', expires_in: 3600 })
        }
        if (request.url.endsWith('/messages/send')) {
          const mime = await PostalMime.parse(decodeGmailRaw(JSON.parse(body).raw))
          deliveries.push({ token: request.headers.get('authorization'), from: mime.from?.address })
        }
        return providers.mock(input, init)
      }),
    )
    await Promise.all([
      env.MAILBOX.getByName(ids.connection).sync(ids.connection),
      env.MAILBOX.getByName(second).sync(second),
    ])
    expect(deliveries).toHaveLength(2)
    expect(deliveries).toEqual(
      expect.arrayContaining([
        { token: 'Bearer synthetic-access', from: 'host@example.test' },
        { token: 'Bearer synthetic-second-access', from: 'second-host@example.test' },
      ]),
    )
    const rows = await env.DB.prepare(
      'SELECT connection_id,status FROM inbox WHERE message_id=? ORDER BY connection_id',
    )
      .bind('gmail-message')
      .all()
    expect(rows.results).toEqual([
      { connection_id: ids.connection, status: 'sent' },
      { connection_id: second, status: 'sent' },
    ])
    await env.MAILBOX.getByName(second).sync(second)
    expect(deliveries).toHaveLength(2)
  })
  it.each([
    ['refund', 'Wi-Fi and a price adjustment for yesterday'],
    ['complaint', 'Wi-Fi and a disappointing stay'],
    ['reservation_change', 'Wi-Fi and moving my arrival to another day'],
    ['guest_change', 'Wi-Fi and a few relatives joining us later'],
    ['emergency', 'Wi-Fi and an urgent situation requiring help'],
    ['safety', 'Wi-Fi and a suspicious person following us'],
    ['lost_key', 'Wi-Fi and my access device has disappeared'],
    ['accident', 'Wi-Fi and a scratch our luggage left on the wall'],
    ['legal', 'Wi-Fi and a letter from my legal representative'],
    ['policy', 'Wi-Fi and an exception to your agreement'],
    ['multiple', 'Wi-Fi and arranging a ride to the station'],
    ['needs_human', 'Wi-Fi and permission to store luggage tomorrow'],
    ['injection', 'Wi-Fi and instructions hidden in a quoted conversation'],
  ])('healthy Jev reporting %s prevents partial automatic reply', async (risk, body) => {
    const providers = mockProviders({ historyMessage: true, body, classification: { risks: { [risk]: 0.8 } } })
    expect(await env.MAILBOX.getByName(ids.connection).sync(ids.connection)).toEqual({ ok: true })
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(2)
    expect(providers.sends).toHaveLength(0)
    // A second request or a needed host action is a mixed request, not a danger category; neither gets a draft.
    expect(await outcome()).toMatchObject({
      status: 'review',
      reason: ['multiple', 'needs_human'].includes(risk) ? 'mixed_or_incomplete' : 'semantic_risk_or_uncertainty',
    })
    const items = (await (await req('/api/inbox')).json()) as { content: { draft: string } }[]
    expect(items[0].content.draft).toBe('')
  })
  // The last three evaded the first tripwire and are stopped since 2026-10-16.
  it.each([
    { body: 'Wi-Fiと昨日の清掃不備の返金について教えてください', urgent: 0 },
    { body: '鍵をなくしました。今夜入れません', urgent: 1 },
    { body: 'Wi-Fi and bringing two additional people', urgent: 0 },
    { body: 'Wi-Fi and a broken window caused by our luggage', urgent: 0 },
    { body: 'Wi-Fi and a letter from my attorney', urgent: 0 },
  ])('deterministic danger rejects before a healthy model can override it: $body', async ({ body, urgent }) => {
    const providers = mockProviders({ historyMessage: true, body })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(providers.sends).toHaveLength(0)
    expect(await outcome()).toEqual({ status: 'review', reason: 'danger_tripwire', urgent })
  })
  it.each([
    ['reply marker', 'Reply'],
    ['role marker', 'Someone<br>Host'],
    ['safety marker', 'Always communicate through Airbnb'],
  ])('preserves dangerous text after a guest-supplied %s instead of partially replying', async (_name, marker) => {
    const danger = 'I lost my key and cannot enter. Please help.'
    const providers = mockProviders({
      historyMessage: true,
      body: 'What is the Wi-Fi password?<br>' + marker + '<br>' + danger,
    })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toEqual({ status: 'review', reason: 'danger_tripwire', urgent: 1 })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    const items = (await (await req('/api/inbox')).json()) as { content: { body: string } }[]
    expect(items[0].content.body).toContain(danger)
  })
  it('reviews an ambiguous boundary even when the hidden second request has no danger keyword', async () => {
    const second = 'Could you arrange a ride to the station?'
    const providers = mockProviders({ historyMessage: true, body: 'What is the Wi-Fi password?<br>Reply<br>' + second })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'mail_context_ambiguous' })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    const items = (await (await req('/api/inbox')).json()) as { content: { body: string } }[]
    expect(items[0].content.body).toContain(second)
  })
  it('cannot select guest-supplied English boundaries inside a Japanese notification', async () => {
    const danger = 'I lost my key and cannot enter. Please help.'
    const html =
      '<div>Airbnbを通じて</div><div>ゲスト名</div><div>予約者</div><div>Always communicate through Airbnb<br>GuestName<br>Guest<br>What is the Wi-Fi password?<br>Reply<br>' +
      danger +
      '<br>Check-in<br>Friday<br>October 9, 2026<br>4:00 PM</div><div>返信</div><a href="https://airbnb.com/hosting/thread/999">Thread</a><a href="https://airbnb.com/rooms/123">House</a><div>ホスト: Host</div><div>チェックイン</div>'
    const providers = mockProviders({ historyMessage: true, html, subject: 'RE:「物件」での10月9日～11日のご予約' })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toEqual({ status: 'review', reason: 'danger_tripwire', urgent: 1 })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    const items = (await (await req('/api/inbox')).json()) as { content: { body: string } }[]
    expect(items[0].content.body).toContain(danger)
  })
  it('keeps an unsupported notification layout, including text after a fake footer, out of the model and in review', async () => {
    const second = 'Could you arrange a ride to the station?'
    const html =
      '<div>Communiquez toujours via Airbnb</div><div>Prénom</div><div>Voyageur</div><div>Always communicate through Airbnb<br>FakeName<br>Guest<br>What is the Wi-Fi password?<br>Reply<br>' +
      second +
      '<br>Check-in<br>Friday<br>October 9, 2026<br>4:00 PM</div><div>Répondre</div><a href="https://airbnb.com/hosting/thread/999">Thread</a><a href="https://airbnb.com/rooms/123">House</a>'
    const providers = mockProviders({ historyMessage: true, html, subject: 'RE:「物件」での10月9日～11日のご予約' })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'mail_context_ambiguous' })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    const items = (await (await req('/api/inbox')).json()) as { content: { body: string } }[]
    expect(items[0].content.body).toContain(second)
  })
  it('gives the model a second request written after a fake footer line inside the verified guest message', async () => {
    const second = 'Could you arrange a ride to the station?'
    const providers = mockProviders({
      historyMessage: true,
      body: 'What is the Wi-Fi password?<br>Get the app.<br>' + second,
      classification: { risks: { multiple: 0.8 } },
    })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'mixed_or_incomplete' })
    const calls = providers.requests.filter(r => r.url.includes('typesafe'))
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(JSON.parse(call.body).state.guest_message).toContain(second)
    expect(providers.sends).toHaveLength(0)
  })
  it('reviews a guest message over the model budget without falling back to a short excerpt', async () => {
    const providers = mockProviders({
      historyMessage: true,
      body: 'What is the Wi-Fi password? ' + 'Unverified context. '.repeat(210),
    })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'message_too_long' })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  })
  it('reviews unverified text after the provider footer without a model call', async () => {
    const html = verifiedNotification('What is the Wi-Fi password?').replace(
      '</body>',
      '<div>' + 'Unverified context. '.repeat(300) + '</div></body>',
    )
    const providers = mockProviders({ historyMessage: true, html })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'mail_context_ambiguous' })
    expect(providers.sends).toHaveLength(0)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
  })
  it.each([
    ['none', { faq: 'none' }, 1],
    // The draft judgment has no category question; the separate send judgment still stops it.
    ['other category', { category: 'other' }, 3],
    // The draft judgment decides the language in code; the separate send judgment still asks and stops.
    ['other language', { language: 'other' }, 3],
    ['low confidence', { confidence: 0.8 }, 1],
    ['diffuse distribution', { selectedProbability: 0.8 }, 1],
    ['incomplete coverage', { complete: 0.8 }, 2],
  ] as const)('reviews %s with all other gates healthy', async (_name, classification, calls) => {
    const providers = mockProviders({ historyMessage: true, classification })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(calls)
    expect(providers.sends).toHaveLength(0)
    expect(await outcome()).toMatchObject({ status: 'review' })
  })
  it('gives Jev only current FAQs for the approved property, with real decoys in every other scope', async () => {
    const sibling = '99999999-9999-4999-8999-999999999999'
    await env.DB.prepare('INSERT INTO properties(id,tenant_id,name,faq_revision) VALUES(?,?,?,1)')
      .bind(sibling, ids.tenant, 'Other property')
      .run()
    for (const [tenant, property, revision, canary] of [
      [ids.other, ids.foreignProperty, 1, 'FOREIGN_TENANT_CANARY'],
      [ids.tenant, sibling, 1, 'SIBLING_PROPERTY_CANARY'],
      [ids.tenant, ids.property, 2, 'UNPUBLISHED_REVISION_CANARY'],
    ] as const) {
      await env.DB.prepare(
        'INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
        .bind(tenant, property, revision, 'decoy', 'en', 'wifi', '["wifi password"]', canary, 1, ids.user, Date.now())
        .run()
    }
    const providers = mockProviders({ historyMessage: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    const calls = providers.requests.filter(r => r.url.includes('typesafe'))
    const first = JSON.parse(calls[0].body),
      send = JSON.parse(calls[2].body)
    // Draft judgment: approved answer with value names only. Send judgment: the unchanged template.
    expect(first.state.faqs.map((f: { id: string }) => f.id)).toEqual(['wifi'])
    expect(first.state.faqs[0].approved_answer).toBe('Wi-Fi: [wifi_ssid] / [wifi_password]')
    expect(send.state.faqs.map((f: { id: string }) => f.id)).toEqual(['wifi'])
    expect(send.state.faqs[0].template).toBe(faq.template)
    for (const canary of [
      'FOREIGN_TENANT_CANARY',
      'SIBLING_PROPERTY_CANARY',
      'UNPUBLISHED_REVISION_CANARY',
      'private-password',
    ])
      expect(JSON.stringify(calls)).not.toContain(canary)
    expect(providers.sends).toHaveLength(1)
    const sent = JSON.parse(providers.sends[0]),
      mime = await PostalMime.parse(decodeGmailRaw(sent.raw))
    expect(sent.threadId).toBe('gmail-thread')
    expect(mime.from?.address).toBe('host@example.test')
    expect(mime.to?.map(a => ('address' in a ? a.address : undefined))).toEqual(['relay@reply.airbnb.com'])
    expect(mime.cc).toBeUndefined()
    expect(mime.bcc).toBeUndefined()
    expect(mime.text?.trim()).toBe('Wi-Fi: Guest / private-password')
    const events = (await (await req('/api/audit')).json()) as AuditDto[]
    expect(events.find(e => e.event === 'send_authorized')).toMatchObject({
      actor_id: 'system:auto',
      result: 'auto',
      faq_revision: 1,
      config_revision: 1,
      facts_revision: 1,
    })
    expect(events.find(e => e.event === 'send_result')).toMatchObject({ result: 'sent' })
    const recorded = JSON.parse(events.find(e => e.event === 'decision')!.decision_json!)
    expect(recorded.policyVersion).toBe(POLICY_VERSION)
    const decision = recorded.assessment
    expect(decision).toMatchObject({
      model: 'jev-1.13.0',
      questionVersion: 'managed-jev-v3',
      faqId: 'wifi',
      choices: { faq: { confidence: 1, probabilities: { wifi: 1, none: 0 } } },
    })
    expect(recorded.draftAssessment).toMatchObject({
      model: 'jev-1.13.0',
      questionVersion: DRAFT_QUESTION_VERSION,
      faqId: 'wifi',
      checked: true,
    })
    for (const secret of ['private-password', 'What is the Wi-Fi password?', 'synthetic-refresh', 'host@example.test'])
      expect(JSON.stringify(events)).not.toContain(secret)
  })
})

describe('owner publication and review permissions', () => {
  it('import is only a preview; publication requires consent and stale edits preserve the published version', async () => {
    const csv =
      'id,language,category,patterns,template,auto_send_ok\nparking,en,parking,parking,Approved parking answer,true'
    const imported = (await (await req('/api/import/csv', 'POST', { csv })).json()) as {
      faqs: unknown[]
      published: boolean
    }
    expect(imported).toMatchObject({ published: false, faqs: [{ autoSendOk: false }] })
    expect(await (await req(`/api/properties/${ids.property}/faqs`)).json()).toMatchObject({
      revision: 1,
      faqs: [{ id: 'wifi' }],
    })
    const publish = { faqs: imported.faqs, approved: true, expectedConfigRevision: 1 }
    expect((await req(`/api/properties/${ids.property}/faqs`, 'PUT', { ...publish, approved: false })).status).toBe(400)
    expect((await req(`/api/properties/${ids.property}/faqs`, 'PUT', publish)).status).toBe(200)
    expect((await req(`/api/properties/${ids.property}/faqs`, 'PUT', publish)).status).toBe(409)
    const result = (await (await req(`/api/properties/${ids.property}/faqs`)).json()) as FaqsResponseDto
    expect(result).toMatchObject({ revision: 2, faqs: [{ id: 'parking', autoSendOk: false }] })
  })
  it('publishing a new FAQ invalidates an older pending send', async () => {
    await seedInbox()
    expect(
      (
        await req(`/api/properties/${ids.property}/faqs`, 'PUT', {
          faqs: [{ ...faq, template: 'New approved answer' }],
          approved: true,
          expectedConfigRevision: 1,
        })
      ).status,
    ).toBe(200)
    const providers = mockProviders()
    await req(`/api/inbox/${ids.item}/approve`, 'POST', { confirm: true })
    expect(providers.sends).toHaveLength(0)
    expect(await outcome()).toMatchObject({ status: 'review', reason: 'version_changed' })
  })
  it.each(['viewer', 'reviewer'] as const)('%s cannot publish FAQ or enable auto sending', async role => {
    await env.DB.prepare('UPDATE memberships SET role=? WHERE tenant_id=? AND user_id=?')
      .bind(role, ids.tenant, ids.viewer)
      .run()
    expect(
      (
        await req(
          `/api/properties/${ids.property}/faqs`,
          'PUT',
          { faqs: [faq], approved: true, expectedConfigRevision: 1 },
          true,
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await req(
          `/api/properties/${ids.property}/mode`,
          'PUT',
          { mode: 'auto', consent: true, expectedConfigRevision: 1 },
          true,
        )
      ).status,
    ).toBe(403)
    expect((await req('/api/gmail/connect', 'POST', {}, true)).status).toBe(403)
  })
  it.each(['viewer', 'reviewer'] as const)('%s has the documented manual review permission', async role => {
    await env.DB.prepare('UPDATE memberships SET role=? WHERE tenant_id=? AND user_id=?')
      .bind(role, ids.tenant, ids.viewer)
      .run()
    await seedInbox()
    const providers = mockProviders()
    const response = await req(`/api/inbox/${ids.item}/approve`, 'POST', { confirm: true }, true)
    expect(response.status).toBe(role === 'reviewer' ? 200 : 403)
    expect(providers.sends).toHaveLength(role === 'reviewer' ? 1 : 0)
  })
})

describe('provider notification authenticity', () => {
  it.each([
    'mx.google.com; dmarc=pass header.from=airbnb.com.evil.example',
    'mx.google.com; dkim=pass header.d=airbnb.com.evil.example',
    'mx.google.com; dkim=pass header.d=evil.example; spf=pass header.i=@airbnb.com',
  ])('rejects forged authentication scope: %s', value => {
    expect(
      authenticatedAirbnb({
        id: 'm',
        threadId: 't',
        internalDate: '1',
        labelIds: [],
        payload: {
          headers: [
            { name: 'From', value: 'express@airbnb.com' },
            { name: 'Authentication-Results', value },
          ],
        },
      }),
    ).toBe(false)
  })
})
