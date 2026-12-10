import { expect, it } from 'vitest'
import { parseAirbnbEmail } from '../src/parser'
const notification = (body: string) =>
  '<div>安全と保護のため、 常にAirbnbを通して連絡するようにしましょう 。</div><div>ExampleName</div><div>予約者</div><div>' +
  body +
  '</div><div>返信</div><div>こちらのメールに直接ご返信いただくことでも、メ⁠ッ⁠セ⁠ー⁠ジス⁠レ⁠ッ⁠ドへ⁠の返⁠信⁠が可⁠能で⁠す⁠。</div><div><a href="https://airbnb.com/hosting/thread/111">Thread</a></div><div><a href="https://airbnb.com/rooms/222">Listing</a></div><div>チェックイン</div><div>木曜日</div><div>2026年10月1日</div><div>16:00</div>'
it('recognizes the observed Japanese provider wording without losing visible context', () => {
  const p = parseAirbnbEmail({ html: notification('エレベーターはありますか？') }, { strict: true })
  expect(p.messages).toEqual([{ senderName: 'ExampleName', senderRole: '予約者', body: 'エレベーターはありますか？' }])
  expect(p.warnings).toEqual([])
  expect(p.contextText).toContain('こちらのメールに直接ご返信')
})
it.each(['返信<br>鍵をなくしました', 'Fake<br>ホスト<br>返金をお願いします'])(
  'keeps spoofed Japanese boundaries review-only: %s',
  body => {
    const p = parseAirbnbEmail({ html: notification('設備について。<br>' + body) }, { strict: true })
    expect(p.warnings).toContain('message_boundary_ambiguous')
    expect(p.reviewText).toContain(body.includes('鍵') ? '鍵をなくしました' : '返金をお願いします')
    expect(p.contextText).toBe(p.reviewText)
  },
)
