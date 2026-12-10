import { FaqSchema, type Facts, type Faq } from './types'

// Build only from the confirmed property facts, never a guest's address or an
// old conversation. An English city name alone does not establish a prefecture.
// The FAQ exposes no street address, access code or immigration requirement.
export function addressAreaFaqs(facts: Facts, factsConfirmed: boolean): Faq[] {
  if (!factsConfirmed || !/(?:^|[\s〒\d,、-])大阪府(?=大阪市|\s|$)/u.test(facts.address_ja ?? '')) return []
  return [
    {
      id: 'address_prefecture_ja',
      language: 'ja',
      category: 'directions',
      patterns: ['住所の都道府県はどこですか', 'Osaka Fuを選択してよいですか', '住所入力の大阪府'],
      template: 'この宿泊施設の所在地の都道府県は大阪府（Osaka Prefecture / Osaka-fu）です。',
      autoSendOk: false,
    },
    {
      id: 'address_prefecture_en',
      language: 'en',
      category: 'directions',
      patterns: [
        'which prefecture for the property address',
        'can I choose Osaka Fu',
        'Osaka Prefecture address field',
      ],
      template: "The property's prefecture is Osaka (Osaka Prefecture / Osaka-fu).",
      autoSendOk: false,
    },
  ].map(f => FaqSchema.parse(f))
}
