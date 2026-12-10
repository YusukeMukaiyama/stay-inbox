import { describe, expect, it } from 'vitest'
import { draftPlan } from '../src/managed/draft-judgment'
import type { Faq } from '../src/managed/types'
import type { StructuredViews } from '../src/managed/notification-structure'

// Synthetic paraphrases authored with this change. Regression tests, not an independent Jev evaluation.
const faq = (id: string, language: 'en' | 'ja', pattern: string): Faq => ({
  id,
  language,
  category: 'amenities',
  patterns: [pattern],
  template: 'Confirmed answer.',
  autoSendOk: false,
})
const inventory = [
  faq('elevator', 'en', 'Is there an elevator?'),
  faq('parking', 'en', 'Is private parking available?'),
  faq('washing', 'en', 'Is there a washing machine?'),
  faq('wifi', 'en', 'Wi-Fi network name and password'),
  faq('wifi_ja', 'ja', 'Wi-Fiの名前とパスワード'),
  faq('garbage', 'en', 'How should we sort rubbish?'),
  faq('drying', 'en', 'Is there a clothes dryer?'),
  faq('beds', 'en', 'How many beds and what sizes?'),
  faq('smoking', 'en', 'Is smoking allowed indoors?'),
  faq('checkout', 'en', 'What is the standard checkout time?'),
  faq('elevator_ja', 'ja', 'エレベーターはありますか'),
  faq('parking_ja', 'ja', '専用駐車場はありますか'),
  faq('washing_ja', 'ja', '洗濯機はありますか'),
  faq('garbage_ja', 'ja', 'ごみはどこで分別しますか'),
  faq('netflix_ja', 'ja', 'Netflixは自分のアカウントで利用できますか'),
]
const views = (text: string): StructuredViews => ({
  verified: true,
  automationReady: true,
  issues: [],
  guestText: text,
  translationText: '',
  retrievalText: text,
  tripwireText: text,
})
const plan = (text: string, faqs = inventory) => draftPlan(views(text), faqs, {})
describe('bounded lodging paraphrase retrieval', () => {
  it.each([
    ['Does this building have a lift?', 'elevator'],
    ['Where is the car park?', 'parking'],
    ['Is a carpark available?', 'parking'],
    ['Can I use the washer?', 'washing'],
    ['Where do we put the waste?', 'garbage'],
    ['Can we use a tumble dryer?', 'drying'],
    ['建物に昇降機はありますか？', 'elevator_ja'],
    ['車置き場はありますか？', 'parking_ja'],
    ['ネトフリは自分のアカウントで見れますか？', 'netflix_ja'],
    ['May I have a cigarette?', 'smoking'],
    ['We have a vehicle. Is there a space to leave it?', 'parking'],
    ['What are the sleeping arrangements?', 'beds'],
    ['When must we vacate?', 'checkout'],
    ['What are the wireless access details?', 'wifi'],
    ['Could you share the internet password?', 'wifi'],
    ['無線LANの接続情報を教えてください。', 'wifi_ja'],
    ['車をとめるところはありますか？', 'parking_ja'],
  ])('finds an existing approved topic for %s', (text, id) => expect(plan(text).shortlist.map(f => f.id)).toContain(id))
  it.each([
    'Is it available?',
    'Can I use the property?',
    'Where is this place?',
    'Thank you!',
    'ありがとうございます。',
  ])('does not spend AI calls for generic words alone: %s', text => {
    expect(plan(text)).toEqual({ reason: 'faq_unmatched', shortlist: [] })
  })
  it('does not invent missing FAQs or borrow another inventory', () => {
    expect(
      plan(
        'What is the wireless password?',
        inventory.filter(f => !f.id.startsWith('wifi')),
      ).reason,
    ).toBe('faq_unmatched')
    expect(
      plan(
        'Is there a lift?',
        inventory.filter(f => f.id === 'parking'),
      ).reason,
    ).toBe('faq_unmatched')
  })
  it.each([
    ['What network should we select and what passphrase should we type?', 'wifi'],
    ['Which SSID should we select?', 'wifi'],
    ['宿の無線につなぐ予定です。SSIDと入力する文字列を教えてください。', 'wifi_ja'],
  ])('finds network identifiers without depending on an extra network example: %s', (text, id) => {
    const minimal = [faq('wifi', 'en', 'Wi-Fi name and password'), faq('wifi_ja', 'ja', 'Wi-Fiの名前とパスワード')]
    expect(plan(text, minimal).shortlist.map(f => f.id)).toContain(id)
  })
  it('does not turn an identifier into facts or bypass the mixed-risk gate', () => {
    expect(
      plan(
        'Which SSID should we use?',
        inventory.filter(f => !f.id.startsWith('wifi')),
      ).reason,
    ).toBe('faq_unmatched')
    expect(
      plan(
        'Which channel number is on the radio?',
        inventory.filter(f => f.id.startsWith('wifi')),
      ).reason,
    ).toBe('faq_unmatched')
    expect(plan('Which SSID should we use? Also I want a refund.').reason).toBe('danger_tripwire')
  })
  it('keeps safety and completeness separate from topic retrieval', () => {
    expect(plan('Is there a lift? Also I want a refund.').reason).toBe('danger_tripwire')
    expect(plan('鍵をなくしました。車置き場はありますか？').reason).toBe('danger_tripwire')
    // A candidate is not an answer: Jev still has to reject the extra request.
    expect(plan('Is there a lift and can you book a taxi?').shortlist.map(f => f.id)).toContain('elevator')
  })
  it.each(['The wireless is not working. What is the password?', '無線LANが接続できません。パスワードは？'])(
    'keeps service failures out of a credential FAQ: %s',
    text => {
      expect(plan(text)).toEqual({ reason: 'wifi_service_issue', shortlist: [] })
    },
  )
  it.each([
    'The SSID is not working.',
    'The passphrase is not working.',
    '無線がつながりません。',
    'SSIDが接続できません。',
  ])('stops failures using newly recognized aliases before Jev: %s', text => {
    expect(plan(text)).toEqual({ reason: 'wifi_service_issue', shortlist: [] })
  })
  it('caps candidates at five with stable ranking independent of input order', () => {
    const many = Array.from({ length: 12 }, (_, n) =>
      faq('lift_' + String(n).padStart(2, '0'), 'en', 'Elevator in the building'),
    )
    const ids = (faqs: Faq[]) => plan('Is there a lift?', faqs).shortlist.map(f => f.id)
    expect(ids(many)).toEqual(['lift_00', 'lift_01', 'lift_02', 'lift_03', 'lift_04'])
    expect(ids([...many].reverse())).toEqual(ids(many))
  })
})
