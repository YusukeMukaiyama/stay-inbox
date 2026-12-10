import { FaqSchema, type Faq } from './types'

// Owner confirmed for 松・竹・梅 on 2026-10-20. These are standing
// instructions, not evidence that a particular room is ready or an exception
// has been accepted. No access code or identity-submission exception is added.
export function standardStayFaqs(): Faq[] {
  return [
    {
      id: 'checkin_time_ja',
      language: 'ja',
      category: 'checkin',
      patterns: ['通常のチェックイン時刻', '何時から入室できますか', 'チェックインは何時からですか'],
      template:
        '通常のチェックインは16:00以降です。早期入室をご希望の場合は、当日の準備状況を確認してから可否をご案内します。',
      autoSendOk: false,
    },
    {
      id: 'checkin_time_en',
      language: 'en',
      category: 'checkin',
      patterns: ['standard check-in time', 'what time can we check in', 'normal arrival and entry time'],
      template:
        'Standard check-in is from 4:00 PM. Early entry requires confirmation of the property preparation status for that day before we can advise whether it is possible.',
      autoSendOk: false,
    },
    {
      id: 'checkout_time_ja',
      language: 'ja',
      category: 'checkout',
      patterns: ['通常のチェックアウト時刻', '何時までに退室しますか', 'チェックアウトは何時ですか'],
      template: '通常のチェックアウトは11:00までです。',
      autoSendOk: false,
    },
    {
      id: 'checkout_time_en',
      language: 'en',
      category: 'checkout',
      patterns: ['standard check-out time', 'what time must we check out', 'normal departure time'],
      template: 'Standard checkout is by 11:00 AM.',
      autoSendOk: false,
    },
    {
      id: 'luggage_storage_ja',
      language: 'ja',
      category: 'checkin',
      patterns: [
        'チェックイン前に荷物を預けたい',
        '荷物預かりは何時からですか',
        '11時30分以降に荷物を置けますか',
        'スーツケースを先に預けたい',
      ],
      template:
        '通常のチェックインは16:00以降です。チェックイン当日は11:30以降に荷物をお預かりできます。それより前の荷物預かりや早期入室は、当日の準備状況を確認してから可否をご案内します。荷物預かりのご案内は、通常のチェックイン時刻より前の入室許可を意味するものではありません。',
      autoSendOk: false,
    },
    {
      id: 'luggage_storage_en',
      language: 'en',
      category: 'checkin',
      patterns: [
        'luggage storage before check-in',
        'what time can we drop off our bags',
        'leave baggage after eleven thirty',
        'store our suitcases before arrival time',
      ],
      template:
        'Standard check-in is from 4:00 PM. On your check-in day, we can store luggage from 11:30 AM. Luggage storage before that time, or early entry, requires confirmation of the property preparation status for that day before we can advise whether it is possible. Luggage storage does not grant entry into the accommodation before the standard check-in time.',
      autoSendOk: false,
    },
  ].map(f => FaqSchema.parse(f))
}
