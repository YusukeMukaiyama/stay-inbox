import { FaqSchema, type Faq } from './types'

// Stable factual statements extracted after the frozen FAQ72 evaluation.
// Provenance: archived host replies about the shower, toiletries and building
// access. The archive IDs are kept outside this public repository.
// Individual early-entry approvals and ID-submission exceptions are excluded.
export function historicalStableFaqs(propertyName: string): Faq[] {
  const rows =
    propertyName === '竹'
      ? [
          {
            id: 'shower_ja',
            language: 'ja',
            category: 'amenities',
            patterns: ['シャワーはありますか', 'シャワー設備の有無'],
            template: 'シャワーを備えています。',
            autoSendOk: false,
          },
          {
            id: 'shower_en',
            language: 'en',
            category: 'amenities',
            patterns: ['is there a shower', 'shower facilities'],
            template: 'The accommodation is equipped with a shower.',
            autoSendOk: false,
          },
        ]
      : propertyName === '梅'
        ? [
            {
              id: 'personal_care_ja',
              language: 'ja',
              category: 'amenities',
              patterns: ['歯ブラシとタオルとスリッパ', 'シャワーキャップはありますか', '一人分のタオルとアメニティ'],
              template:
                '使い捨て歯ブラシは宿泊人数分をご用意します。フェイスタオルとバスタオルは、お一人につき各1枚をご用意します。スリッパも備えています。シャワーキャップはご用意していません。',
              autoSendOk: false,
            },
            {
              id: 'personal_care_en',
              language: 'en',
              category: 'amenities',
              patterns: [
                'toothbrush towels slippers and shower caps',
                'personal toiletries provided per guest',
                'face towels and bath towels',
              ],
              template:
                'Disposable toothbrushes are provided for the number of guests staying. We provide one face towel and one bath towel per guest, and slippers are available. Shower caps are not provided.',
              autoSendOk: false,
            },
            {
              id: 'building_access_ja',
              language: 'ja',
              category: 'directions',
              patterns: ['建物は何階建てですか', '玄関まで階段を上がりますか', '一棟貸しの階数と荷物の運搬'],
              template:
                '2階建ての一棟貸しの宿泊施設です。玄関は1階にあり、玄関まで階段を上がる必要はありません。建物内の2階への移動には階段をご利用いただきます。通常、お荷物の運搬はお客様ご自身でお願いしています。',
              autoSendOk: false,
            },
            {
              id: 'building_access_en',
              language: 'en',
              category: 'directions',
              patterns: [
                'how many floors does the whole house have',
                'stairs to the entrance',
                'building floors and carrying luggage',
              ],
              template:
                'This is a two-storey accommodation rented as a whole house. The entrance is on the ground floor, so no stairs are needed to reach the entrance. Stairs inside the building lead to the upper floor. Guests are normally asked to carry their own luggage.',
              autoSendOk: false,
            },
          ]
        : []
  return rows.map(f => FaqSchema.parse(f))
}
