import { FaqSchema, type Faq } from './types'

// Standard saved replies exported on 2026-10-15; reviewed on 2026-10-21.
// Property scope and unresolved conditions are preserved in the adoption record.
// Current stock, completed arrangements, ID/entry policy and route media are excluded.
const rows = [
  {
    property: '竹',
    sourceTemplateIds: ['F010'],
    faqs: [
      {
        id: 'bamboo_noise_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['近隣の音は聞こえますか', '静かな宿ですか'],
        template:
          '時間帯によって、近隣店舗の音が聞こえることがあります。静かな環境を特に重視される場合は、事前にご相談ください。',
        autoSendOk: false,
      },
      {
        id: 'bamboo_noise_en',
        language: 'en',
        category: 'amenities',
        patterns: ['Can we hear noise from a nearby shop?', 'Is the accommodation quiet?'],
        template:
          'Depending on the time of day, you may hear sounds from a nearby shop. If a quiet environment is especially important to you, please contact us in advance.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '梅',
    sourceTemplateIds: ['F014'],
    faqs: [
      {
        id: 'plum_building_noise_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['建物内で周囲の音は聞こえますか', '雨音や足音は聞こえますか'],
        template: '建物の構造上、雨音や足音など、周囲の音が聞こえることがあります。',
        autoSendOk: false,
      },
      {
        id: 'plum_building_noise_en',
        language: 'en',
        category: 'amenities',
        patterns: ['Can we hear sounds from the surroundings inside the building?', 'Can rain or footsteps be heard?'],
        template:
          'Due to the building’s structure, you may hear sounds such as rain or footsteps from the surrounding area.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '竹',
    sourceTemplateIds: ['F012'],
    faqs: [
      {
        id: 'bamboo_nearby_stations_ja',
        language: 'ja',
        category: 'directions',
        patterns: ['近くにどの駅がありますか', '近隣駅の路線を教えてください'],
        template: '近くの駅は、東駅（本線・地下鉄A線）、中央町駅（地下鉄B線）、西駅（地下鉄B線）です。',
        autoSendOk: false,
      },
      {
        id: 'bamboo_nearby_stations_en',
        language: 'en',
        category: 'directions',
        patterns: ['Which stations are near the property?', 'Which train lines serve the nearby stations?'],
        template:
          'Nearby stations are Higashi Station (Main Line and Subway Line A), Chuocho Station (Subway Line B), and Nishi Station (Subway Line B).',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '梅',
    sourceTemplateIds: ['F019'],
    faqs: [
      {
        id: 'plum_map_search_caution_ja',
        language: 'ja',
        category: 'directions',
        patterns: ['英語住所で検索すると地図の位置が違います', '地図ピンがずれる場合はどうすればよいですか'],
        template:
          '地図の位置が正しく表示されない場合は、こちらの日本語住所と地図をご確認ください。\n日本語住所：{{address_ja}}\n地図：{{map_url_ja}}',
        autoSendOk: false,
      },
      {
        id: 'plum_map_search_caution_en',
        language: 'en',
        category: 'directions',
        patterns: [
          'The map pin seems wrong when I search the English address.',
          'What should I use if the map location looks incorrect?',
        ],
        template:
          'If the map location does not look right, please use the Japanese address and map link below.\nJapanese address: {{address_ja}}\nMap: {{map_url_en}}',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '松',
    sourceTemplateIds: ['F036'],
    faqs: [
      {
        id: 'pine_five_adult_bedding_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['松に大人5名で泊まる場合はベッドを共有しますか', '大人5人でダブルベッドを何人で使いますか'],
        template: '松に大人5名でご宿泊の場合、ダブルベッド1台を2名で共有していただきます。',
        autoSendOk: false,
      },
      {
        id: 'pine_five_adult_bedding_en',
        language: 'en',
        category: 'amenities',
        patterns: [
          'Will five adults need to share a bed at Pine?',
          'How is a double bed shared for a group of five adults?',
        ],
        template: 'For a stay with five adults at Pine, two guests will share one double bed.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '松',
    sourceTemplateIds: ['F038'],
    faqs: [
      {
        id: 'pine_cot_advance_notice_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['ベビーベッドを使うにはいつ連絡すればよいですか', 'ベビーベッドの利用希望は事前連絡が必要ですか'],
        template:
          'ベビーベッドのご利用を希望される場合は、ご到着の1週間以上前までにご連絡ください。ご用意できるか、ご予約ごとに確認してご案内します。',
        autoSendOk: false,
      },
      {
        id: 'pine_cot_advance_notice_en',
        language: 'en',
        category: 'amenities',
        patterns: ['When should I request a cot?', 'Do I need to contact you in advance to use the cot?'],
        template:
          'If you would like to use a cot, please contact us at least one week before arrival. We will confirm availability for your stay.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '竹',
    sourceTemplateIds: ['F047'],
    faqs: [
      {
        id: 'bamboo_checkout_steps_ja',
        language: 'ja',
        category: 'checkout',
        patterns: ['チェックアウト時の鍵の返し方を教えてください', '退室するときの手順は何ですか'],
        template:
          'チェックアウト時は、鍵でドアを施錠し、鍵をキーボックスに戻してください。キーボックスを閉めて番号を崩し、Airbnbのメッセージで退室をご連絡ください。ご予約について個別のチェックアウト案内がある場合は、そちらを優先してください。',
        autoSendOk: false,
      },
      {
        id: 'bamboo_checkout_steps_en',
        language: 'en',
        category: 'checkout',
        patterns: ['How do I return the key at checkout?', 'What should I do when leaving the accommodation?'],
        template:
          'At checkout, lock the door with the key and return the key to the key box. Close the key box and scramble the numbers, then send us a message on Airbnb to let us know you have checked out. If you have separate checkout instructions for your reservation, please follow those.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '梅',
    sourceTemplateIds: ['F047'],
    faqs: [
      {
        id: 'plum_checkout_steps_ja',
        language: 'ja',
        category: 'checkout',
        patterns: ['チェックアウト時の鍵の返し方を教えてください', '退室するときの手順は何ですか'],
        template:
          'チェックアウト時は、鍵でドアを施錠し、鍵をキーボックスに戻してください。キーボックスを閉めて番号を崩し、Airbnbのメッセージで退室をご連絡ください。ご予約について個別のチェックアウト案内がある場合は、そちらを優先してください。',
        autoSendOk: false,
      },
      {
        id: 'plum_checkout_steps_en',
        language: 'en',
        category: 'checkout',
        patterns: ['How do I return the key at checkout?', 'What should I do when leaving the accommodation?'],
        template:
          'At checkout, lock the door with the key and return the key to the key box. Close the key box and scramble the numbers, then send us a message on Airbnb to let us know you have checked out. If you have separate checkout instructions for your reservation, please follow those.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '竹',
    sourceTemplateIds: ['F010'],
    faqs: [
      {
        id: 'bamboo_internal_stairs_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['建物内の移動には階段を使いますか', '建物の中を上下に移動するときは階段ですか'],
        template: 'エレベーターはなく、建物内の移動には階段をご利用いただきます。',
        autoSendOk: false,
      },
      {
        id: 'bamboo_internal_stairs_en',
        language: 'en',
        category: 'amenities',
        patterns: ['Are there stairs inside the building?', 'Do we use stairs to move between levels?'],
        template: 'There is no elevator. Please use the stairs to move between levels inside the building.',
        autoSendOk: false,
      },
    ],
  },
  {
    property: '松',
    sourceTemplateIds: ['F038'],
    faqs: [
      {
        id: 'pine_internal_stairs_ja',
        language: 'ja',
        category: 'amenities',
        patterns: ['建物内の移動には階段を使いますか', '建物の中を上下に移動するときは階段ですか'],
        template: 'エレベーターはなく、建物内の移動には階段をご利用いただきます。',
        autoSendOk: false,
      },
      {
        id: 'pine_internal_stairs_en',
        language: 'en',
        category: 'amenities',
        patterns: ['Are there stairs inside the building?', 'Do we use stairs to move between levels?'],
        template: 'There is no elevator. Please use the stairs to move between levels inside the building.',
        autoSendOk: false,
      },
    ],
  },
]

export function historicalQuickReplyFaqs(propertyName: string): Faq[] {
  return rows.filter(r => r.property === propertyName).flatMap(r => r.faqs.map(f => FaqSchema.parse(f)))
}
