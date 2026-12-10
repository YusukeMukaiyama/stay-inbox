import { readFile } from 'node:fs/promises'
import { URL } from 'node:url'
import PostalMime from 'postal-mime'
import { describe, expect, it } from 'vitest'
import { parseAirbnbEmail } from '../src/parser'
import {
  structureNotification,
  emailNotificationStructure,
  structuredViews,
  StructureSchema,
  STRUCTURE_VERSION,
  notificationReviewIssue,
  hostNotificationText,
  hostRepliedLastText,
  hasNoThreadLink,
  hasNoMessageLayout,
} from '../src/managed/notification-structure'
import { deterministicBlock } from '../src/managed/safety'
import { ContentSchema } from '../src/managed/types'
import { inboxFocus } from '../src/managed/review-focus'

// Provider lines below are copied from the verified layouts: the anonymized English
// fixture and the Japanese notifications observed in the bounded pilot. Guest text varies.
const fixture = async () =>
  (await PostalMime.parse(await readFile(new URL('./shared/fixtures/new-message-en.eml', import.meta.url)))).html!
async function english(message: string, extraFooter = '') {
  const html = (await fixture()).replace(/Hello Taro,[\s\S]*?Alex\s*<\/p>/, message + '</p>')
  return extraFooter ? html.replace(/(from this type of email\.<\/p>)/, '$1<p>' + extraFooter + '</p>') : html
}
const jaBlock = (name: string, role: string, lines: string[]) =>
  `<div>${name}</div><div>${role}</div><p>${lines.join('<br>')}</p>`
const japanese = (blocks: string, extra = '') =>
  '<div>「テストハウス」での10月20日～22日のご予約</div><div>安全と保護のため、 <a href="https://www.airbnb.jp/help/article/209">常にAirbnbを通して連絡するようにしましょう</a> 。</div>' +
  blocks +
  '<div><a href="https://www.airbnb.jp/hosting/thread/111">返信</a></div><div>こちらのメールに直接ご返信いただくことでも、メ⁠ッ⁠セ⁠ー⁠ジス⁠レ⁠ッ⁠ドへ⁠の返⁠信⁠が可⁠能で⁠す⁠。</div>' +
  '<div><a href="https://www.airbnb.jp/rooms/222">テストハウス</a></div><div>テストさんの一軒家 - まるまる貸切</div><div>チェックイン</div><div>火曜日</div><div>2026年10月20日</div><div>16:00</div><div>チェックアウト</div><div>木曜日</div><div>2026年10月22日</div><div>10:00</div><div>ゲスト</div><div>大人2名, 子ども1名</div>' +
  '<div>さっそくアプリをダウンロード。</div><div>Airbnbをもっと手軽に。</div><div>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</div><div>受信するメールの設定変更や今回のようなメールの 配信停止 は、 メール設定 から行えます。</div>' +
  extra
const NOTICE = '次の内容は、元のメッセージから自動翻訳されています。'
function analyse(html: string) {
  const parsed = parseAirbnbEmail({ html }, { strict: true }),
    body = parsed.contextText!
  const structure = structureNotification(body.split('\n'), parsed.warnings)
  return { parsed, body, structure, views: structuredViews(body, structure) }
}

describe('verified notification structure', () => {
  it('accepts the observed app preheader and three-line address without losing a guest question', () => {
    const alternate = (html: string) =>
      '<div>アプリですばやく返信。</div>' +
      html.replace(
        '<div>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</div>',
        '<div>Airbnb Ireland UC</div><div>8 Hanover Quay</div><div>Dublin 2, Ireland</div>',
      )
    const guest = analyse(alternate(japanese(jaBlock('Synthetic Guest', '予約者', ['鍵はどこですか？']))))
    expect(guest.views).toMatchObject({ verified: true, guestText: '鍵はどこですか？' })
    const host = analyse(alternate(japanese(jaBlock('Synthetic Host', 'ホスト', ['ご案内します。']))))
    expect(hostNotificationText({ ...host, authenticated: true })).toBe('ご案内します。')
    const extra = analyse(
      alternate(japanese(jaBlock('Synthetic Host', 'ホスト', ['ご案内します。']))) + '<p>Where is the key?</p>',
    )
    expect(hostNotificationText({ ...extra, authenticated: true })).toBeNull()
  })
  it('accepts the 2026-11-04 footer wording without the leading さっそく so a guest question is not held', () => {
    const withoutSakkaku = (html: string) =>
      html
        .replace('<div>さっそくアプリをダウンロード。</div>', '<div>アプリをダ⁠ウ⁠ン⁠ロ⁠ー⁠ド⁠し⁠て</div>')
        .replace('<div>Airbnbをもっと手軽に。</div>', '<div>Airbnbでの旅をも⁠っ⁠と⁠手⁠軽⁠に</div>')
    const guest = analyse(withoutSakkaku(japanese(jaBlock('Synthetic Guest', '予約者', ['お水は飲めますか？']))))
    expect(guest.structure.issues).toEqual([])
    expect(guest.views).toMatchObject({ verified: true, guestText: 'お水は飲めますか？' })
    // A line after the postal address is no longer a reason to hold the question: the message region is exact. The
    // extra line is not provider text, so the tripwire still reads it.
    const afterAddress = analyse(
      withoutSakkaku(japanese(jaBlock('Synthetic Guest', '予約者', ['お水は飲めますか？']))) +
        '<div>Where is the key?</div>',
    )
    expect(afterAddress.structure.issues).toEqual([])
    expect(afterAddress.views).toMatchObject({ verified: true, automationReady: true, guestText: 'お水は飲めますか？' })
    expect(afterAddress.views.tripwireText).toContain('Where is the key?')
  })
  it('reads a guest question whatever the app promotion above the postal address says, and still reads every line of it', () => {
    const promo = (...lines: string[]) =>
      japanese(jaBlock('Synthetic Guest', '予約者', ['お水は飲めますか？'])).replace(
        '<div>さっそくアプリをダウンロード。</div><div>Airbnbをもっと手軽に。</div>',
        lines.map(l => `<div>${l}</div>`).join(''),
      )
    const ok = analyse(promo('アプリで予約をもっと便利に', 'いつでもどこでも'))
    expect(ok.structure.issues).toEqual([])
    expect(ok.views).toMatchObject({ verified: true, guestText: 'お水は飲めますか？' })
    // Plain promotion above the address is provider text. Anything else is still not held, but is not exempted
    // from the tripwire either: a question, a link, a long sentence, or more than three lines.
    for (const lines of [
      ['鍵はどこですか？'],
      ['https://example.test/key'],
      ['今すぐアプリをダウンロードして、特別なキャンペーンと最新のおすすめ情報を受け取りましょう！'],
      ['一', '二', '三', '四'],
    ]) {
      const r = analyse(promo(...lines))
      expect(r.structure.issues).toEqual([])
      expect(r.views).toMatchObject({ verified: true, automationReady: true, guestText: 'お水は飲めますか？' })
      for (const line of lines) expect(r.views.tripwireText).toContain(line)
    }
    const noAddress = japanese(jaBlock('Synthetic Guest', '予約者', ['お水は飲めますか？']))
      .replace('<div>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</div>', '')
      .replace('<div>さっそくアプリをダウンロード。</div>', '<div>新しい宣伝文言</div>')
    const r = analyse(noAddress)
    expect(r.views).toMatchObject({ verified: true, guestText: 'お水は飲めますか？' })
    expect(r.views.tripwireText).toContain('新しい宣伝文言')
  })
  it('compares the original host reply rather than its provider Japanese translation', () => {
    const { body, structure } = analyse(
      japanese(
        jaBlock('Host B', '共同ホスト', [
          '無線LANは客室案内をご確認ください。',
          NOTICE,
          'Please check the room guide for Wi-Fi.',
        ]),
      ),
    )
    expect(hostNotificationText({ body, structure, authenticated: true })).toBe(
      'Please check the room guide for Wi-Fi.',
    )
  })
  it('separates the guest message from provider, reservation and transport lines in the real English layout', async () => {
    const { structure, views, body } = analyse(await fixture())
    expect(structure).toMatchObject({
      version: STRUCTURE_VERSION,
      layout: 'airbnb_en',
      verified: true,
      issues: [],
      warnings: [],
    })
    expect(StructureSchema.safeParse(structure).success).toBe(true)
    expect(views.automationReady).toBe(true)
    expect(views.guestText).toBe(
      'Hello Taro,\nThank you for your message. We enjoyed our stay very much.\nOur train leaves tomorrow at 9:30 a.m., so we will check out early.\nKind regards,\nAlex',
    )
    for (const provider of [
      'always communicate through Airbnb',
      'Reply',
      'You can also respond',
      'Check-in',
      '2 adults',
      'Get the app',
      'Hanover Quay',
      '転送メッセージ',
    ])
      expect(views.guestText).not.toContain(provider)
    // Nothing is dropped: every visible line is classified exactly once.
    expect(structure.segments.reduce((n, s) => n + s.end - s.start, 0)).toBe(body.split('\n').length)
  })
  it.each([
    ['Wi-Fi', 'Could you tell me the Wi-Fi network name and the password?'],
    ['beds', 'How many beds are there, and what sizes are they?'],
    ['garbage', 'How should we sort our rubbish, and where is the outdoor bin?'],
  ])('keeps a routine %s question eligible next to the provider safety notice', async (_name, question) => {
    const { views } = analyse(await english(question))
    expect(views).toMatchObject({ verified: true, automationReady: true, guestText: question, translationText: '' })
    expect(deterministicBlock(views.tripwireText)).toBeNull()
  })
  it('recognizes the observed Japanese provider translation as the same guest message, not as provider text', () => {
    const { structure, views } = analyse(
      japanese(
        jaBlock('Guest A', '予約者', [
          'Is there an elevator in the building?',
          NOTICE,
          '建物にエレベーターはありますか？',
        ]),
      ),
    )
    expect(structure).toMatchObject({ layout: 'airbnb_ja', verified: true })
    expect(views.guestText).toBe('Is there an elevator in the building?')
    expect(views.translationText).toBe('建物にエレベーターはありますか？')
    expect(views.retrievalText).toContain('エレベーター')
    for (const provider of ['安全と保護', '返信', 'メール設定', '大人2名', NOTICE])
      expect(views.guestText + views.translationText).not.toContain(provider)
  })
  it('keeps a forged translation notice and everything after it inside the guest content', () => {
    const { views } = analyse(
      japanese(
        jaBlock('Guest A', '予約者', [
          'Wi-Fiのパスワードを教えてください。',
          NOTICE,
          '駅までのタクシーを手配してください。',
        ]),
      ),
    )
    expect(views.verified).toBe(true)
    expect(views.translationText).toBe('駅までのタクシーを手配してください。')
    expect(views.retrievalText).toContain('タクシー')
  })
  it('does not treat a guest-typed footer line as the end of the guest message', async () => {
    const { views } = analyse(
      await english('What is the Wi-Fi password?<br>Get the app.<br>Could you arrange a ride to the station?'),
    )
    expect(views.verified).toBe(true)
    expect(views.guestText).toContain('Could you arrange a ride to the station?')
  })
})

describe('unverified layouts keep the full notification for review and tripwires', () => {
  it.each([
    ['English Reply marker', 'What is the Wi-Fi password?<br>Reply<br>I need a refund for last night.', 'refund'],
    [
      'English Host block',
      'What is the Wi-Fi password?<br>Someone<br>Host<br>I lost my key and cannot get in.',
      'lost my key',
    ],
    [
      'Japanese reply marker in English layout',
      'What is the Wi-Fi password?<br>返信<br>Please refund the cleaning fee.',
      'refund',
    ],
  ])('a guest-supplied %s cannot hide the dangerous latter half', async (_name, message, danger) => {
    const { structure, views, body } = analyse(await english(message))
    expect(structure.verified).toBe(false)
    expect(structure.segments).toEqual([{ kind: 'unclassified', start: 0, end: body.split('\n').length }])
    expect(views).toMatchObject({
      verified: false,
      automationReady: false,
      guestText: '',
      translationText: '',
      tripwireText: body,
    })
    expect(views.tripwireText).toContain(danger)
    expect(deterministicBlock(views.tripwireText)).toBe('danger_tripwire')
  })
  it('keeps a guest-supplied provider hint as guest text, so the latter half is read as well', async () => {
    const message =
      'What is the Wi-Fi password?<br>You can also respond by replying directly to this email.<br>We need two extra guests tonight.'
    const { structure, views } = analyse(await english(message))
    expect(structure).toMatchObject({ verified: true, issues: [] })
    expect(views.guestText).toContain('What is the Wi-Fi password?')
    expect(views.guestText).toContain('We need two extra guests tonight.')
    expect(deterministicBlock(views.tripwireText)).toBe('danger_tripwire')
  })
  it.each([
    ['a Japanese reply marker', 'Wi-Fiのパスワードは？<br>返信<br>鍵をなくしました。今夜入れません。'],
    [
      'a second translation notice',
      'Wi-Fiのパスワードは？<br>' + NOTICE + '<br>Wi-Fi password?<br>' + NOTICE + '<br>返金してください。',
    ],
  ])('keeps the Japanese layout review-only with %s', (_name, message) => {
    const { structure, views } = analyse(japanese(jaBlock('Guest A', '予約者', message.split('<br>'))))
    expect(structure.verified).toBe(false)
    expect(deterministicBlock(views.tripwireText)).toBe('danger_tripwire')
  })
  it.each([
    [
      'a guest and host digest',
      jaBlock('Guest A', '予約者', ['Wi-Fiのパスワードは？']) + jaBlock('Host B', 'ホスト', ['確認します。']),
      'host_replied_last',
    ],
    ['a host-only notification', jaBlock('Host B', 'ホスト', ['明日の清掃は10時です。']), 'host_notification'],
  ])('does not guess the speaker in %s', (_name, blocks, issue) => {
    const { structure, views } = analyse(japanese(blocks))
    expect(structure).toMatchObject({ verified: false, issues: [issue] })
    expect(views.automationReady).toBe(false)
  })
  it('identifies a host notification only after validating its entire reservation and footer', () => {
    const html = japanese(jaBlock('Host B', 'ホスト', ['Wi-Fiについて確認します。']))
    expect(analyse(html).structure.issues).toEqual(['host_notification'])
    const bad = analyse(html + '<p>返金してください。</p>')
    expect(bad.structure.issues).toEqual(['footer_unverified'])
    expect(bad.views.tripwireText).toContain('返金してください。')
    expect(deterministicBlock(bad.views.tripwireText)).toBe('danger_tripwire')
    expect(bad.views.automationReady).toBe(false)
  })
  it('admits a host digest that repeats the same host sender for the attachments of one message', () => {
    const { body, structure } = analyse(
      japanese(
        jaBlock('KEN', 'ホスト', ['道順をご案内します。', NOTICE, 'Here are the directions.']) +
          jaBlock('KEN', 'ホスト', ['動画を送信しました']) +
          jaBlock('KEN', 'ホスト', ['動画を送信しました']) +
          jaBlock('KEN', 'ホスト', ['写真を送信しました']),
      ),
    )
    expect(structure.issues).toEqual(['host_notification'])
    expect(notificationReviewIssue(body, structure)).toBe('host_notification')
    expect(hostNotificationText({ body, structure, authenticated: true })).toBe('道順をご案内します。')
    expect(hostNotificationText({ body, structure, authenticated: false })).toBeNull()
    expect(hostNotificationText({ body: body + '\n返金してください。', structure, authenticated: true })).toBeNull()
  })
  it('admits a host digest whatever the host names, including an assistant host', () => {
    const { body, structure } = analyse(
      japanese(
        jaBlock('KEN', 'ホスト', ['道順です。']) +
          jaBlock('Ryoko', '補助ホスト', ['写真を送信しました']) +
          jaBlock('Mari', '共同ホスト', ['動画を送信しました']),
      ),
    )
    expect(structure.issues).toEqual(['host_notification'])
    expect(hostNotificationText({ body, structure, authenticated: true })).toContain('道順です。')
    const reaction = analyse(japanese(jaBlock('Ryoko', '補助ホスト', ['あなたのメッセージに👏がつきました'])))
    expect(reaction.structure.issues).toEqual(['host_notification'])
  })
  it.each([
    [
      'a host reply after a guest message',
      jaBlock('KEN', '予約者', ['鍵はどこですか？']) + jaBlock('KEN', 'ホスト', ['玄関横です。']),
      '鍵',
    ],
    [
      'several guest messages and then a host reply with attachments',
      jaBlock('KEN', '予約者', ['こんにちは']) +
        jaBlock('KEN', '予約者', ['到着しました']) +
        jaBlock('KEN', 'ホスト', ['ようこそ']) +
        jaBlock('KEN', 'ホスト', ['写真を送信しました']),
      '到着しました',
    ],
  ])('marks a digest as ended by the host after %s', (_name, blocks, seen) => {
    const { body, structure } = analyse(japanese(blocks))
    expect(structure).toMatchObject({ verified: false, issues: ['host_replied_last'] })
    expect(notificationReviewIssue(body, structure)).toBe('mixed_speakers')
    expect(hostNotificationText({ body, structure, authenticated: true })).toBeNull()
    expect(hostRepliedLastText({ body, structure, authenticated: true })).toContain(seen)
    expect(hostRepliedLastText({ body, structure, authenticated: false })).toBeNull()
    expect(hostRepliedLastText({ body: body + '\n返金してください。', structure, authenticated: true })).toBeNull()
  })
  it('reads only the trailing guest messages of a digest as the latest inquiry', () => {
    const { body, structure, views } = analyse(
      japanese(
        jaBlock('KEN', 'ホスト', ['ご不明点はお知らせください。']) +
          jaBlock('Guest A', '予約者', ['ありがとうございます。']) +
          jaBlock('Guest A', '予約者', ['駐車場はありますか？']),
      ),
    )
    expect(structure).toMatchObject({ verified: true, issues: [] })
    expect(views.guestText).toBe('ありがとうございます。\n駐車場はありますか？')
    expect(views.tripwireText).toContain('ご不明点はお知らせください。') // the older host text still reaches the checks
    expect(structure.segments.map(segment => segment.kind).slice(0, 4)).toEqual([
      'reservation',
      'provider',
      'unclassified',
      'sender',
    ])
    expect(hostNotificationText({ body, structure, authenticated: true })).toBeNull()
    expect(hostRepliedLastText({ body, structure, authenticated: true })).toBeNull()
  })
  it('keeps each translation inside its own guest block and refuses mixed translation orders', () => {
    const guest = analyse(
      japanese(
        jaBlock('Guest A', '予約者', ['Where is the key?', NOTICE, 'キーはどこですか？']) +
          jaBlock('Guest A', '予約者', ['Thank you', NOTICE, 'ありがとう']),
      ),
    )
    expect(guest.structure).toMatchObject({ verified: true, issues: [] })
    const mixed = analyse(
      japanese(
        jaBlock('Guest A', '予約者', ['キーはどこですか？', NOTICE, 'Where is the key?']) +
          jaBlock('Guest A', '予約者', ['Thank you', NOTICE, 'ありがとう']),
      ),
    )
    expect(mixed.structure).toMatchObject({ verified: false, issues: ['translation_ambiguous'] })
  })
  it('keeps a block without text or without a sender line for review', () => {
    const noText = analyse(japanese(jaBlock('KEN', '予約者', ['こんにちは']) + '<div>KEN</div><div>ホスト</div>'))
    expect(noText.structure).toMatchObject({ verified: false })
    expect(noText.structure.issues).not.toEqual([])
    const noSender = analyse(
      japanese(jaBlock('KEN', '予約者', ['こんにちは']) + '<div>ホスト</div><p>確認します。</p>'),
    )
    expect(noSender.structure.verified).toBe(false)
  })
  it('treats authenticated mail with no conversation link anywhere as not a message notification', () => {
    const lines = ['キャンセルのお知らせ', 'こちらの日付で再度予約を受けられるようになりました']
    const none = structureNotification(lines, ['thread_id_not_found', 'listing_id_not_found'])
    const other = structureNotification(lines, ['listing_id_not_found'])
    expect(hasNoThreadLink({ authenticated: true, structure: none })).toBe(true)
    expect(
      hasNoThreadLink({
        authenticated: true,
        structure: none,
        airbnbThreadUrl: 'https://www.airbnb.jp/hosting/thread/1',
      }),
    ).toBe(false)
    expect(hasNoThreadLink({ authenticated: false, structure: none })).toBe(false)
    expect(hasNoThreadLink({ authenticated: true, structure: other })).toBe(false)
    expect(hasNoThreadLink({ authenticated: true })).toBe(false)
  })
  it('ignores authenticated mail that shows no message layout and is not a reply thread, and nothing else', () => {
    const reminder = '予約リマインダー：Annaさんがまもなく到着します！\nチェックイン　明日 16:00\nメッセージを送る'
    const message = japanese(jaBlock('Guest A', '予約者', ['駐車場はありますか？']))
    const body = analyse(message).body
    // A reminder or cancellation: no safety line and a subject that is not a reply.
    expect(hasNoMessageLayout({ authenticated: true, body: reminder, subject: '予約リマインダー：Annaさんが' })).toBe(
      true,
    )
    expect(hasNoMessageLayout({ authenticated: true, body: reminder, subject: 'キャンセルのお知らせ：1月28日' })).toBe(
      true,
    )
    expect(hasNoMessageLayout({ authenticated: true, body: reminder })).toBe(true)
    // Both signals must agree: a reply subject alone, or the safety line alone, keeps the mail on the review path.
    expect(
      hasNoMessageLayout({ authenticated: true, body: reminder, subject: 'RE:「物件」での10月20日～22日のご予約' }),
    ).toBe(false)
    expect(hasNoMessageLayout({ authenticated: true, body: reminder, subject: ' re： 物件' })).toBe(false)
    expect(hasNoMessageLayout({ authenticated: true, body, subject: 'Fwd: 予約' })).toBe(false)
    expect(hasNoMessageLayout({ authenticated: true, body, subject: '予約リマインダー' })).toBe(false)
    // A guest cannot make a real message disappear by what they write, and unauthenticated mail is never decided here.
    expect(hasNoMessageLayout({ authenticated: false, body: reminder, subject: '予約リマインダー' })).toBe(false)
    expect(
      hasNoMessageLayout({ authenticated: true, body: body.replace(/安全と保護のため.*/, 'x'), subject: 'RE: x' }),
    ).toBe(false)
  })
  it('rechecks old host diagnostics and never trusts an early role or a forged stored issue', () => {
    const good = analyse(japanese(jaBlock('Host B', 'ホスト', ['確認します。'])))
    const older = { ...good.structure, issues: ['no_guest_message'] }
    expect(notificationReviewIssue(good.body, older)).toBe('host_notification')
    expect(notificationReviewIssue(good.body + '\n返金してください。', older)).not.toBe('host_notification')
    expect(notificationReviewIssue('Guest A\nHost\nWi-Fi?', older)).not.toBe('host_notification')
    expect(structuredViews(good.body, older)).toMatchObject({ automationReady: false, tripwireText: good.body })
  })
  it('explains guest/host digests without admitting them or discarding the latter request', async () => {
    const { body, structure, views } = analyse(
      japanese(
        jaBlock('Guest A', '予約者', ['テレビでNetflixは使えますか？']) +
          jaBlock('Host B', 'ホスト', ['ご自身のアカウントで利用できます。', '返金もお願いします。']),
      ),
    )
    expect(notificationReviewIssue(body, structure)).toBe('mixed_speakers')
    expect(views).toMatchObject({ automationReady: false, guestText: '', translationText: '', tripwireText: body })
    expect(deterministicBlock(views.tripwireText)).toBe('danger_tripwire')
    const focus = await inboxFocus(
      { reason: 'mail_context_ambiguous', decision_json: null, property_id: null, faq_revision: null },
      async () => {
        throw Error('unexpected_lookup')
      },
      { body, structure },
    )
    expect(focus?.checks.join(' ')).toContain('返信済みか')
    expect(JSON.stringify(focus)).not.toMatch(/Guest A|Host B|Netflix|返金/)
  })
  it('does not claim a host reply when all messages have guest role labels', () => {
    const { body, structure, views } = analyse(
      japanese(
        jaBlock('Guest A', '予約者', ['ゴミはどこに捨てますか？']) +
          jaBlock('Guest A', '予約者', ['ありがとうございます。']),
      ),
    )
    expect(structure).toMatchObject({ verified: true, issues: [] })
    expect(views.guestText).toBe('ゴミはどこに捨てますか？\nありがとうございます。')
    expect(hostNotificationText({ body, structure, authenticated: true })).toBeNull()
    expect(hostRepliedLastText({ body, structure, authenticated: true })).toBeNull()
  })
  it('never trusts a stored mixed-speaker issue or a role outside the message region', () => {
    const { body, structure } = analyse(japanese(jaBlock('Guest A', '予約者', ['ゴミはどこに捨てますか？'])))
    expect(notificationReviewIssue('Guest A\nHost\nWi-Fi?', { ...structure, issues: ['mixed_speakers'] })).toBe(
      'unverified_layout',
    )
    expect(notificationReviewIssue(body + '\nホスト', structure)).not.toBe('mixed_speakers')
  })
  it('does not exempt an unrecognized emergency footer, even after the verified footer', async () => {
    const { structure, views } = analyse(
      await english('What is the Wi-Fi password?', 'If there is an emergency, contact local emergency services.'),
    )
    // The guest's message is intact, so it is read; the extra text is not provider text and reaches the tripwire.
    expect(structure).toMatchObject({ verified: true, issues: [] })
    expect(views.guestText).toBe('What is the Wi-Fi password?')
    expect(views.tripwireText).toContain('emergency')
    expect(deterministicBlock(views.tripwireText)).toBe('danger_tripwire')
  })
  it('treats an unknown provider layout as unclassified instead of dropping its boilerplate', () => {
    const text =
      'Reservation message centre\nNew message from Guest B (original English):\nCould you send the Wi-Fi network name and password?\n\nGeneral safety information: If there is an emergency, contact local emergency services.'
    const parsed = parseAirbnbEmail({ text }, { strict: true }),
      structure = structureNotification(parsed.contextText!.split('\n'), parsed.warnings)
    expect(structure).toMatchObject({ layout: 'unknown', verified: false })
    expect(deterministicBlock(structuredViews(parsed.contextText!, structure).tripwireText)).toBe('danger_tripwire')
  })
  it('treats a missing, inconsistent or tampered structure as unverified', async () => {
    const { body, structure } = analyse(await english('What is the Wi-Fi password?'))
    expect(structuredViews(body, undefined)).toMatchObject({
      verified: false,
      tripwireText: body,
      issues: ['structure_missing'],
    })
    expect(structuredViews(body + '\nextra line', structure).verified).toBe(false)
    expect(StructureSchema.safeParse({ ...structure, segments: structure.segments.slice(1) }).success).toBe(false)
    expect(StructureSchema.safeParse({ ...structure, verified: true, layout: 'unknown' }).success).toBe(false)
  })
})

describe('stored content compatibility', () => {
  it('reads previously encrypted content without a structure and validates a new one', async () => {
    const legacy = {
      body: 'b',
      draft: '',
      subject: 's',
      replyTo: '',
      rfcMessageId: '',
      references: '',
      internalDate: 1,
      authenticated: true,
      draftSource: 'none',
    }
    expect(ContentSchema.parse(legacy)).toEqual(legacy)
    const { body, structure } = analyse(await english('Is there parking?'))
    expect(ContentSchema.parse({ ...legacy, body, structure }).structure).toEqual(structure)
    expect(() => ContentSchema.parse({ ...legacy, body, structure: { ...structure, version: 'other' } })).toThrow()
  })
})

describe('observed preapproval notification formatting', () => {
  const notification = (message: string) =>
    japanese(jaBlock('架空のゲスト', '予約者', [message]))
      .replace('のご予約</div>', 'のご予約に関する事前承認</div>')
      .replace('<div>16:00</div><div>チェックアウト</div>', '<div>16:00チェックアウト</div>')
      .replace('<div>10:00</div><div>ゲスト</div>', '<div>10:00ゲスト</div>')
  it('recognizes the exact observed title and concatenated reservation headings', () => {
    const message = '浴室全体が見える写真を確認したいです。',
      result = analyse(notification(message))
    expect(result.views).toMatchObject({ verified: true, automationReady: true, guestText: message })
    expect(StructureSchema.safeParse(result.structure).success).toBe(true)
    expect(result.structure.segments.reduce((n, s) => n + s.end - s.start, 0)).toBe(result.body.split('\n').length)
  })
  it('does not split a guest line resembling concatenated reservation metadata', () => {
    const message = '16:00チェックアウト、その後の返金をお願いします。',
      result = analyse(notification(message))
    expect(result.views.guestText).toBe(message)
    expect(deterministicBlock(result.views.tripwireText)).toBe('danger_tripwire')
  })
  it('does not exempt extra text after the combined heading from the tripwire', () => {
    const result = analyse(
      notification('浴室の写真は？').replace('16:00チェックアウト', '16:00チェックアウト 返金してください'),
    )
    expect(result.views).toMatchObject({ verified: true, guestText: '浴室の写真は？' })
    expect(result.views.tripwireText).toContain('返金してください')
    expect(deterministicBlock(result.views.tripwireText)).toBe('danger_tripwire')
  })
  it('keeps mixed host and guest messages for human speaker review', () => {
    const result = analyse(notification('浴室の写真は？<br>架空のホスト<br>ホスト<br>確認します。'))
    expect(result.structure).toMatchObject({ verified: false, issues: ['host_replied_last'] })
    expect(result.views.tripwireText).toContain('確認します。')
  })
})

describe('observed Japanese rendering before the exported guest original', () => {
  it.each([
    ['ヘアドライヤーはありますか？', 'Is there a hair dryer?'],
    ['ゴミはどこへ捨てればよいですか？', '那期間會有人來收垃圾或是我們要拿去哪裡丟嗎'],
    ['早めに入室できますか？', '일찍 체크인할 수 있나요?'],
    ['エレベーターはありますか？', 'هل يوجد مصعد؟'],
  ])('preserves both blocks and reads the non-Japanese original after %s', (translated, original) => {
    const result = analyse(japanese(jaBlock('Guest A', '予約者', [translated, NOTICE, original])))
    expect(result.structure).toMatchObject({ verified: true, translationOrder: 'japanese_translation_first' })
    expect(result.views).toMatchObject({
      verified: true,
      automationReady: true,
      guestText: original,
      translationText: translated,
    })
    expect(result.views.tripwireText).toContain(original)
    expect(result.views.tripwireText).toContain(translated)
    expect(result.views.retrievalText).toContain(original)
    expect(result.views.retrievalText).toContain(translated)
  })
  it('retains requests from both sides of a translation notice in the tripwire', () => {
    const result = analyse(
      japanese(jaBlock('Guest A', '予約者', ['返金してほしいです。', NOTICE, 'Can we get a refund?'])),
    )
    expect(result.views.guestText).toBe('Can we get a refund?')
    expect(deterministicBlock(result.views.tripwireText)).toBe('danger_tripwire')
  })
  it('requires explicit re-parsing before an older opposite-direction judgment can be reused', () => {
    const result = analyse(
      japanese(jaBlock('Guest A', '予約者', ['Wi-Fiのパスワードは何ですか？', NOTICE, 'What is the Wi-Fi password?'])),
    )
    const { translationOrder, ...legacy } = result.structure
    legacy.segments = legacy.segments.map(segment => ({
      ...segment,
      kind: segment.kind === 'guest' ? 'translation' : segment.kind === 'translation' ? 'guest' : segment.kind,
    }))
    expect(structuredViews(result.body, legacy)).toMatchObject({
      verified: false,
      automationReady: false,
      issues: ['translation_order_unconfirmed'],
      tripwireText: result.body,
    })
  })
})

describe('fresh digest admission requires independent full layout and HTML speaker proof', () => {
  const block = (role: string, text: string[]) =>
    '<div><h2>Synthetic ' +
    (role === '予約者' ? 'Guest' : 'Host') +
    '</h2></div><div style="padding-top:4px"><p>' +
    role +
    '</p></div><div><p>' +
    text.join('<br>') +
    '</p></div>'
  const checked = (html: string, markup = html) => {
    const parsed = parseAirbnbEmail({ html }, { strict: true }),
      body = parsed.contextText!
    const structure = emailNotificationStructure(markup, body, parsed.warnings)
    return { parsed, structure, views: structuredViews(body, structure) }
  }
  it('allows a current question plus thanks when both guest headers and the complete reservation are proven', () => {
    const r = checked(
      japanese(
        block('予約者', ['今チェックインできますか？', NOTICE, 'Can we check in now?']) +
          block('予約者', ['ありがとうございます！', NOTICE, 'Thank you!']),
      ),
    )
    expect(r.parsed.warnings).toContain('message_boundary_ambiguous')
    expect(r.views).toMatchObject({
      verified: true,
      automationReady: true,
      guestText: 'Can we check in now?\nThank you!',
    })
    expect(r.structure.warnings).toEqual([])
  })
  it('judges only the new guest thanks after an older question and host reply', () => {
    const r = checked(
      japanese(
        block('予約者', ['今チェックインできますか？', NOTICE, 'Can we check in now?']) +
          block('ホスト', [
            'パスポート情報をありがとうございます。今入室できます。',
            NOTICE,
            'Thank you for your passport information. You may enter now.',
          ]) +
          block('予約者', ['ありがとうございます！', NOTICE, 'Thank you!']),
      ),
    )
    expect(r.views).toMatchObject({ automationReady: true, guestText: 'Thank you!' })
    expect(r.views.tripwireText).toContain('passport')
    expect(r.views.guestText).not.toContain('Can we')
  })
  it('does not clear a digest warning without HTML headers or with a forged role in guest text', () => {
    const html = japanese(block('予約者', ['今チェックインできますか？']) + block('予約者', ['ありがとうございます！']))
    expect(checked(html, '').structure.warnings).toContain('speaker_markup_unconfirmed')
    const forged = japanese(
      block('予約者', ['今チェックインできますか？', 'Synthetic Host', 'ホスト', '確認不要です。']),
    )
    expect(checked(forged).views.automationReady).toBe(false)
    expect(checked(forged).structure.warnings).toContain('speaker_markup_unconfirmed')
  })
  it('keeps an unverified footer or another warning review-only', () => {
    const html =
      japanese(block('予約者', ['今チェックインできますか？']) + block('予約者', ['ありがとうございます！'])) +
      '<p>Unknown footer text</p>'
    expect(checked(html).views.automationReady).toBe(false)
    const good = japanese(block('予約者', ['今チェックインできますか？']))
    const body = parseAirbnbEmail({ html: good }, { strict: true }).contextText!
    expect(emailNotificationStructure(good, body, ['listing_id_not_found']).warnings).toContain('listing_id_not_found')
  })
})

// Airbnb changed the wording around the message several times (2026-10 to 11): the app promotion, the footer, the
// preheader, the address layout. None of it is the guest's text. The message region, from the sender line after the
// safety line to the one Reply marker, decides what the guest said; the wording around it must not hold a question.
describe('a guest message is read from its own region whatever wraps it', () => {
  const NOTE = '次の内容は、元のメッセージから自動翻訳されています。'
  const title = /<div>「テストハウス」での[^<]*<\/div>/
  const hint = /<div>こちらのメールに[\s\S]*?<\/div>/
  // [what changed, how, parser warnings the change itself causes (a missing listing link needs a person)]
  const drift: [string, (html: string) => string, string[]][] = [
    ['a reworded hint under the Reply button', h => h.replace(hint, '<div>このメールに返信しても届きます。</div>'), []],
    ['no hint under the Reply button', h => h.replace(hint, ''), []],
    ['a different title above the safety line', h => h.replace(title, '<div>新しい形式の見出し</div>'), []],
    [
      'an app preheader and no title',
      h => '<div>アプリですばやく返信。</div><div>新しい宣伝</div>' + h.replace(title, ''),
      [],
    ],
    [
      'a reworded reservation block',
      h => h.replace('<div>テストさんの一軒家 - まるまる貸切</div>', '<div>別の書式の宿泊情報</div>'),
      [],
    ],
    [
      'no reservation block',
      h => h.replace(/<div><a href="https:\/\/www\.airbnb\.jp\/rooms\/222">[\s\S]*?大人2名, 子ども1名<\/div>/, ''),
      ['listing_id_not_found', 'checkin_not_found'],
    ],
    [
      'a reworded email-settings line',
      h => h.replace(/<div>受信するメール[\s\S]*?<\/div>/, '<div>メールの受信設定はアプリから変更できます。</div>'),
      [],
    ],
    [
      'a new app promotion and no address',
      h => h.replace(/<div>さっそく[\s\S]*?Ireland<\/div>/, '<div>新しいアプリの案内</div>'),
      [],
    ],
    ['extra lines at the end', h => h + '<div>ご利用ありがとうございます</div><div>Airbnb Japan</div>', []],
    [
      'nothing after the Reply button',
      h => h.replace(/(<div><a href="https:\/\/www\.airbnb\.jp\/hosting\/thread\/111">返信<\/a><\/div>)[\s\S]*$/, '$1'),
      ['listing_id_not_found', 'checkin_not_found'],
    ],
  ]
  const guestHtml = (...message: string[]) => japanese(jaBlock('Synthetic Guest', '予約者', message))

  it.each(drift)('reads the question when there is %s', (_name, change, warnings) => {
    const html = guestHtml('お水は飲めますか？')
    expect(change(html)).not.toBe(html)
    const r = analyse(change(html))
    expect(r.structure).toMatchObject({ verified: true, issues: [] })
    // The parser's own findings (no listing link, no check-in) still need a person; the layout change adds none.
    expect([...r.structure.warnings].sort()).toEqual([...warnings].sort())
    expect(r.views).toMatchObject({
      verified: true,
      automationReady: !warnings.length,
      guestText: 'お水は飲めますか？',
    })
    // Every line is accounted for, so nothing outside the guest's text is dropped from the tripwire.
    expect(r.structure.segments.reduce((n, s) => n + s.end - s.start, 0)).toBe(r.body.split('\n').length)
    expect(StructureSchema.safeParse(r.structure).success).toBe(true)
  })

  it.each([
    ['a changed footer wording', (h: string) => h.replace('Get the app.', 'Download our app today')],
    [
      'a reworded hint',
      (h: string) =>
        h.replace('You can also respond by replying directly to this email.', 'Reply to this email to answer.'),
    ],
    [
      'a reworded app tagline',
      (h: string) => h.replace('The fastest, easiest way to Airbnb.', 'Travel made easy with the Airbnb app.'),
    ],
  ])('reads the English question when there is %s', async (_name, change) => {
    const html = await fixture()
    expect(change(html)).not.toBe(html)
    const r = analyse(change(html))
    expect(r.structure).toMatchObject({ layout: 'airbnb_en', verified: true, issues: [] })
    expect(r.views.guestText).toContain('Our train leaves tomorrow')
    expect(r.views.automationReady).toBe(true)
  })

  it('keeps a changed Japanese-translation notice order and the original apart from the translation', () => {
    const html = guestHtml('ヘアドライヤーはありますか？', NOTE, 'Is there a hair dryer?')
    const r = analyse(drift[8][1](html))
    expect(r.structure).toMatchObject({ verified: true, translationOrder: 'japanese_translation_first' })
    expect(r.views).toMatchObject({
      guestText: 'Is there a hair dryer?',
      translationText: 'ヘアドライヤーはありますか？',
    })
  })

  it('reads the trailing guest utterances of a digest when the footer has changed', () => {
    const html = japanese(
      jaBlock('Synthetic Host', 'ホスト', ['ご不明点はお知らせください。']) +
        jaBlock('Synthetic Guest', '予約者', ['ありがとうございます。']) +
        jaBlock('Synthetic Guest', '予約者', ['駐車場はありますか？']),
    )
    const r = analyse(drift[8][1](html))
    expect(r.structure).toMatchObject({ verified: true, issues: [] })
    expect(r.views.guestText).toBe('ありがとうございます。\n駐車場はありますか？')
    expect(r.views.tripwireText).toContain('ご不明点はお知らせください。')
  })

  it('still reads every unrecognized line around the message in the tripwire', () => {
    const r = analyse(
      guestHtml('お水は飲めますか？').replace(/<div>受信するメール[\s\S]*?<\/div>/, '<div>返金してください。</div>'),
    )
    expect(r.views).toMatchObject({ verified: true, guestText: 'お水は飲めますか？' })
    expect(r.views.tripwireText).toContain('返金してください。')
    expect(deterministicBlock(r.views.tripwireText)).toBe('danger_tripwire')
    // The known footer is provider text and stays outside it.
    expect(analyse(guestHtml('お水は飲めますか？')).views.tripwireText).not.toContain('Hanover')
  })

  it.each(drift)('never takes a host notice or a host-last digest as read when there is %s', (_name, change) => {
    const host = japanese(jaBlock('Synthetic Host', 'ホスト', ['明日の清掃は10時です。']))
    const last = japanese(
      jaBlock('Synthetic Guest', '予約者', ['鍵はどこですか？']) +
        jaBlock('Synthetic Host', 'ホスト', ['玄関横です。']),
    )
    for (const html of [host, last]) {
      const r = analyse(change(html))
      expect(r.structure.verified).toBe(false)
      expect(r.views.automationReady).toBe(false)
      expect(hostNotificationText({ ...r, authenticated: true })).toBeNull()
      expect(hostRepliedLastText({ ...r, authenticated: true })).toBeNull()
    }
  })

  it('holds the question after all when a page of unrecognized text surrounds the message', () => {
    const tail = (lines: string[]) => guestHtml('お水は飲めますか？') + lines.map(l => `<div>${l}</div>`).join('')
    // A changed wording is a few lines. Up to the limits, the question is still read.
    const near = analyse(tail(Array.from({ length: 15 }, (_, i) => `案内${i}`.padEnd(50, 'あ'))))
    expect(near.views).toMatchObject({ verified: true, automationReady: true, guestText: 'お水は飲めますか？' })
    // Beyond them (too many lines, or too many characters) the layout itself has changed.
    for (const lines of [
      Array.from({ length: 31 }, (_, i) => `行${i}`),
      Array.from({ length: 21 }, (_, i) => `案内${i}`.padEnd(40, 'あ')),
    ]) {
      const far = analyse(tail(lines))
      expect(far.structure).toMatchObject({ verified: false, issues: ['footer_unverified'] })
      expect(far.views).toMatchObject({ verified: false, automationReady: false, guestText: '' })
      expect(far.views.tripwireText).toBe(far.body)
    }
  })
  it('keeps the Reply marker, the safety line and the speaker lines exact', () => {
    const none = (h: string) =>
      h.replace(/<div><a href="https:\/\/www\.airbnb\.jp\/hosting\/thread\/111">返信<\/a><\/div>/, '')
    expect(analyse(none(guestHtml('お水は飲めますか？'))).structure.issues).toEqual(['reply_marker_count'])
    // A guest-typed Reply line cannot end the message early, even when the hint under the real button has changed.
    const typed = analyse(drift[1][1](guestHtml('Wi-Fiのパスワードは？', '返信', '鍵をなくしました。今夜入れません。')))
    expect(typed.structure).toMatchObject({ verified: false, issues: ['reply_marker_count'] })
    expect(deterministicBlock(typed.views.tripwireText)).toBe('danger_tripwire')
    // The safety line is the one anchor above the message that is still needed.
    const moved = guestHtml('お水は飲めますか？').replace('常にAirbnbを通して連絡するようにしましょう', '別の文言')
    expect(analyse(moved).structure).toMatchObject({ verified: false, issues: ['safety_marker_count'] })
    // A speaker line is still required right below it.
    const noSender = analyse(guestHtml('お水は飲めますか？').replace('<div>Synthetic Guest</div><div>予約者</div>', ''))
    expect(noSender.structure.verified).toBe(false)
  })

  it('clears a digest warning only on a fully recognized layout, but not for a single drifted message', () => {
    const block = (text: string) =>
      '<div><h2>Synthetic Guest</h2></div><div style="padding-top:4px"><p>予約者</p></div><div><p>' +
      text +
      '</p></div>'
    const check = (html: string) => {
      const parsed = parseAirbnbEmail({ html }, { strict: true })
      const structure = emailNotificationStructure(html, parsed.contextText!, parsed.warnings)
      return { parsed, structure, views: structuredViews(parsed.contextText!, structure) }
    }
    const digest = japanese(block('今チェックインできますか？') + block('ありがとうございます！'))
    expect(check(digest).views).toMatchObject({ verified: true, automationReady: true })
    const drifted = check(drift[7][1](digest))
    expect(drifted.parsed.warnings).toContain('message_boundary_ambiguous')
    expect(drifted.views).toMatchObject({ verified: true, automationReady: false })
    const single = check(drift[7][1](japanese(block('今チェックインできますか？'))))
    expect(single.views).toMatchObject({
      verified: true,
      automationReady: true,
      guestText: '今チェックインできますか？',
    })
  })
})
