import { readFile } from 'node:fs/promises'
import { URL } from 'node:url'
import PostalMime from 'postal-mime'
import { describe, expect, it } from 'vitest'
import { parseAirbnbEmail } from '../src/parser'

const question = 'What is the Wi-Fi password?'
const tail = 'Could you arrange a ride to the station?'
function notification(body: string, footer = '<div>Reply</div>') {
  return {
    html:
      '<div>Always communicate through Airbnb</div><div>GuestName</div><div>Guest</div><div>' +
      body +
      '</div>' +
      footer +
      '<a href="https://airbnb.com/hosting/thread/999">Thread</a><a href="https://airbnb.com/rooms/123">House</a>' +
      '<div>Hosted by Host</div><div>Check-in</div><div>Friday</div><div>October 9, 2026</div><div>4:00 PM</div>',
  }
}
describe('strict notification completeness before managed decisions', () => {
  it('keeps the known anonymized provider layout eligible without including its footer', async () => {
    const mail = await PostalMime.parse(
      await readFile(new URL('./shared/fixtures/new-message-en.eml', import.meta.url)),
    )
    const result = parseAirbnbEmail(
      {
        html: mail.html,
        text: mail.text,
        headers: { from: 'TRANSPORT_FROM_CANARY', subject: 'TRANSPORT_SUBJECT_CANARY' },
      },
      { strict: true },
    )
    expect(result.warnings).toEqual([])
    expect(result.reviewText).toBeUndefined()
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].body.trimEnd().endsWith('Alex')).toBe(true)
    expect(result.messages[0].body).not.toContain('You can also respond')
    expect(result.contextText).toContain('You can also respond')
    expect(result.contextText).not.toContain('TRANSPORT_FROM_CANARY')
    expect(result.contextText).not.toContain('TRANSPORT_SUBJECT_CANARY')
  })
  it.each([
    ['missing footer', question + '<br>' + tail, ''],
    ['reply inside guest text', question + '<br>Reply<br>' + tail, '<div>Reply</div>'],
    ['role inside guest text', question + '<br>Someone<br>Co-host<br>' + tail, '<div>Reply</div>'],
    [
      'hint before reply',
      question + '<br>You can also respond by replying directly to this email<br>' + tail,
      '<div>Reply</div>',
    ],
    [
      'text between reply and hint',
      question,
      '<div>Reply</div><div>' + tail + '</div><div>You can also respond by replying directly to this email</div>',
    ],
  ])('preserves all visible text for review with %s', (_name, body, footer) => {
    const result = parseAirbnbEmail(notification(body, footer), { strict: true })
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(result.reviewText).toContain(question)
    expect(result.reviewText).toContain(tail)
  })
  it('does not let a Japanese reply marker hide the remaining request', () => {
    const result = parseAirbnbEmail(
      {
        html: '<div>Airbnbを通じて</div><div>ゲスト名</div><div>予約者</div><div>Wi-Fiは？<br>返信<br>鍵をなくしました。今夜入れません。</div><div>返信</div><a href="https://airbnb.com/hosting/thread/999">Thread</a><a href="https://airbnb.com/rooms/123">House</a><div>チェックイン</div>',
      },
      { strict: true },
    )
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(result.reviewText).toContain('鍵をなくしました。今夜入れません。')
  })
  it('reviews mixed boundary languages even when only one family matches the excerpt', () => {
    const result = parseAirbnbEmail(notification(question + '<br>返信<br>' + tail), { strict: true })
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(result.reviewText).toContain(tail)
    expect(result.contextText).toContain(tail)
  })
})
