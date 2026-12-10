import { describe, it, expect } from 'vitest'
import {
  cardTexts,
  notificationCard,
  LineNotificationPayload,
  richMenu,
  sameInquiryContent,
  sameNotificationReply,
} from '../src/managed/line-presentation'
import type { ReferenceProposalDto } from '../src/managed/ui-contracts'
const origin = 'https://pilot.example.test'
const base = {
  origin,
  inboxId: '66666666-6666-4666-8666-666666666666',
  propertyName: 'テスト物件',
  receivedAt: 1791993964000,
  reason: 'draft_only',
  urgent: false,
  draft: 'Approved FAQ answer.',
  draftAllowed: true,
  ready: true,
}
function actions(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') return []
  const o = value as Record<string, unknown>
  return [
    ...(['uri', 'postback', 'message', 'clipboard'].includes(String(o.type)) ? [o] : []),
    ...Object.values(o).flatMap(v => (Array.isArray(v) ? v.flatMap(actions) : actions(v))),
  ]
}
const airbnbUrl = 'https://www.airbnb.jp/hosting/thread/1234567890'
describe('human-facing LINE information and navigation', () => {
  it('shows an existing partial reply without simultaneously claiming there is no reply', () => {
    const card = notificationCard({ ...base, ready: false, referencePending: true, reason: 'supported_review' })
    const shown = JSON.stringify(card)
    expect(shown).toContain(base.draft)
    expect(shown).toContain('FAQで分かっていること')
    expect(shown).toContain('回答が残っている質問を確認')
    expect(shown).not.toContain('返信案は準備できていません')
    expect(actions(card).some(a => a.type === 'clipboard')).toBe(false)
  })
  it('keeps unavailable reply guidance when a stored draft is not eligible for display', () => {
    const card = notificationCard({
      ...base,
      ready: false,
      referencePending: true,
      reason: 'supported_review',
      draftAllowed: false,
    })
    expect(JSON.stringify(card)).toContain('返信案は準備できていません')
    expect(JSON.stringify(card)).not.toContain(base.draft)
  })
  it('provides a readable draft card with explicit unsent status and only authenticated navigation', () => {
    const card = notificationCard(base),
      s = JSON.stringify(card)
    expect(card.type).toBe('flex')
    expect(s).toContain('返信案ができました')
    expect(s).toContain('メールは送信していません')
    expect(s).toContain('Approved FAQ answer.')
    expect(s).not.toMatch(/send_failed|thread_cooldown|confidence|確信度|[0-9]+%/)
    expect(actions(card).length).toBeGreaterThan(0)
    for (const action of actions(card)) {
      if (action.type === 'clipboard') {
        expect(action.clipboardText).toBe(base.draft)
        continue
      }
      expect(action.type).toBe('uri')
      const url = new URL(String(action.uri))
      expect(url.origin).toBe(origin)
      expect(url.pathname).toBe('/')
      expect(url.searchParams.get('openExternalBrowser')).toBe('1')
      expect(url.searchParams.has('tenantId')).toBe(false)
      expect(url.searchParams.has('token')).toBe(false)
    }
    expect(actions(card).some(a => /送信/.test(String(a.label)))).toBe(false)
  })
  it('copies only a complete FAQ reply in one tap and sends everything else to the app', () => {
    const ready = actions(notificationCard(base))
    expect(ready[0]).toEqual({ type: 'clipboard', label: '返信案をコピー', clipboardText: base.draft })
    expect(ready.filter(a => a.type === 'uri')).toEqual([])
    for (const card of [
      notificationCard({ ...base, ready: false, reason: 'supported_review' }),
      notificationCard({ ...base, ready: false, reason: 'low_confidence' }),
      notificationCard({ ...base, provisional: true, reason: 'faq_unmatched', ready: false }),
      notificationCard({ ...base, urgent: true, reason: 'danger_tripwire' }),
      notificationCard({ ...base, draftAllowed: false, ready: false, reason: 'semantic_faq_missing' }),
      // LINE copies at most 1000 characters; a longer reply is copied in the app.
      notificationCard({ ...base, draft: 'A'.repeat(1001) }),
    ]) {
      const found = actions(card)
      expect(found.some(a => a.type === 'clipboard')).toBe(false)
      expect(found[0].type).toBe('uri')
      expect(new URL(String(found[0].uri)).searchParams.get('inbox')).toBe(base.inboxId)
    }
    expect(actions(notificationCard({ ...base, draft: 'A'.repeat(1000) }))[0].type).toBe('clipboard')
  })
  it('keeps copying primary and opens only the verified Airbnb conversation from a copyable reply', () => {
    const card = notificationCard({ ...base, airbnbUrl })
    expect(actions(card)).toEqual([
      { type: 'clipboard', label: '返信案をコピー', clipboardText: base.draft },
      { type: 'uri', label: 'Airbnbで会話を開く', uri: airbnbUrl + '?openExternalBrowser=1' },
    ])
    expect(card.contents.footer.contents[0]).toMatchObject({ style: 'primary' })
    for (const url of [
      'https://evil.example/hosting/thread/1',
      'https://www.airbnb.com.evil.example/hosting/thread/1',
      'https://evil@www.airbnb.com/hosting/thread/1',
      'http://www.airbnb.jp/hosting/thread/1',
      'https://www.airbnb.jp/hosting/thread/1?c=tracking',
      'https://www.airbnb.jp/rooms/1',
      null,
    ])
      expect(actions(notificationCard({ ...base, airbnbUrl: url }))).toEqual(actions(notificationCard(base)))
    expect(actions(notificationCard({ ...base, airbnbUrl, ready: false, reason: 'supported_review' }))).toEqual([
      expect.objectContaining({ type: 'uri', uri: expect.stringContaining(origin) }),
    ])
  })
  it('preserves already queued copy-only cards and rejects a stale conversation button', () => {
    const queued = notificationCard(base)
    const current = notificationCard({ ...base, airbnbUrl })
    const stale = notificationCard({ ...base, airbnbUrl: 'https://www.airbnb.com/hosting/thread/2' })
    for (const compare of [sameInquiryContent, sameNotificationReply]) {
      expect(compare(queued, current)).toBe(true)
      expect(compare(current, current)).toBe(true)
      expect(compare(stale, current)).toBe(false)
      expect(compare(current, queued)).toBe(false)
    }
  })
  it('keeps the handled action out of new cards even when the webhook is available', () => {
    expect(actions(notificationCard(base)).some(a => a.type === 'postback')).toBe(false)
    expect(actions(notificationCard({ ...base, handledAction: true })).some(a => a.type === 'postback')).toBe(false)
  })
  it.each(['danger_tripwire', 'injection_tripwire', 'wifi_service_issue', 'jev_unavailable', 'mail_context_ambiguous'])(
    'cannot expose a stale draft on review-only reason %s',
    reason => {
      const s = JSON.stringify(
        notificationCard({ ...base, reason, ready: false, draftAllowed: false, draft: 'PRIVATE_STALE_DRAFT' }),
      )
      expect(s).toContain('確認が必要')
      expect(s).not.toContain('PRIVATE_STALE_DRAFT')
      expect(s).not.toContain(reason)
    },
  )
  it('prioritizes urgency without exposing a partial answer or claiming any email was sent', () => {
    const s = JSON.stringify(notificationCard({ ...base, urgent: true, reason: 'danger_tripwire' }))
    expect(s).toContain('至急確認')
    expect(s).not.toContain(base.draft)
    expect(s).toContain('メールは送信していません')
  })
  it('shows a complete review reply without cutting its final condition or offering direct copy', () => {
    const draft = '長い返信案'.repeat(100) + '最後に施錠して鍵を戻してください。'
    const card = notificationCard({ ...base, ready: false, reason: 'low_confidence', draft })
    const s = JSON.stringify(card)
    expect(s).toContain('要確認の返信案')
    expect(s).toContain(draft)
    expect(s).not.toContain('抜粋')
    expect(actions(card).some(a => a.type === 'clipboard')).toBe(false)
  })
  it('does not expose an invalid oversized reply, even as a misleading excerpt', () => {
    const card = notificationCard({ ...base, draft: '長い返信案'.repeat(1000) })
    expect(JSON.stringify(card)).not.toContain('長い返信案')
    expect(actions(card).some(a => a.type === 'clipboard')).toBe(false)
  })
  it('names what the inquiry is about and what to decide, without a stale draft or internal codes', () => {
    const focus = { topic: 'Wi-Fiについての問い合わせ', checks: ['日時・予約変更の判断が必要', 'FAQ以外の依頼あり'] }
    const card = notificationCard({
        ...base,
        reason: 'semantic_risk_or_uncertainty',
        ready: false,
        draftAllowed: false,
        draft: 'PRIVATE_STALE_DRAFT',
        focus,
      }),
      s = JSON.stringify(card)
    for (const shown of [
      '確認が必要',
      'Wi-Fiについての問い合わせ',
      '確認すること',
      '日時・予約変更の判断が必要',
      'FAQ以外の依頼あり',
      'メールは送信していません',
    ])
      expect(s).toContain(shown)
    expect(s).not.toContain('PRIVATE_STALE_DRAFT')
    expect(s).not.toContain('semantic_risk_or_uncertainty')
    // The chat list and push preview show only altText.
    expect(card.altText).toContain('確認が必要です')
    expect(card.altText).toContain('Wi-Fiについての問い合わせ')
    expect(card.altText).toContain('日時・予約変更の判断が必要')
    expect(card.altText).not.toContain('PRIVATE_STALE_DRAFT')
  })
  it('explains a stop by the risk check instead of the generic fallback', () => {
    const s = JSON.stringify(
      notificationCard({ ...base, reason: 'semantic_risk_or_uncertainty', ready: false, draftAllowed: false }),
    )
    expect(s).toContain('確認が必要')
    expect(s).not.toContain('自動回答を止めました')
  })
  it('keeps an urgent card urgent and draft-free while naming its points', () => {
    const s = JSON.stringify(
      notificationCard({
        ...base,
        urgent: true,
        reason: 'semantic_risk_or_uncertainty',
        focus: { topic: null, checks: ['鍵・入室の確認が必要'] },
      }),
    )
    expect(s).toContain('至急確認')
    expect(s).toContain('鍵・入室の確認が必要')
    expect(s).not.toContain(base.draft)
    expect(s).toContain('メールは送信していません')
  })
  it('shows the topic of a ready draft without a list of points', () => {
    const s = JSON.stringify(notificationCard({ ...base, focus: { topic: 'Wi-Fiについての問い合わせ', checks: [] } }))
    expect(s).toContain('返信案ができました')
    expect(s).toContain('Wi-Fiについての問い合わせ')
    expect(s).toContain(base.draft)
    expect(s).not.toContain('確認すること')
  })
  it('lists at most three points on LINE and leaves the rest to the app', () => {
    const checks = [
      '返金可否の判断が必要',
      '日時・予約変更の判断が必要',
      '人数・来訪者の判断が必要',
      '法律・責任に関わる判断が必要',
      'FAQ以外の依頼あり',
    ]
    const s = JSON.stringify(
      notificationCard({
        ...base,
        reason: 'semantic_risk_or_uncertainty',
        ready: false,
        draftAllowed: false,
        focus: { topic: null, checks },
      }),
    )
    for (const check of checks.slice(0, 3)) expect(s).toContain(check)
    for (const check of checks.slice(3)) expect(s).not.toContain(check)
    expect(s).toContain('ほか2件')
  })
  it('adds nothing when no focus is known', () => {
    for (const focus of [undefined, null])
      expect(
        JSON.stringify(
          notificationCard({ ...base, reason: 'danger_tripwire', ready: false, draftAllowed: false, focus }),
        ),
      ).not.toContain('確認すること')
  })
  it('keeps persisted text payloads valid during a rolling upgrade and rejects messaging actions in Flex', () => {
    const to = 'U' + 'a'.repeat(32)
    expect(
      LineNotificationPayload.safeParse({ to, messages: [{ type: 'text', text: 'Legacy immutable notification' }] })
        .success,
    ).toBe(true)
    const card = notificationCard(base)
    expect(LineNotificationPayload.safeParse({ to, messages: [card] }).success).toBe(true)
    const unsafe = JSON.parse(JSON.stringify(card))
    unsafe.contents.footer.contents[0].action = { type: 'postback', label: 'Send', data: 'send=1' }
    expect(LineNotificationPayload.safeParse({ to, messages: [unsafe] }).success).toBe(false)
  })
  it('defines four nonoverlapping menu destinations with read-only URI actions and no guest data', () => {
    const menu = richMenu(origin)
    expect(menu.size).toEqual({ width: 2500, height: 843 })
    expect(menu.chatBarText.length).toBeLessThanOrEqual(14)
    expect(menu.areas).toHaveLength(4)
    expect(new Set(menu.areas.map(a => a.action.uri)).size).toBe(4)
    expect(menu.areas.map(a => new URL(a.action.uri).searchParams.get('view'))).toEqual([
      'inbox',
      'properties',
      'status',
      'help',
    ])
    // The areas cover the whole image, so a tap between drawn tiles still opens a destination.
    expect(menu.areas.reduce((n, a) => n + a.bounds.width * a.bounds.height, 0)).toBe(2500 * 843)
    for (const a of menu.areas) {
      expect(a.action.type).toBe('uri')
      expect(new URL(a.action.uri).origin).toBe(origin)
      expect(a.bounds.x + a.bounds.width).toBeLessThanOrEqual(menu.size.width)
      expect(a.bounds.y + a.bounds.height).toBeLessThanOrEqual(menu.size.height)
    }
    for (const [aIndex, a] of menu.areas.entries())
      for (const b of menu.areas.slice(aIndex + 1)) {
        const overlap =
          Math.max(
            0,
            Math.min(a.bounds.x + a.bounds.width, b.bounds.x + b.bounds.width) - Math.max(a.bounds.x, b.bounds.x),
          ) *
          Math.max(
            0,
            Math.min(a.bounds.y + a.bounds.height, b.bounds.y + b.bounds.height) - Math.max(a.bounds.y, b.bounds.y),
          )
        expect(overlap).toBe(0)
      }
    expect(JSON.stringify(menu)).not.toMatch(/tenantId|api_key|\/approve|\/sync|\/auth|type":"message|postback/)
  })
  it.each(['http://example.test', 'https://user:secret@example.test', 'https://example.test/path?key=secret'])(
    'rejects an untrusted application origin: %s',
    origin => {
      expect(() => richMenu(origin)).toThrow()
      expect(() => notificationCard({ ...base, origin })).toThrow()
    },
  )
})

describe('reply and next action in LINE', () => {
  const draft = '通常のチェックインは16時からです。'
  const translation = '通常从16点开始办理入住。'
  const language = {
    original: '一般几点可以入住？',
    guestJa: '通常は何時から入室できますか？',
    replyJa: draft,
    japanese: false,
    guestLanguage: 'zh-Hans',
    draftLanguage: 'ja',
  } as const
  const ready = { ...base, questionsOnly: true, draft, language }
  it.each([
    ['translation missing', null],
    ['translation in another language', { language: 'en', text: 'Check-in starts at 16:00.' }],
  ] as const)('shows the same approved Japanese as reference when %s', (_, replyTranslation) => {
    const card = notificationCard({ ...ready, language: { ...language, replyTranslation } })
    const body = cardTexts(card.contents.body)
    expect(body).toContain(draft)
    expect(body.join('\n')).toContain('中国語（簡体字）の返信は準備できていません')
    expect(card.altText).toContain('ゲスト向けの返信を確認')
    expect(actions(card)).toEqual([expect.objectContaining({ type: 'uri', label: '返信の言語と文面を確認' })])
    if (replyTranslation) expect(body).not.toContain(replyTranslation.text)
  })
  it('copies exactly the displayed reply after the guest-language translation is available', () => {
    const card = notificationCard({
      ...ready,
      language: { ...language, replyTranslation: { language: 'zh-Hans', text: translation } },
    })
    expect(cardTexts(card.contents.body)).toEqual(expect.arrayContaining([draft, translation]))
    expect(actions(card)).toEqual([{ type: 'clipboard', label: 'ゲスト向け返信をコピー', clipboardText: translation }])
  })
  it('withholds direct copy when a Latin-script language is unconfirmed or a reply still has a blank', () => {
    const unresolved = notificationCard({
      ...ready,
      draft: 'Check-in starts at 16:00.',
      language: { ...language, original: 'À quelle heure peut-on entrer ?', guestLanguage: null, draftLanguage: 'en' },
    })
    expect(cardTexts(unresolved.contents.body).join('\n')).toContain('Airbnbでゲストの言語を確認')
    expect(actions(unresolved)[0].type).toBe('uri')
    const blank = notificationCard({
      ...ready,
      draft: '通常のチェックインは【入室時刻】からです。',
      language: { ...language, original: '何時に入れますか？', japanese: true, guestLanguage: 'ja' },
    })
    expect(blank.altText).toContain('空欄の確認が必要')
    expect(actions(blank)[0].type).toBe('uri')
  })
  it('puts the check and known facts before the reference text, with one review action', () => {
    const proposed = '確認の結果、【案内できる入室時刻】から入室できます。'
    const check = '清掃の完了予定から、13時に入室を案内できるか確認'
    const reference: ReferenceProposalDto = {
      version: 'reference-prediction-v1',
      kind: 'prediction',
      language: 'ja',
      summaryJa: '13時に入室できるか',
      checksJa: [check],
      knownFactsJa: [draft, 'ゲストの申告（未検証）：すでに清掃が終わったそうです。'],
      assumptions: [
        {
          id: 'a1',
          labelJa: check,
          kind: 'availability',
          suggestedJa: proposed,
          reasonJa: '当日の状況を確認する必要があります。',
          basis: 'general_guess',
          sourceIds: [],
          scope: 'this_case',
        },
      ],
      conditionJa: '',
      replyJa: draft + proposed,
      replyPartsJa: [
        { textJa: draft, assumptionId: null },
        { textJa: proposed, assumptionId: 'a1' },
      ],
      replyNative: '',
    }
    const card = notificationCard({
      ...ready,
      language: { ...language, original: '13時に入れますか？', japanese: true, guestLanguage: 'ja' },
      reference,
      ready: false,
    })
    const body = cardTexts(card.contents.body).join('\n')
    expect(body).toContain(check)
    expect(body).toContain(draft)
    expect(body).not.toContain('すでに清掃が終わった')
    expect(body.indexOf(check)).toBeLessThan(body.indexOf('分かっていること'))
    expect(body.indexOf('分かっていること')).toBeLessThan(body.indexOf('参考返信文'))
    expect(card.altText).toContain(check)
    expect(actions(card)).toEqual([expect.objectContaining({ type: 'uri', label: '空欄を埋めて仕上げる' })])
  })
  it('keeps the precise next action visible for confirmed inquiries whose reply could not be prepared', () => {
    const card = notificationCard({
      ...ready,
      reason: 'jev_unavailable',
      draftAllowed: false,
      referencePending: true,
      focus: { topic: '早めの入室', checks: ['希望時刻に入室できるか確認'] },
    })
    const body = cardTexts(card.contents.body)
    expect(body[0]).toBe('確認すること')
    expect(body[1]).toContain('希望時刻に入室できるか確認')
    expect(body.join('\n')).toContain('Airbnbで元の会話を開き')
    expect(body).not.toContain(draft)
    expect(actions(card)).toEqual([expect.objectContaining({ type: 'uri' })])
  })
  it('rejects a queued card with the correct text panels and a different clipboard action', () => {
    const current = notificationCard({
      ...ready,
      language: { ...language, replyTranslation: { language: 'zh-Hans', text: translation } },
    })
    const stored = structuredClone(current)
    const button = stored.contents.footer.contents[0]
    if (button.type !== 'button' || button.action.type !== 'clipboard') throw new Error('missing_clipboard_action')
    button.action.clipboardText = draft
    expect(sameInquiryContent(stored, current)).toBe(false)
    expect(sameNotificationReply(stored, current)).toBe(false)
  })
})
