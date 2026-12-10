import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { cfg, ids, seed, seedInbox, mockProviders, faq } from './fixtures'
import { open, inboxAad } from '../src/managed/crypto'
import { quota } from '../src/managed/db'
import type { Auth, Content, Inbox, ManagedEnv } from '../src/managed/types'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { DRAFT_QUESTION_VERSION } from '../src/managed/draft-judgment'
import type { InboxDto } from '../src/managed/ui-contracts'

// Draft-only verification settings: guest mail is never sent and Gmail drafts are never created.
const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
let auth: Auth
beforeEach(async () => {
  auth = { ...(await seed('draft_only')) }
  await env.DB.prepare('DELETE FROM thread_bindings').run()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const sync = (config = local) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, config).sync(ids.connection),
  )
async function confirm(propertyId = ids.property, who = auth, config = local, connection = ids.connection) {
  const item = (await env.DB.prepare('SELECT id FROM inbox WHERE message_id=?')
    .bind('gmail-message')
    .first<{ id: string }>())!
  return runInDurableObject(env.MAILBOX.getByName(connection), (_obj, state) =>
    new MailboxCoordinator(state, config).bindProperty(who, item.id, propertyId),
  )
}
const row = async () =>
  (await env.DB.prepare('SELECT * FROM inbox WHERE message_id=?').bind('gmail-message').first<Inbox>())!
const content = async () => {
  const item = await row()
  return open(local, inboxAad(item), item.content_cipher!) as Promise<Content>
}
const traffic = (p: ReturnType<typeof mockProviders>) => ({
  jev: p.requests.filter(r => r.url.includes('typesafe')).length,
  gmail: p.requests.filter(
    r => r.url.startsWith('https://gmail.googleapis.com') || r.url.startsWith('https://oauth2.googleapis.com'),
  ).length,
  unsafe: p.requests.filter(r => /\/messages\/send|\/drafts|api\.line\.me/.test(r.url)).length,
})

describe('property confirmation judges the stored message', () => {
  it.each(['👍', '❤️', '😊'])(
    'retains a %s reaction as review with zero model calls, sends or Gmail drafts',
    async emoji => {
      const body = '「Wi-Fi name and password: see the room guide.」に' + emoji + 'がつきました'
      const p = mockProviders({ historyMessage: true, body })
      await sync()
      const before = traffic(p)
      expect(await confirm()).toEqual({ ok: true })
      expect(traffic(p)).toEqual({ ...before, jev: 0, unsafe: 0 })
      expect(await row()).toMatchObject({ status: 'review', reason: 'no_request_detected', decision_json: null })
      expect(await content()).toMatchObject({ draft: '', preparedDraft: '', draftSource: 'none' })
      expect((await content()).body).toContain(body)
      const audits = (
        await env.DB.prepare("SELECT actor_id,result FROM audit_events WHERE event='decision' ORDER BY rowid").all()
      ).results
      expect(audits.at(-1)).toEqual({ actor_id: 'system:rules', result: 'no_request_detected' })
      expect(await confirm()).toEqual({ ok: true })
      expect(traffic(p)).toEqual({ ...before, jev: 0, unsafe: 0 })
    },
    15000,
  )
  it('saves an approved template draft from stored mail with zero new Gmail reads, Gmail drafts, sends or notifications', async () => {
    const p = mockProviders({ historyMessage: true })
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ status: 'review', reason: 'property_confirmation_required', property_id: null })
    const before = traffic(p)
    expect(before.jev).toBe(0)
    expect(await confirm()).toEqual({ ok: true })
    const after = traffic(p)
    expect(after.gmail).toBe(before.gmail)
    expect(after.unsafe).toBe(0)
    expect(after.jev).toBe(2)
    expect(await row()).toMatchObject({
      status: 'draft_only',
      reason: 'draft_only',
      faq_id: 'wifi',
      property_id: ids.property,
      config_revision: 1,
      facts_revision: 1,
      faq_revision: 1,
    })
    expect(await content()).toMatchObject({ draft: 'Wi-Fi: Guest / private-password', draftSource: 'template' })
    expect(JSON.parse((await row()).decision_json!)).toMatchObject({
      questionVersion: DRAFT_QUESTION_VERSION,
      faqId: 'wifi',
      checked: true,
    })
    // Only the verified guest text reaches the model; provider and reservation lines do not.
    const calls = p.requests.filter(r => r.url.includes('typesafe')).map(r => JSON.parse(r.body))
    for (const call of calls) {
      expect(call.state.guest_message).toBe('What is the Wi-Fi password?')
      for (const hidden of ['always communicate', 'Check-in', 'GuestName', '2 adults', 'private-password'])
        expect(JSON.stringify(call)).not.toContain(hidden)
    }
    const audits = (
      await env.DB.prepare(
        "SELECT event,actor_id,result FROM audit_events WHERE event IN ('property_confirmed','decision') ORDER BY rowid",
      ).all()
    ).results
    expect(audits).toEqual([
      { event: 'decision', actor_id: 'system:rules', result: 'property_confirmation_required' },
      { event: 'property_confirmed', actor_id: ids.user, result: 'review' },
      { event: 'decision', actor_id: 'system:jev', result: 'draft_only' },
    ])
    expect(JSON.stringify((await env.DB.prepare('SELECT * FROM audit_events').all()).results)).not.toMatch(
      /private-password|What is the Wi-Fi password/,
    )
  }, 15000)
  it('reuses a completed judgment for a repeated click, after DO eviction, without another model call', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    await confirm()
    const saved = await row()
    expect(await confirm()).toEqual({ ok: true })
    await evictDurableObject(env.MAILBOX.getByName(ids.connection))
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(2)
    expect(await row()).toEqual(saved)
  }, 15000)
  it('judges again when the FAQ version changes and binds the result to the new version', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    await confirm()
    const put = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/api/properties/' + ids.property + '/faqs', {
        method: 'PUT',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'x-csrf-token': 'csrf-owner',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          faqs: [{ ...faq, template: 'Network {{wifi_ssid}}, password {{wifi_password}}' }],
          approved: true,
          expectedConfigRevision: 1,
        }),
      }),
      local,
    )
    expect(put.status).toBe(200)
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(4)
    expect(await row()).toMatchObject({ status: 'draft_only', faq_revision: 2, config_revision: 2 })
    expect((await content()).draft).toBe('Network Guest, password private-password')
  }, 15000)
  it.each([
    ['a refund request', 'Wi-Fi and a refund please', 'danger_tripwire'],
    [
      'a spoofed reply boundary',
      'What is the Wi-Fi password?<br>Reply<br>Could you arrange a ride to the station?',
      'mail_context_ambiguous',
    ],
  ])('keeps %s in review without a model call or factual answer', async (_name, body, reason) => {
    const p = mockProviders({ historyMessage: true, body })
    await sync()
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(0)
    expect(await row()).toMatchObject({ status: 'review', reason, property_id: ids.property })
    if (reason === 'danger_tripwire')
      expect(await content()).toMatchObject({
        draftSource: 'provisional',
        draft: expect.stringContaining('I will review your refund'),
      })
    else expect((await content()).draft).toBe('')
  })
  it('keeps legacy content without a stored structure in review instead of inventing one', async () => {
    await seedInbox('review', ids.item, 'gmail-message')
    await env.DB.prepare('UPDATE inbox SET property_id=NULL,faq_id=NULL,decision_json=NULL WHERE id=?')
      .bind(ids.item)
      .run()
    const p = mockProviders()
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(0)
    expect(await row()).toMatchObject({ status: 'review', reason: 'legacy_content_review', property_id: ids.property })
  })
})

describe('scope, budget and failure boundaries', () => {
  it('rejects another tenant, another tenant property, a differently bound thread and another mailbox before any model call', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    expect(await confirm(ids.foreignProperty)).toMatchObject({ ok: false, code: 'property_not_found' })
    const other = await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id=?')
      .bind(ids.viewer)
      .first<{ token_hash: string }>()
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.viewer).run()
    expect(
      await confirm(ids.foreignProperty, {
        tenantId: ids.other,
        userId: ids.viewer,
        role: 'owner',
        sessionHash: other!.token_hash,
        csrf: 'csrf-viewer',
      }),
    ).toMatchObject({ ok: false, code: 'inbox_not_found' })
    const sibling = '99999999-9999-4999-8999-999999999999'
    await env.DB.prepare('INSERT INTO properties(id,tenant_id,name) VALUES(?,?,?)')
      .bind(sibling, ids.tenant, 'Sibling')
      .run()
    await env.DB.prepare(
      'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?)',
    )
      .bind(ids.tenant, ids.connection, 'gmail-thread', sibling, ids.user, Date.now())
      .run()
    expect(await confirm()).toMatchObject({ ok: false, code: 'thread_already_bound' })
    expect(await confirm(ids.property, auth, local, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toMatchObject({
      ok: false,
      code: 'mailbox_identity_mismatch',
    })
    expect(traffic(p).jev).toBe(0)
    expect(await row()).toMatchObject({ property_id: null, reason: 'property_confirmation_required' })
  })
  it('records an exhausted model budget as review without HTTP, and judges on a later confirmation', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    await quota(local, ids.tenant, 'jev_calls', 200, 200)
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(0)
    expect(await row()).toMatchObject({ status: 'review', reason: 'ai_quota_exhausted', property_id: ids.property })
    await env.DB.prepare("DELETE FROM usage WHERE metric='jev_calls'").run()
    expect(await confirm()).toEqual({ ok: true })
    expect(traffic(p).jev).toBe(2)
    expect(await row()).toMatchObject({ status: 'draft_only' })
  })
  it('does not keep a judgment whose decision audit cannot be written', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    await env.DB.exec(
      "CREATE TRIGGER deny_reassessment_audit BEFORE INSERT ON audit_events WHEN NEW.event='decision' AND NEW.actor_id='system:jev' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )
    expect((await confirm()).ok).toBe(false)
    expect(await row()).toMatchObject({
      status: 'review',
      reason: 'property_confirmed',
      faq_id: null,
      decision_json: null,
    })
    expect((await content()).draft).toBe('')
    await env.DB.exec('DROP TRIGGER deny_reassessment_audit')
    expect(await confirm()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ status: 'draft_only' })
    expect(traffic(p).unsafe).toBe(0)
  }, 15000)
  it('never sends after a re-judgment, even where automatic sending is released', async () => {
    await env.DB.prepare("UPDATE properties SET mode='auto' WHERE id=?").bind(ids.property).run()
    const p = mockProviders({ historyMessage: true })
    await sync(cfg)
    expect(await confirm(ids.property, auth, cfg)).toEqual({ ok: true })
    expect(await row()).toMatchObject({ status: 'review', reason: 'draft_ready' })
    expect((await content()).draft).toBe('Wi-Fi: Guest / private-password')
    expect(p.sends).toEqual([])
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        state.storage.list({ prefix: 'send:' }),
      ),
    ).toEqual(new Map())
  })
  it('does not let a stale judgment overwrite a newer property version', async () => {
    const p = mockProviders({ historyMessage: true }),
      normal = p.mock.getMockImplementation()!
    await sync()
    p.mock.mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input).includes('typesafe'))
        await env.DB.prepare('UPDATE properties SET config_revision=config_revision+1 WHERE id=?')
          .bind(ids.property)
          .run()
      return normal(input, init)
    })
    expect(await confirm()).toMatchObject({ ok: false, code: 'version_changed' })
    expect(await row()).toMatchObject({ status: 'review', reason: 'property_confirmed', faq_id: null })
    expect((await content()).draft).toBe('')
  })
})

describe('the confirmation API', () => {
  it('returns the judged draft through the same authenticated endpoint used by the inbox', async () => {
    const p = mockProviders({ historyMessage: true })
    await sync()
    const item = await row()
    const post = (body: unknown, viewer = false) =>
      worker.fetch(
        new Request(cfg.APP_ORIGIN + '/api/inbox/' + item.id + '/property', {
          method: 'POST',
          headers: {
            cookie:
              '__Host-managed_session=' +
              (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
            origin: cfg.APP_ORIGIN,
            'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        local,
      )
    expect((await post({ propertyId: ids.property }, true)).status).toBe(403)
    expect((await post({ propertyId: ids.property, to: 'guest@example.test' })).status).toBe(400)
    expect((await post({ propertyId: ids.property })).status).toBe(200)
    const shown = (await (
      await worker.fetch(
        new Request(cfg.APP_ORIGIN + '/api/inbox/' + item.id, {
          headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
        }),
        local,
      )
    ).json()) as { status: string; content: { draft: string } }
    expect(shown).toMatchObject({ status: 'draft_only', content: { draft: 'Wi-Fi: Guest / private-password' } })
    expect(traffic(p)).toMatchObject({ jev: 2, unsafe: 0 })
  })
})

describe('what the inbox names for a person to decide', () => {
  const get = async <T>(path: string) =>
    (
      await worker.fetch(
        new Request(cfg.APP_ORIGIN + path, {
          headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
        }),
        local,
      )
    ).json() as Promise<T>
  it('shows the topic and the points to decide from the stored judgment, without changing it', async () => {
    const p = mockProviders({
      historyMessage: true,
      body: 'What is the Wi-Fi password? Could we arrive around noon instead?',
      classification: { risks: { reservation_change: 1 } },
    })
    await sync()
    expect(await confirm()).toEqual({ ok: true })
    const judged = await row()
    expect(judged).toMatchObject({
      status: 'review',
      reason: 'semantic_risk_or_uncertainty',
      urgent: 0,
      faq_id: 'wifi',
    })
    const list = await get<InboxDto[]>('/api/inbox')
    expect(list[0].content?.draftSource).toBe('provisional')
    expect(list[0].focus?.topic).toContain('Wi-Fi')
    expect(list[0].focus?.checks).toContain('日時・予約変更の判断が必要')
    expect(list[0].focus?.checks).toContain(
      '対応候補を含む仮案です。未確認の事実・可否を確認してから使ってください。質問への回答は未完了です',
    )
    expect((await get<InboxDto>('/api/inbox/' + judged.id)).focus).toEqual(list[0].focus)
    expect(await row()).toEqual(judged)
    expect(traffic(p)).toMatchObject({ jev: 2, unsafe: 0 })
  }, 15000)
  it('names what a deterministic stop reacted to, from the stored text', async () => {
    mockProviders({ historyMessage: true, body: 'Wi-Fi and a refund please' })
    await sync()
    await confirm()
    expect(await row()).toMatchObject({ reason: 'danger_tripwire' })
    const shown = (await get<InboxDto[]>('/api/inbox'))[0]
    expect(shown.focus?.checks).toContain('返金可否の判断が必要')
    expect(shown.content?.draftSource).toBe('provisional')
  })
  it.each([
    ['a send judgment', null],
    ['an unreadable record', '{'],
    ['an older draft judgment', 'older'],
  ])('keeps the existing reason for %s stored before', async (_name, stored) => {
    await seedInbox('review', ids.item, 'gmail-message')
    const older = JSON.stringify({
      ...JSON.parse(
        (await env.DB.prepare('SELECT decision_json FROM inbox WHERE id=?')
          .bind(ids.item)
          .first<{ decision_json: string }>())!.decision_json,
      ),
      questionVersion: 'managed-jev-draft-v5',
    })
    await env.DB.prepare(
      "UPDATE inbox SET reason='semantic_risk_or_uncertainty',decision_json=COALESCE(?,decision_json) WHERE id=?",
    )
      .bind(stored === 'older' ? older : stored, ids.item)
      .run()
    const list = await get<InboxDto[]>('/api/inbox')
    expect(list).toHaveLength(1)
    expect(list[0].focus).toBeNull()
  })
})

it('reparses a retained Japanese rendering before reusing a prior evaluation key', async () => {
  const body = [
    '「架空の宿」での1月11日～13日のご予約',
    '安全と保護のため、常にAirbnbを通して連絡するようにしましょう。',
    '架空のゲスト',
    '予約者',
    'Wi-Fiのパスワードは何ですか？',
    '次の内容は、元のメッセージから自動翻訳されています。',
    'What is the Wi-Fi password?',
    '返信',
    'こちらのメールに直接ご返信いただくことでも、メッセージスレッドへの返信が可能です。',
    '架空の宿',
    '架空さんの一軒家 - まるまる貸切',
    'チェックイン',
    '金曜日',
    '2030年1月11日',
    '16:00',
    'チェックアウト',
    '日曜日',
    '2030年1月13日',
    '11:00',
    'ゲスト',
    '大人2名',
  ].join('\n')
  const fresh = structureNotification(body.split('\n'))
  expect(fresh.verified).toBe(true)
  const { translationOrder, ...old } = fresh
  old.segments = old.segments.map(segment => ({
    ...segment,
    kind: segment.kind === 'guest' ? 'translation' : segment.kind === 'translation' ? 'guest' : segment.kind,
  }))
  await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { body, structure: old })
  const p = mockProviders()
  expect(await confirm()).toEqual({ ok: true })
  const saved = await content()
  expect(structuredViews(saved.body, saved.structure)).toMatchObject({
    guestText: 'What is the Wi-Fi password?',
    translationText: 'Wi-Fiのパスワードは何ですか？',
    automationReady: true,
  })
  expect(saved.draft).toContain('Wi-Fi: Guest')
  const before = traffic(p).jev
  expect(before).toBe(2)
  expect(await confirm()).toEqual({ ok: true })
  expect(traffic(p).jev).toBe(before)
  expect(traffic(p).unsafe).toBe(0)
}, 15000)
