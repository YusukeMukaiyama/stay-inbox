import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import worker from '../src/managed/index'
import { seed, seedInbox, ids, cfg, metadata, verifiedNotification, mockProviders } from './fixtures'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { assessSemanticFaq, semanticFaqReply } from '../src/managed/semantic-faq'
import { evidenceReference } from '../src/managed/reply-evidence'
import type { LinePreviewDto } from '../src/managed/ui-contracts'
import { guestMessageLink, saveHostNotice } from '../src/managed/host-replies'
import { connection, inbox, faqs, property } from '../src/managed/db'
import { hash, seal } from '../src/managed/crypto'
import { checkedHostHistory } from '../src/managed/host-reply-matching'
import {
  HOST_FAQ_LEARNING_VERSION,
  HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX,
} from '../src/managed/host-faq-learning-model'
import type { Content } from '../src/managed/types'
import type { HostFaqLearningDto } from '../src/managed/ui-contracts'
let at: number
const question = 'Where should we leave used towels?'
const answer = 'Leave used towels in the bathroom basket. If the basket is full, leave them beside it.'
function parsed(text: string, host = false): Content {
  const html = verifiedNotification(text).replace('<p>Guest</p>', host ? '<p>Co-host</p>' : '<p>Guest</p>')
  const p = parseAirbnbEmail({ html }, { strict: true })
  return {
    body: p.contextText!,
    draft: '',
    draftSource: 'none',
    faqResolution: {
      version: 'managed-semantic-faq-v1',
      kind: 'missing',
      guestLanguage: 'en',
      replyLanguage: 'en',
      pendingParts: [0],
    },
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
const request = (
  path: string,
  method = 'GET',
  body?: unknown,
  session = 'session-owner-00000000000000000000000000000',
) =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + path, {
      method,
      headers: {
        cookie: '__Host-managed_session=' + session,
        ...(method !== 'GET'
          ? {
              origin: cfg.APP_ORIGIN,
              'x-csrf-token': session === 'session-viewer-0000000000000000000000000000' ? 'csrf-viewer' : 'csrf-owner',
              'content-type': 'application/json',
            }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    cfg,
  )
async function prepare(reply = answer) {
  const content = parsed(question)
  await seedInbox('review', ids.item, 'guest-notice', at + 1000, content)
  const c = await connection(cfg, ids.connection),
    item = await inbox(cfg, ids.tenant, ids.item)
  const m = metadata('guest-notice', 'gmail-thread', at + 1000)
  m.payload!.headers!.push({ name: 'Date', value: new Date(at).toUTCString() })
  const link = await guestMessageLink(cfg, c, item, content, m)
  if (link) await env.DB.batch([link])
  const host = metadata('host-notice', 'gmail-thread', at + 11000)
  host.payload!.headers!.push({ name: 'Date', value: new Date(at + 10000).toUTCString() })
  await saveHostNotice(cfg, c, parsed(reply, true), host)
}
async function addHostReply(text: string) {
  const host = metadata('later-host-notice', 'gmail-thread', at + 21000)
  host.payload!.headers!.push({ name: 'Date', value: new Date(at + 20000).toUTCString() })
  await saveHostNotice(cfg, await connection(cfg, ids.connection), parsed(text, true), host)
}
beforeEach(async () => {
  await seed('draft_only')
  at = Math.floor(Date.now() / 1000) * 1000 - 60000
  await env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind('123', ids.property).run()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
const review = async (session = 'session-owner-00000000000000000000000000000') =>
  (await (
    await request('/api/inbox/' + ids.item + '/faq-learning', 'GET', undefined, session)
  ).json()) as HostFaqLearningDto
async function publication(source: HostFaqLearningDto['source']) {
  const current = await faqs(cfg, await property(cfg, ids.tenant, ids.property))
  return {
    faqs: [
      ...current,
      {
        id: 'reviewed_towels',
        language: 'en',
        category: 'checkout',
        patterns: [question],
        template: answer,
        autoSendOk: false,
      },
    ],
    approved: true,
    expectedConfigRevision: 1,
    learningSource: source,
    standingRuleConfirmed: true,
    conditionsConfirmed: true,
  }
}
it('reads a checked same-property source without learning or writing, retaining its following condition', async () => {
  await prepare()
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()
  const data = await review()
  expect(data.candidate).toEqual({ language: 'en', question, answer })
  expect(data.state).toBe('unrecorded')
  expect(data.hostReplies[0].text).toContain('If the basket is full')
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})
it('only shows a verification candidate to the owner and requires confirmation to publish it', async () => {
  const rule = 'Leave used towels in the bathroom basket.'
  await prepare(rule)
  const item = await inbox(cfg, ids.tenant, ids.item)
  const host = (await env.DB.prepare("SELECT conversation_hash FROM airbnb_message_links WHERE speaker='host'").first<{
    conversation_hash: string
  }>())!
  const history = (await checkedHostHistory(cfg, ids.tenant, host.conversation_hash, at))!
  const p = await property(cfg, ids.tenant, ids.property)
  const cipher = await seal(cfg, `airbnb-message:${ids.tenant}:${ids.connection}:${history.latest.id}`, {
    ...history.content,
    hostLearning: [
      {
        inboxId: item.id,
        sourceKey: await hash(item.content_cipher!),
        contextKey: await hash(
          JSON.stringify([HOST_FAQ_LEARNING_VERSION, history.replies, parsed(question).body, p.facts_revision]),
        ),
        startedAt: Date.now(),
        attempts: 1,
        state: 'deferred',
        reason: 'verification_pending_approval',
        faqIds: [],
        candidates: [
          {
            id: HOST_FAQ_VERIFICATION_CANDIDATE_PREFIX + 'learned_' + 'A'.repeat(43),
            language: 'en',
            category: 'checkout',
            patterns: [question],
            template: rule,
            autoSendOk: false,
          },
        ],
      },
    ],
  })
  await env.DB.prepare('UPDATE airbnb_message_links SET content_cipher=? WHERE id=?')
    .bind(cipher, history.latest.id)
    .run()
  const owner = await review()
  expect(owner.pending).toEqual([{ language: 'en', question, answer: rule, reason: 'verification' }])
  expect((await review('session-viewer-0000000000000000000000000000')).pending).toBeUndefined()
  const body = await publication(owner.source)
  body.faqs.at(-1)!.template = rule
  expect(
    (await request('/api/properties/' + ids.property + '/faqs', 'PUT', { ...body, conditionsConfirmed: undefined }))
      .status,
  ).toBe(409)
  expect((await request('/api/properties/' + ids.property + '/faqs', 'PUT', body)).status).toBe(200)
  expect((await review()).pending).toBeUndefined()
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notification_events').first()).toEqual({ n: 0 })
})
it('requires explicit owner confirmation and publishes through the existing FAQ revision', async () => {
  await prepare()
  const data = await review(),
    body = await publication(data.source)
  const noConfirm = { ...body, standingRuleConfirmed: undefined }
  expect((await request('/api/properties/' + ids.property + '/faqs', 'PUT', noConfirm)).status).toBe(409)
  expect(
    (
      await request(
        '/api/properties/' + ids.property + '/faqs',
        'PUT',
        body,
        'session-viewer-0000000000000000000000000000',
      )
    ).status,
  ).toBe(403)
  expect((await request('/api/properties/' + ids.property + '/faqs', 'PUT', body)).status).toBe(200)
  const list = await faqs(cfg, await property(cfg, ids.tenant, ids.property))
  expect(list.find(f => f.id === 'reviewed_towels')).toMatchObject({ template: answer, autoSendOk: false })
  const next = parsed('Where should used towels go when the basket is full?'),
    views = structuredViews(next.body, next.structure)
  const provider = mockProviders({ classification: { faq: 'reviewed_towels', category: 'checkout' } })
  const assessment = await assessSemanticFaq(
    cfg,
    views,
    list,
    { wifi_ssid: 'Synthetic Guest', wifi_password: 'synthetic-password' },
    provider.mock,
  )
  const nextReply = await semanticFaqReply(assessment, views, list, {
    wifi_ssid: 'Synthetic Guest',
    wifi_password: 'synthetic-password',
  })
  expect(nextReply.draft).toBe(answer)
  expect(nextReply.faqIds).toContain('reviewed_towels')
  const nextId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    p = await property(cfg, ids.tenant, ids.property)
  await seedInbox('draft_only', nextId, 'next-question', Date.now(), {
    ...next,
    draft: nextReply.draft,
    preparedDraft: nextReply.draft,
    draftSource: 'template',
    replySupport: evidenceReference(p, nextReply.faqIds),
    faqResolution: nextReply.resolution,
  })
  await env.DB.prepare('UPDATE inbox SET config_revision=?,faq_revision=?,decision_json=? WHERE id=?')
    .bind(p.config_revision, p.faq_revision, JSON.stringify(assessment), nextId)
    .run()
  const preview = (await (await request('/api/inbox/' + nextId + '/line-preview')).json()) as LinePreviewDto
  expect(preview.body.join('\n')).toContain(answer)
  expect(preview.sendPerformed).toBe(false)
  expect(provider.sends).toEqual([])
  // mockProviders installs an in-process fetch stub; no request leaves this Worker.
  expect(provider.mock).toHaveBeenCalledTimes(2)
  expect(provider.requests.every(r => r.url === 'https://api.typesafe.ai/v1/systemone')).toBe(true)
})
it('rejects changed or expired source and a different property without publishing', async () => {
  await prepare()
  const data = await review(),
    body = await publication(data.source)
  await env.DB.prepare('UPDATE airbnb_message_links SET expires_at=1 WHERE speaker=?').bind('host').run()
  expect((await request('/api/properties/' + ids.property + '/faqs', 'PUT', body)).status).toBe(409)
  expect((await property(cfg, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(await review()).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects source edits and cross-property reuse before any FAQ publication', async () => {
  await prepare()
  const data = await review(),
    body = await publication(data.source)
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  await env.DB.prepare(
    "INSERT INTO properties(id,tenant_id,name,mode,config_revision,facts_revision,faq_revision,facts_confirmed) VALUES(?,?,'Other','draft_only',1,1,1,1)",
  )
    .bind(other, ids.tenant)
    .run()
  expect((await request('/api/properties/' + other + '/faqs', 'PUT', body)).status).toBe(409)
  await env.DB.prepare("UPDATE inbox SET content_cipher=content_cipher||' ' WHERE id=?").bind(ids.item).run()
  expect((await request('/api/properties/' + ids.property + '/faqs', 'PUT', body)).status).toBe(409)
  expect((await property(cfg, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects an earlier host answer edit while the latest host notice stays unchanged', async () => {
  await prepare()
  await addHostReply('If the basket is unavailable, ask the host before leaving towels elsewhere.')
  const data = await review(),
    body = await publication(data.source)
  const previous = await env.DB.prepare("SELECT id FROM airbnb_message_links WHERE message_id='host-notice'").first<{
    id: string
  }>()
  await env.DB.prepare('UPDATE airbnb_message_links SET content_cipher=? WHERE id=?')
    .bind(
      await seal(
        cfg,
        `airbnb-message:${ids.tenant}:${ids.connection}:${previous!.id}`,
        parsed('Leave used towels on the bathroom rail.', true),
      ),
      previous!.id,
    )
    .run()
  const response = await request('/api/properties/' + ids.property + '/faqs', 'PUT', body)
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: 'faq_source_changed' })
  expect((await property(cfg, ids.tenant, ids.property)).faq_revision).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
})
it.each(['edit', 'append', 'listing'] as const)(
  'rolls back and reports source conflict after validation but before the batch: %s',
  async change => {
    await prepare()
    const data = await review(),
      body = await publication(data.source)
    let changed = false
    const database = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'withSession')
          return (...args: Parameters<typeof env.DB.withSession>) => {
            const session = target.withSession(...args)
            return new Proxy(session, {
              get(current, method) {
                if (method === 'batch')
                  return async (...params: Parameters<typeof session.batch>) => {
                    if (!changed) {
                      changed = true
                      if (change === 'append')
                        await addHostReply(
                          'If the basket is unavailable, ask the host before leaving towels elsewhere.',
                        )
                      else if (change === 'listing')
                        await env.DB.prepare("UPDATE properties SET external_listing_id='456' WHERE id=?")
                          .bind(ids.property)
                          .run()
                      else
                        await env.DB.prepare(
                          "UPDATE airbnb_message_links SET content_cipher=content_cipher||' ' WHERE speaker='host'",
                        ).run()
                    }
                    return current.batch(...params)
                  }
                const value = Reflect.get(current, method)
                return typeof value === 'function' ? value.bind(current) : value
              },
            })
          }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const response = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/api/properties/' + ids.property + '/faqs', {
        method: 'PUT',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      { ...cfg, DB: database },
    )
    expect(changed).toBe(true)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'faq_source_changed' })
    expect((await property(cfg, ids.tenant, ids.property)).faq_revision).toBe(1)
    expect((await property(cfg, ids.tenant, ids.property)).config_revision).toBe(1)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM config_versions WHERE revision>1').first()).toEqual({ n: 0 })
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM faq_versions WHERE revision>1').first()).toEqual({ n: 0 })
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='faq_published'").first()).toEqual({
      n: 0,
    })
  },
)
it.each(['The passcode is 987654.', 'Only for you, we made an exception and allow late checkout today.'])(
  'does not turn private or individual host replies into a publishable source: %s',
  async text => {
    await prepare(text)
    const data = await review()
    expect(data.hostReplies).toHaveLength(1)
    expect(data.candidate).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  },
)
it('never offers a confirmed non-request as an FAQ answer even when a host acknowledges it', async () => {
  await prepare("You're welcome.")
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected' WHERE id=?").bind(ids.item).run()
  const data = await review()
  expect(data.candidate).toBeNull()
  expect(data.hostReplies[0].text).toBe("You're welcome.")
  expect(fetch).not.toHaveBeenCalled()
})
