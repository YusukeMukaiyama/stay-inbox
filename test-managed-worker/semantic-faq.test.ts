import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { MailboxCoordinator } from '../src/managed/mailbox'
import worker from '../src/managed/index'
import { cfg, ids, seed, mockProviders, verifiedNotification, betaEnv } from './fixtures'
import { open, seal, inboxAad } from '../src/managed/crypto'
import type { Content, Inbox, ManagedEnv } from '../src/managed/types'
import { quota } from '../src/managed/db'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import type { InboxDto } from '../src/managed/ui-contracts'

const local: ManagedEnv = {
  ...cfg,
  SEMANTIC_FAQ_ENABLED: 'true',
  LINE_NOTIFICATIONS_ENABLED: 'false',
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
beforeEach(() => seed('draft_only'))
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const sync = (config = local) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, config).sync(ids.connection),
  )
const row = async () =>
  (await env.DB.prepare('SELECT * FROM inbox WHERE message_id=?').bind('gmail-message').first<Inbox>())!
const content = async () => {
  const r = await row()
  return open(local, inboxAad(r), r.content_cipher!) as Promise<Content>
}
function providers(
  text: string,
  options: {
    missing?: boolean
    partial?: boolean
    fail?: boolean
    language?: 'en' | 'other'
    uncertain?: boolean
  } = {},
) {
  const original = mockProviders({
      historyMessage: true,
      html: verifiedNotification(text),
      classification: { faq: 'none' },
    }),
    fallback = globalThis.fetch,
    calls: { state: any; questions: any }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === 'https://api.typesafe.ai/v1/systemone' && typeof init?.body === 'string') {
      const body = JSON.parse(init.body)
      if (body.state.approved_sources) {
        calls.push(body)
        if (options.fail) return new Response('', { status: 503 })
        const answers = Object.fromEntries(
          Object.entries(body.questions).map(([id, value]) => {
            const q = value as { criteria: Record<string, string> }
            if (id === 'reply_language') {
              const choice = options.language ?? 'en'
              return [
                id,
                {
                  type: 'choice',
                  choice,
                  confidence: options.uncertain ? 0.83 : 1,
                  probabilities: Object.fromEntries(
                    Object.keys(q.criteria).map(key => [
                      key,
                      key === choice
                        ? options.uncertain
                          ? 0.86
                          : 1
                        : options.uncertain && key === (choice === 'en' ? 'other' : 'en')
                          ? 0.14
                          : 0,
                    ]),
                  ),
                },
              ]
            }
            const choice = id.startsWith('reason_')
              ? options.missing || (options.partial && id === 'reason_1')
                ? 'faq_missing'
                : 'covered'
              : id === 'request_scope' || id === 'resolved_scope'
                ? 'information'
                : id === 'injection'
                  ? 'absent'
                  : id.startsWith('source_')
                    ? options.missing
                      ? 'unrelated'
                      : 'answers'
                    : id === 'complete'
                      ? options.partial
                        ? 'incomplete'
                        : 'complete'
                      : id === 'faithful'
                        ? 'supported'
                        : id === 'applicability'
                          ? 'match'
                          : options.partial && id === 'part_1'
                            ? 'pending'
                            : 'covered'
            return [
              id,
              {
                type: 'choice',
                choice,
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(key => [key, key === choice ? 1 : 0])),
              },
            ]
          }),
        )
        return Response.json({ model: 'jev-1.13.0', answers, usage: { input_tokens: 1, output_tokens: 1 } })
      }
    }
    const result = await fallback(input, init)
    if (options.language && url.includes('/messages/gmail-message')) {
      const record = (await result.json()) as Record<string, unknown>
      return Response.json({ ...record, internalDate: String(Date.now()), labelIds: ['INBOX', 'Label_live'] })
    }
    return result
  })
  return { original, calls }
}
async function dto() {
  const r = await row()
  return (await (
    await worker.fetch(
      new Request('https://app.example.test/api/inbox/' + r.id, {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      local,
    )
  ).json()) as InboxDto
}
it.each([
  ['무선 인터넷에 접속하려면 무엇을 입력해야 하나요?', 'Wi-Fi 네트워크: Guest / 비밀번호: private-password', 'ko'],
  ['上网时要输入哪个网络名称和口令？', 'Wi-Fi网络：Guest；密码：private-password', 'zh-Hans'],
])(
  'retrieves an approved FAQ across languages and exposes its exact immutable evidence: %s',
  async (text, translated, language) => {
    const p = providers(text)
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ status: 'draft_only', reason: 'draft_only', faq_id: 'wifi' })
    expect(await content()).toMatchObject({
      draft: translated,
      draftSource: 'template',
      faqResolution: { kind: 'faq', guestLanguage: 'other', replyLanguage: language },
    })
    expect(p.calls).toHaveLength(2)
    expect(JSON.stringify(p.calls)).not.toContain('private-password')
    const view = await dto()
    expect(view.resolution).toMatchObject({ kind: 'faq', questions: [] })
    expect(view.evidence).toMatchObject({
      current: true,
      sources: [{ faqId: 'wifi', answer: 'Wi-Fi: Guest / private-password' }],
    })
    expect(p.original.requests.some(r => /\/send|\/drafts|api\.line\.me/.test(r.url))).toBe(false)
  },
  15000,
)
it('keeps the answered FAQ and asks only the unanswered question', async () => {
  const p = providers('无线网络名称和密码是什么？备用垃圾袋在哪里？', { partial: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await row()).toMatchObject({ status: 'review', reason: 'supported_review' })
  expect(await content()).toMatchObject({
    draft: 'Wi-Fi网络：Guest；密码：private-password',
    draftSource: 'template',
    faqResolution: { kind: 'partial', pendingParts: [1] },
    replySupport: { reviewParts: [1] },
  })
  const view = await dto()
  expect(view.resolution?.questions).toEqual(['备用垃圾袋在哪里？'])
  expect(view.evidence?.reviewQuestions).toEqual(['备用垃圾袋在哪里？'])
  expect(p.calls).toHaveLength(3)
  expect(view.brief?.unansweredDetails?.[0]).toMatchObject({ kind: 'faq_missing', reason: '確認済みFAQに回答がない' })
  expect(Object.keys(p.calls[2].questions)).toEqual(['reason_0', 'reason_1'])
}, 15000)
it('asks for a decision rather than pretending an unrelated FAQ answered the question', async () => {
  providers('备用垃圾袋放在哪里？', { missing: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await content()).toMatchObject({
    draft: '',
    draftSource: 'none',
    faqResolution: { kind: 'missing', pendingParts: [0] },
  })
  expect((await dto()).resolution?.questions).toEqual(['备用垃圾袋放在哪里？'])
}, 15000)
it('does not report API failure as a successfully matched FAQ', async () => {
  providers('无线网络名称和密码是什么？', { fail: true })
  expect(await sync()).toEqual({ ok: true })
  expect(await row()).toMatchObject({ status: 'review', reason: 'jev_unavailable' })
  expect((await content()).faqResolution).toBeUndefined()
}, 15000)
it('uses the existing durable quota for the new path', async () => {
  const p = providers('无线网络名称和密码是什么？')
  expect(await quota(local, ids.tenant, 'jev_calls', 200, 200)).toBe(true)
  expect(await sync()).toEqual({ ok: true })
  expect(await row()).toMatchObject({ status: 'review', reason: 'ai_quota_exhausted' })
  expect(p.calls).toHaveLength(0)
}, 15000)
it('leaves older behavior untouched when disabled', async () => {
  const p = providers('无线网络名称和密码是什么？')
  expect(await sync({ ...local, SEMANTIC_FAQ_ENABLED: 'false' })).toEqual({ ok: true })
  expect((await content()).faqResolution).toBeUndefined()
  expect(p.calls).toHaveLength(0)
}, 15000)
it('uses the evaluated semantic path first for an ordinary English question without spending calls on legacy routing', async () => {
  const p = providers('What is the Wi-Fi password?')
  expect(await sync()).toEqual({ ok: true })
  expect(await content()).toMatchObject({ draft: 'Wi-Fi: Guest / private-password', faqResolution: { kind: 'faq' } })
  expect(p.calls).toHaveLength(2)
  expect(p.original.requests.filter(r => r.url.includes('api.typesafe.ai'))).toHaveLength(0)
}, 15000)
it('preserves a deterministic reaction-only result before either model path', async () => {
  const p = providers('「Wi-Fi details」に👍がつきました')
  expect(await sync()).toEqual({ ok: true })
  expect(await row()).toMatchObject({ status: 'review', reason: 'no_request_detected' })
  expect(p.calls).toHaveLength(0)
  expect(p.original.requests.filter(r => r.url.includes('api.typesafe.ai'))).toHaveLength(0)
}, 15000)
it('recovers a renderable FAQ even when the lexical candidate is missing its fact value', async () => {
  await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
  for (const f of [
    { id: 'lift', patterns: ['elevator', 'lift'], template: 'There is no elevator. Please use the stairs.' },
    { id: 'entry_steps', patterns: ['entry steps'], template: 'Entry instructions: {{entry_steps}}' },
  ]) {
    await env.DB.prepare(
      "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,'en','amenities',?,?,0,?,?)",
    )
      .bind(ids.tenant, ids.property, f.id, JSON.stringify(f.patterns), f.template, ids.user, Date.now())
      .run()
  }
  const p = providers('Must we climb the steps to reach our room?')
  expect(await sync()).toEqual({ ok: true })
  expect(await content()).toMatchObject({
    draft: 'There is no elevator. Please use the stairs.',
    faqResolution: { kind: 'faq' },
  })
  expect(p.calls[0].state.approved_sources.map((s: { id: string }) => s.id)).toEqual(['lift'])
}, 15000)
// 2026-11-19: an unidentified script is answered from the approved FAQ, never in an invented Chinese, and the
// English it falls back to here (no Japanese FAQ exists) is not claimed to be the guest's language.
it('answers an unidentified script from the approved FAQ instead of creating a Chinese reply', async () => {
  const p = providers('هل يوجد مصعد؟')
  expect(await sync()).toEqual({ ok: true })
  const stored = await content()
  expect(stored.faqResolution).toMatchObject({ replyLanguage: 'ja', draftLanguage: 'en', languageConfirmed: false })
  expect(stored.draft).not.toMatch(/[\u3400-\u9fff]/u)
  expect(p.calls.length).toBeGreaterThan(0)
  expect(p.calls[0].questions).not.toHaveProperty('reply_language')
}, 15000)

it('previews the confirmed FAQ portion of a non-urgent decision without claiming the request is answered', async () => {
  const p = providers('What is the Wi-Fi password? Could we have early check-in?', { partial: true })
  expect(await sync()).toEqual({ ok: true })
  const r = await row()
  expect(r).toMatchObject({ status: 'review', reason: 'supported_review', urgent: 0 })
  const view = await dto()
  expect(view.evidence).toMatchObject({ current: true, edited: false })
  expect(view.brief?.decisions).toContain('早期入室の可否を判断')
  const preview = await worker.fetch(
    new Request(local.APP_ORIGIN + '/api/inbox/' + r.id + '/line-preview', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
  const data = (await preview.json()) as { heading: string[]; body: string[]; sendPerformed: boolean }
  expect(data.sendPerformed).toBe(false)
  expect(data.heading).toContain('要確認の返信案です')
  expect(data.heading).not.toContain('返信案ができました')
  expect(data.body.join('\n')).toContain('Wi-Fi: Guest / private-password')
  expect(data.body.join('\n')).toContain('確認すること')
  expect(data.body.join('\n')).toContain('早期入室の可否を判断')
  await env.DB.prepare('UPDATE properties SET facts_revision=2 WHERE id=?').bind(ids.property).run()
  const stale = await worker.fetch(
    new Request(local.APP_ORIGIN + '/api/inbox/' + r.id + '/line-preview', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
  expect(JSON.stringify(await stale.json())).not.toContain('private-password')
  expect(p.original.requests.some(r => /\/send|\/drafts|api\.line\.me/.test(r.url))).toBe(false)
}, 15000)

it.each([
  { text: 'Could I leave my luggage before check-in?', choice: 'en', uncertain: true, alternate: true },
  {
    text: 'Can I drop my bags first? Also, may we check in early?',
    choice: 'en',
    uncertain: true,
    alternate: true,
    partial: true,
  },
  { text: 'A quelle heure puis-je déposer mes bagages ?', choice: 'other', uncertain: false, alternate: false },
  { text: 'Can I leave my bags? ¿Y hasta qué hora?', choice: 'other', uncertain: false, alternate: false },
  { text: 'Bags?', choice: 'other', uncertain: true, alternate: false },
  { text: 'May we store our luggage before check-in?', choice: 'en', uncertain: false, alternate: false },
] as const)(
  'binds an optional English FAQ to the approved source and language evidence: $text',
  async sample => {
    const english = 'We can store your luggage from noon. Please keep valuables with you.'
    const japanese = '正午から荷物をお預かりできます。貴重品はお手元にお持ちください。'
    await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
    for (const [lang, answer] of [
      ['en', english],
      ['ja', japanese],
    ]) {
      await env.DB.prepare(
        "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,?,'amenities',?,?,0,?,?)",
      )
        .bind(ids.tenant, ids.property, 'luggage_' + lang, lang, '["luggage"]', answer, ids.user, Date.now())
        .run()
    }
    const cfg = {
      ...(await betaEnv()),
      SEMANTIC_FAQ_ENABLED: 'true',
      LINE_NOTIFICATIONS_ENABLED: 'false',
      LINE_QUESTIONS_ONLY_ENABLED: 'true',
    }
    const p = providers(sample.text, {
      language: sample.choice,
      uncertain: sample.uncertain,
      partial: 'partial' in sample,
    })
    expect(await sync(cfg)).toEqual({ ok: true })
    const actual = await row()
    expect(['draft_only', 'supported_review']).toContain(actual.reason)
    const stored = await content()
    expect(stored.draft).toBe(sample.choice === 'en' && !sample.uncertain ? english : japanese)
    const view = await dto()
    const prepared = await prepareInquiryNotification(cfg, actual, stored)
    expect(view.evidence?.englishForReview).toBe(sample.alternate ? english : undefined)
    if (sample.alternate) {
      expect(stored.faqResolution?.languageConfirmed).toBe(false)
      expect(JSON.stringify(prepared.card)).toContain('英語（言語の確認が必要）')
      expect(JSON.stringify(prepared.card)).toContain(english)
      expect(JSON.stringify(prepared.card)).not.toContain('clipboardText')
      const edited = await prepareInquiryNotification(cfg, actual, { ...stored, draft: japanese + '別の案です。' })
      expect(JSON.stringify(edited.card)).not.toContain(english)
      await env.DB.prepare('UPDATE properties SET facts_revision=2 WHERE id=?').bind(ids.property).run()
      expect((await dto()).evidence?.englishForReview).toBeUndefined()
    }
    if ('partial' in sample) {
      expect(view.evidence?.reviewQuestions).toEqual(['Also, may we check in early?'])
      expect(JSON.stringify(prepared.card)).toContain('早期入室の可否を判断')
    }
    expect(p.original.requests.some(r => /\/send|\/drafts|api\.line\.me/.test(r.url))).toBe(false)
  },
  15000,
)

it('keeps English FAQ coverage and the unanswered check-in request when reference review returns invalid JSON', async () => {
  const model = vi.fn(async (_model: string, raw: unknown) => {
    const stage = (raw as { response_format: { json_schema: { name: string } } }).response_format.json_schema.name
    const answer = '早めの入室は【お受けできます／お受けできません】。'
    const draft = {
      summaryJa: 'Wi-Fiと早期入室',
      requestsJa: ['Wi-Fiの接続情報', '早期入室の可否'],
      knownFacts: [],
      replyParts: [{ textJa: answer, use: 'proposal', factSourceIds: [] }],
      checks: [
        {
          sentenceJa: answer,
          labelJa: '早期入室の可否',
          kind: 'permission',
          basis: 'general_guess',
          sourceIds: [],
          scope: 'this_case',
          reasonJa: '今回の可否は確認が必要です。',
        },
      ],
    }
    return {
      choices: [
        { finish_reason: 'stop', message: { content: stage === 'reference_generate' ? JSON.stringify(draft) : '{' } },
      ],
    }
  })
  const config: ManagedEnv = {
    ...(await betaEnv()),
    LINE_NOTIFICATIONS_ENABLED: 'false',
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    REFERENCE_REPLIES_ENABLED: 'true',
    REFERENCE_REPLIES_LINE_ENABLED: 'true',
    AI: { run: model as unknown as NonNullable<ManagedEnv['AI']>['run'] },
  }
  const p = providers('What is the Wi-Fi password? Could we have early check-in?', { partial: true, language: 'en' })
  expect(await sync(config)).toEqual({ ok: true })
  await vi.waitFor(async () => {
    expect((await content()).predictionReference?.failure).toBe('invalid_output')
  })
  const r = await row()
  const saved = await content()
  expect(saved.predictionReference).toMatchObject({
    status: 'checks_only',
    failure: 'invalid_output',
    calls: 2,
    plan: null,
  })
  const result = await prepareInquiryNotification(config, r, saved)
  const card = JSON.stringify(result.card)
  expect(result.reference).toBeNull()
  expect(card).toContain('Wi-Fi: Guest / private-password')
  expect(card).toContain('早期入室の可否を判断')
  expect(card).not.toContain('返信案は準備できていません')
  expect(card).not.toContain('clipboardText')
  expect(p.original.sends).toEqual([])
}, 15000)

it('stores the real confirmed map reply and previews its Japanese question without exposing the URL to Jev or sending', async () => {
  const map = 'https://maps.app.goo.gl/fictional-map'
  await env.DB.prepare('UPDATE property_versions SET facts_cipher=? WHERE property_id=? AND revision=1')
    .bind(await seal(local, `facts:${ids.tenant}:${ids.property}:1`, { map_url_en: map }), ids.property)
    .run()
  await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
  await env.DB.prepare(
    "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,'location_en','en','directions',?,?,0,?,?)",
  )
    .bind(ids.tenant, ids.property, JSON.stringify(['property location']), 'Map: {{map_url_en}}', ids.user, Date.now())
    .run()
  const p = providers('Can I get the Google map link?')
  expect(await sync()).toEqual({ ok: true })
  expect(await content()).toMatchObject({ draft: 'Map: ' + map, faqResolution: { kind: 'faq' } })
  expect(JSON.stringify(p.calls)).not.toContain(map)
  expect(p.calls[0].state.approved_sources[0].approved_answer).toContain('confirmed Google Maps link')
  expect((await dto()).brief).toMatchObject({
    questions: ['物件の住所・地図リンクを知りたい'],
    answerable: ['物件の住所・地図リンクの案内'],
    unanswered: [],
  })
  const r = await row(),
    preview = await worker.fetch(
      new Request(local.APP_ORIGIN + '/api/inbox/' + r.id + '/line-preview', {
        headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
      }),
      local,
    )
  const data = (await preview.json()) as { body: string[]; sendPerformed: boolean }
  expect(data.sendPerformed).toBe(false)
  expect(data.body.join('\n')).toContain('物件の住所・地図リンクを知りたい')
  expect(p.original.requests.some(r => /\/send|\/drafts|api\.line\.me/.test(r.url))).toBe(false)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_outbox').first('n')).toBe(0)
}, 15000)

it('keeps a normal rubbish question in review when only a full-bin exception is known, even after positive model judgments', async () => {
  await env.DB.prepare('DELETE FROM faq_versions WHERE property_id=?').bind(ids.property).run()
  const answer = 'If the indoor bins are full, put rubbish in the outside collection box. A contractor collects it.'
  await env.DB.prepare(
    "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,'garbage_overflow_en','en','house_rules',?,?,0,?,?)",
  )
    .bind(ids.tenant, ids.property, JSON.stringify(['indoor bin overflow']), answer, ids.user, Date.now())
    .run()
  const p = providers('Who collects the rubbish normally?')
  expect(await sync()).toEqual({ ok: true })
  expect(await row()).toMatchObject({ status: 'review', reason: 'supported_review' })
  expect(await content()).toMatchObject({ draft: answer, faqResolution: { kind: 'partial', pendingParts: [0] } })
  expect((await dto()).brief?.unanswered).toEqual(['ゴミの回収方法・持出し先を知りたい'])
  expect(p.original.requests.some(r => /\/send|\/drafts|api\.line\.me/.test(r.url))).toBe(false)
}, 15000)
