import type { FaqDto } from './ui-contracts'
// Unpublished starters contain no property-specific assertion. The owner must
// supply and confirm each value, then review the FAQ before publication.
export function faqStarters(): FaqDto[] {
  const definitions = [
    {
      id: 'wifi',
      category: 'wifi' as const,
      en: 'Wi-Fi network: {{wifi_ssid}}. Password: {{wifi_password}}.',
      ja: 'Wi-Fiのネットワーク名は{{wifi_ssid}}、パスワードは{{wifi_password}}です。',
      questions: ['What is the Wi-Fi password?', 'Wi-Fiはどうやって接続しますか？'],
      texts: {
        'zh-Hans': 'Wi-Fi网络名称：{{wifi_ssid}}。密码：{{wifi_password}}。',
        'zh-Hant': 'Wi-Fi網路名稱：{{wifi_ssid}}。密碼：{{wifi_password}}。',
        ko: 'Wi-Fi 네트워크 이름: {{wifi_ssid}}. 비밀번호: {{wifi_password}}.',
      },
    },
    {
      id: 'checkin',
      category: 'checkin' as const,
      en: 'Check-in starts at {{checkin_time}}.',
      ja: '通常のチェックインは{{checkin_time}}以降です。',
      questions: ['What time does check-in start?', '通常のチェックインは何時からですか？'],
      texts: {
        'zh-Hans': '入住时间从{{checkin_time}}开始。',
        'zh-Hant': '入住時間從{{checkin_time}}開始。',
        ko: '체크인은 {{checkin_time}}부터 가능합니다.',
      },
    },
    {
      id: 'checkout',
      category: 'checkout' as const,
      en: 'Please check out by {{checkout_time}}.',
      ja: 'チェックアウトは{{checkout_time}}までにお願いします。',
      questions: ['What time is checkout?', 'チェックアウトは何時までですか？'],
      texts: {
        'zh-Hans': '请在{{checkout_time}}之前退房。',
        'zh-Hant': '請在{{checkout_time}}之前退房。',
        ko: '{{checkout_time}}까지 체크아웃해 주세요.',
      },
    },
  ]
  return definitions.flatMap(d => [
    {
      id: 'starter_' + d.id + '_en',
      language: 'en' as const,
      category: d.category,
      patterns: [d.questions[0]],
      template: d.en,
      autoSendOk: false,
      reviewedTranslations: { sourceTemplate: d.en, texts: d.texts },
    },
    {
      id: 'starter_' + d.id + '_ja',
      language: 'ja' as const,
      category: d.category,
      patterns: [d.questions[1]],
      template: d.ja,
      autoSendOk: false,
    },
  ])
}
