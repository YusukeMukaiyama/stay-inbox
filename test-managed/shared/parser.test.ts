import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import PostalMime from 'postal-mime'
import {
  parseAirbnbEmail,
  htmlToLines,
  isAirbnbNotification,
  isForwardingConfirmation,
  parseForwardingConfirmation,
} from '../../src/parser'
import type { ParsedEmail } from '../../src/mail-types'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * Airbnbの通知メール（template: MESSAGING_NEW_MESSAGE_EMAIL_DIGEST）と同じ構造の合成サンプル。
 * 人名・日付・本文・画像URL・配信トークンは架空の値に置き換えている。ここが壊れたら Airbnb 側のテンプレ変更を疑う。
 */
describe('parseAirbnbEmail — 合成サンプル', () => {
  let p: ParsedEmail

  beforeAll(async () => {
    const raw = readFileSync(path.join(here, 'fixtures', 'new-message-en.eml'), 'utf-8')
    const mail = await PostalMime.parse(raw)
    p = parseAirbnbEmail({
      html: mail.html,
      text: mail.text,
      headers: { 'message-id': mail.messageId ?? undefined, from: 'Airbnb <express@airbnb.com>' },
    })
  })

  it('警告なしで完全に解析できる', () => {
    expect(p.warnings).toEqual([])
  })

  it('スレッドIDとリスティングIDをURLから取る', () => {
    expect(p.threadId).toBe('1234567890')
    expect(p.listingId).toBe('9876543210987654321')
  })

  it('リスティング名とホスト名を取る', () => {
    expect(p.listingName).toBe('Sample House｜Test Retreat Osaka')
    expect(p.hostName).toBe('Taro')
  })

  it('メッセージ本文を省略なしで取る', () => {
    expect(p.messages).toHaveLength(1)
    const m = p.messages[0]
    expect(m.senderName).toBe('Alex')
    expect(m.senderRole).toBe('Booker')
    expect(m.body).toContain('Thank you for your message')
    expect(m.body).toContain('9:30 a.m.')
    // 末尾の署名まで含まれていること（途中で切れていない）
    expect(m.body.trimEnd().endsWith('Alex')).toBe(true)
    // 「Reply」リンク以降が混入していないこと
    expect(m.body).not.toContain('You can also respond')
  })

  it('予約コンテキストを取る', () => {
    expect(p.reservation).toEqual({
      checkinWeekday: 'Sunday',
      checkinDate: 'March 1, 2026',
      checkinTime: '4:00 PM',
      checkoutWeekday: 'Saturday',
      checkoutDate: 'March 7, 2026',
      checkoutTime: '11:00 AM',
      guests: '2 adults',
    })
  })
})

describe('htmlToLines', () => {
  it('タグを落として可視テキストの行にする', () => {
    expect(htmlToLines('<div>a</div><div>b<br>c</div>')).toEqual(['a', 'b', 'c'])
  })
  it('HTMLエンティティを戻す', () => {
    expect(htmlToLines('<p>Tom &amp; Jerry&#39;s</p>')).toEqual(["Tom & Jerry's"])
  })
  it('script/style は除去する', () => {
    expect(htmlToLines('<style>.a{x:1}</style><p>ok</p>')).toEqual(['ok'])
  })
})

describe('isAirbnbNotification', () => {
  it('Airbnb からの通知を判定する', () => {
    expect(isAirbnbNotification('Airbnb <express@airbnb.com>')).toBe(true)
    expect(isAirbnbNotification('automated@airbnb.com')).toBe(true)
    expect(isAirbnbNotification('noreply@example.com')).toBe(false)
    expect(isAirbnbNotification(null)).toBe(false)
  })
})

describe('parseAirbnbEmail — 異常系', () => {
  it('HTML が無ければ text にフォールバックし警告を出す', () => {
    const r = parseAirbnbEmail({ html: null, text: 'nothing useful here' })
    expect(r.warnings).toContain('html_part_missing_fell_back_to_text')
    expect(r.warnings).toContain('thread_id_not_found')
    expect(r.messages).toHaveLength(0)
  })
})

describe('Gmailの転送確認メール', () => {
  const JA = [
    '（＃ 123456789）xxx@gmail.com からのメールを airbnb+tanaka@example.com に',
    '自動転送するリクエストを受け取りました。',
    '',
    '確認コード: 987654321',
    '',
    '下のリンクをクリックして確認してください:',
    'https://mail.google.com/mail/vf-%5BANGjdJ8abc%5D-%5Bxyz%5D-airbnb%2Btanaka%40example.com',
  ].join('\n')

  const EN = [
    'xxx@gmail.com has requested to automatically forward mail to your address.',
    'Confirmation code: 246813579',
    'https://mail.google.com/mail/vf-abc-def',
  ].join('\n')

  it('差出人で判定する', () => {
    expect(isForwardingConfirmation('forwarding-noreply@google.com')).toBe(true)
    expect(isForwardingConfirmation('Gmail Team <forwarding-noreply@google.com>')).toBe(true)
    expect(isForwardingConfirmation('express@airbnb.com')).toBe(false)
    expect(isForwardingConfirmation(null)).toBe(false)
  })

  it('日本語の文面からコードとURLを取り出す', () => {
    const r = parseForwardingConfirmation(JA)
    // 冒頭の「（＃ 123456789）」ではなく、ラベル付きの方を採る
    expect(r.code).toBe('987654321')
    expect(r.url).toContain('https://mail.google.com/mail/vf-')
  })

  it('英語の文面でも取り出せる', () => {
    expect(parseForwardingConfirmation(EN).code).toBe('246813579')
  })

  it('ラベルが無くても9桁の数字を拾う', () => {
    expect(parseForwardingConfirmation('code is 135792468 please enter it').code).toBe('135792468')
  })

  it('コードが無ければ null（URLだけでも返す）', () => {
    const r = parseForwardingConfirmation('確認はこちら https://mail.google.com/mail/vf-x')
    expect(r.code).toBeNull()
    expect(r.url).toBe('https://mail.google.com/mail/vf-x')
  })
})

/**
 * 差出人の判定は「このメールを処理してよいか」の入口。
 * ここが緩いと、第三者が送った偽の通知メールが解析され、ゲスト宛の草案が作られる。
 *
 * 本番は Gmail 転送で届くため **封筒(SMTP)の差出人は転送元**になる。
 * よって判定はヘッダで行うしかない（封筒に変えると経路が丸ごと止まる）。
 * ヘッダは偽装できるので、せめてドメインの一致は厳密にする。
 */
describe('isAirbnbNotification — 差出人ドメインの判定', () => {
  it('Airbnb の通知は通す', () => {
    expect(isAirbnbNotification('express@airbnb.com')).toBe(true)
    expect(isAirbnbNotification('Airbnb <express@airbnb.com>')).toBe(true)
    expect(isAirbnbNotification('automated@airbnb.com')).toBe(true)
    expect(isAirbnbNotification('EXPRESS@AIRBNB.COM')).toBe(true)
  })

  it('サブドメインからの送信も通す', () => {
    expect(isAirbnbNotification('noreply@e.airbnb.com')).toBe(true)
    expect(isAirbnbNotification('x@mail.airbnb.com')).toBe(true)
  })

  it('airbnb.com を名前に含むだけの別ドメインは通さない', () => {
    // 攻撃者が取得できるドメイン。文字列一致だと素通りする
    expect(isAirbnbNotification('express@airbnb.com.evil.example')).toBe(false)
    expect(isAirbnbNotification('express@fake-airbnb.com')).toBe(false)
    expect(isAirbnbNotification('express@airbnb.com.co')).toBe(false)
    expect(isAirbnbNotification('express@notairbnb.com')).toBe(false)
  })

  it('ローカル部に airbnb.com を入れた偽装も通さない', () => {
    expect(isAirbnbNotification('express@airbnb.com@evil.example')).toBe(false)
    expect(isAirbnbNotification('"express@airbnb.com" <x@evil.example>')).toBe(false)
  })

  it('差出人が無ければ通さない', () => {
    expect(isAirbnbNotification(null)).toBe(false)
    expect(isAirbnbNotification(undefined)).toBe(false)
    expect(isAirbnbNotification('')).toBe(false)
  })
})

describe('isForwardingConfirmation — 転送確認メールの判定', () => {
  it('Google の転送確認は通す', () => {
    expect(isForwardingConfirmation('forwarding-noreply@google.com')).toBe(true)
    expect(isForwardingConfirmation('Gmail Team <forwarding-noreply@google.com>')).toBe(true)
  })
  it('似せた差出人は通さない（他人のLINEに偽コードを流し込ませない）', () => {
    expect(isForwardingConfirmation('forwarding-noreply@google.com.evil.example')).toBe(false)
    expect(isForwardingConfirmation('"forwarding-noreply@google.com" <x@evil.example>')).toBe(false)
    expect(isForwardingConfirmation('forwarding-noreply@googlemail.com')).toBe(false)
  })
})

describe('parseAirbnbEmail — 日本語通知の目印の選択', () => {
  // 外国人ゲストの英文に Check-in が含まれても、提供元の日本語の安全案内を優先する。
  const ja = (message: string) =>
    '<div>「テストハウス」での11月12日～15日のご予約</div><div>安全と保護のため、 <a href="https://www.airbnb.jp/help/article/209">常にAirbnbを通して連絡するようにしましょう</a> 。</div>' +
    '<div>Guest A</div><div>予約者</div><p>' +
    message +
    '</p><div><a href="https://www.airbnb.jp/hosting/thread/111">返信</a></div>' +
    '<div>こちらのメールに直接ご返信いただくことでも、メッセージスレッドへの返信が可能です。</div><div><a href="https://www.airbnb.jp/rooms/222">テストハウス</a></div>' +
    '<div>チェックイン</div><div>木曜日</div><div>2026年11月12日</div><div>16:00</div>'
  it('英語のゲスト本文に Check-in があっても日本語の目印で本文と予約を取る', () => {
    const p = parseAirbnbEmail({ html: ja('What time is check-in? Late Check-in is not needed.') })
    expect(p.warnings).toEqual([])
    expect(p.messages).toEqual([
      { senderName: 'Guest A', senderRole: '予約者', body: 'What time is check-in? Late Check-in is not needed.' },
    ])
    expect(p.reservation.checkinDate).toBe('2026年11月12日')
  })
  it('厳密解析でも警告を出さない', () => {
    expect(
      parseAirbnbEmail({ html: ja('Please confirm the normal check-in time.') }, { strict: true }).warnings,
    ).toEqual([])
  })
})
