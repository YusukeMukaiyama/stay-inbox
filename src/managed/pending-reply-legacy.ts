import { originalLanguage, type DraftAssessment } from './draft-judgment'
import { deterministicUrgent, instructionTripwire, tripwireKinds } from './safety'
import type { StructuredViews } from './notification-structure'
import type { Content } from './types'
import type { ReviewFocusDto } from './ui-contracts'

type PendingReply = Extract<NonNullable<Content['pendingReply']>, { version: 'pending-reply-v1' }>
type Topic =
  | 'early_checkin'
  | 'late_checkout'
  | 'booking_change'
  | 'refund'
  | 'guest_change'
  | 'complaint'
  | 'wifi'
  | 'parking'
  | 'amenities'
  | 'directions'
  | 'house_rules'
  | 'checkin'
  | 'checkout'
  | 'other'
// Fixed words only. No guest text, dates, names, prices or unverified facts are
// interpolated into a holding reply or its LINE labels. No model or added cost.
const TOPICS: Record<Topic, { ja: string; en: string; check: string; pattern?: RegExp }> = {
  early_checkin: {
    ja: '早期チェックイン',
    en: 'early check-in',
    check: '早期入室の可否と可能な時刻を確認',
    pattern:
      /early.{0,20}check.?in|check.?in.{0,15}early|早め|アーリー\s*チェック\s*イン|早期.{0,8}(?:入室|チェックイン)/,
  },
  late_checkout: {
    ja: 'レイトチェックアウト',
    en: 'late checkout',
    check: '退室時刻の延長可否と可能な時刻を確認',
    pattern:
      /late.{0,20}check.?out|check.?out.{0,15}late|レイト\s*チェック\s*アウト|(?:退室|チェックアウト).{0,10}(?:遅|延長)/,
  },
  booking_change: {
    ja: '予約・日時の変更',
    en: 'booking or date changes',
    check: '予約変更の内容と対応可否を判断',
    pattern:
      /cancel|reschedul|予約.{0,10}変更|キャンセル|延泊|(?:日程|日付|日にち).{0,10}変更|extend.{0,15}(?:stay|booking)|change.{0,20}(?:booking|reservation|dates?)/,
  },
  refund: {
    ja: '返金・補償',
    en: 'a refund or compensation',
    check: '返金・補償の可否と条件を判断',
    pattern: /refund|compensat|返金|払い戻|money\s+back|reimburs/,
  },
  guest_change: {
    ja: '宿泊人数・来訪者',
    en: 'the guest count or visitors',
    check: '人数・来訪者の変更を受け付けられるか判断',
    pattern: /extra guest|more guests|additional.{0,10}(?:guest|people)|人数|来訪|訪問者|visitor|bring.{0,15}friend/,
  },
  complaint: {
    ja: 'ご滞在中の困りごと',
    en: 'an issue with your stay',
    check: '困りごとの内容・必要な対応を確認',
    pattern: /complain|dirty|unclean|苦情|清掃不備|cockroach|bed\s*bugs?|ゴキブリ|虫が(?:出|い)/,
  },
  wifi: {
    ja: 'Wi-Fi',
    en: 'Wi-Fi',
    check: 'Wi-Fiの確認済み情報、または不具合の状況を確認',
    pattern: /wi[\s-]?fi|internet|wireless|インターネット|ワイファイ|無線/,
  },
  parking: {
    ja: '駐車場',
    en: 'parking',
    check: 'この物件の駐車方法・利用条件を確認',
    pattern: /park(?:ing)?|car\s*park|駐車|パーキング/,
  },
  amenities: {
    ja: '設備・備品',
    en: 'amenities or equipment',
    check: '設備・備品の有無や手配の可否を確認',
    pattern:
      /amenit|equipment|cot|crib|linen|towel|bed|washer|dryer|netflix|設備|備品|リネン|タオル|ベッド|洗濯|乾燥|ネットフリックス/,
  },
  directions: {
    ja: '道順・アクセス',
    en: 'directions or access',
    check: 'この物件の住所・道順・交通情報を確認',
    pattern: /direction|address|station|airport|transport|道順|アクセス|住所|空港|駅/,
  },
  house_rules: {
    ja: 'ハウスルール',
    en: 'house rules',
    check: '適用するルールと例外判断の必要性を確認',
    pattern: /rule|rubbish|garbage|trash|smok|ハウスルール|ごみ|ゴミ|喫煙|分別/,
  },
  checkin: {
    ja: 'チェックイン',
    en: 'check-in',
    check: '通常のチェックイン時刻・手順を確認',
    pattern: /check[\s-]?in|チェックイン/,
  },
  checkout: {
    ja: 'チェックアウト',
    en: 'checkout',
    check: '通常のチェックアウト時刻・手順を確認',
    pattern: /check[\s-]?out|チェックアウト/,
  },
  other: { ja: 'お問い合わせの内容', en: 'your inquiry', check: '質問全体への回答に必要な事実・対応可否を確認' },
}
const ELIGIBLE = new Set([
  'danger_tripwire',
  'wifi_service_issue',
  'facts_unconfirmed',
  'template_values_missing',
  'faq_unmatched',
  'routing_uncertain',
  'scope_uncertain',
  'mixed_or_incomplete',
  'semantic_risk_or_uncertainty',
])
const NEEDS_IMMEDIATE_REVIEW = ['emergency', 'safety', 'lost_key', 'accident', 'legal'] as const

// This is not an answer-completeness judgment. A provisional reply acknowledges
// the whole request and promises only to check; the original stop reason survives.
export function legacyPendingReply(
  views: StructuredViews,
  reason: string,
  a: DraftAssessment | null = null,
): { draft: string; metadata: PendingReply } | null {
  if (
    !ELIGIBLE.has(reason) ||
    !views.verified ||
    !views.automationReady ||
    !views.guestText.trim() ||
    views.guestText.length + views.translationText.length > 4000
  )
    return null
  const text = views.tripwireText
  if (
    instructionTripwire(text) ||
    deterministicUrgent(text) ||
    tripwireKinds(text).some(k => NEEDS_IMMEDIATE_REVIEW.some(id => id === k))
  )
    return null
  if (
    a?.checked &&
    (NEEDS_IMMEDIATE_REVIEW.some(id => a.answers[id].choice !== 'absent') ||
      a.answers.injection.choice !== 'absent' ||
      a.answers.action.choice === 'no_request')
  )
    return null
  const language = originalLanguage(views.guestText)
  if (language === 'other') return null
  const guest = views.guestText.normalize('NFKC').toLowerCase()
  // Question/update distinction is deliberately conservative without a classifier.
  // A quoted reaction or bare thank-you is never converted into a new request.
  if (
    /^「[^「」]+」に.+がつきました[。!]?$/u.test(guest) ||
    /^(?:thank(?:s| you)(?: very much)?|ok(?:ay)?|ありがとうございます|了解しました)[.!。\s]*$/.test(guest)
  )
    return null
  if (
    reason !== 'wifi_service_issue' &&
    !/[?？]|\b(?:can|could|would|what|where|when|how|please|need|request|refund|complain|dirty|unclean)\b|(?:ですか|ますか|でしょうか|教え|ください|お願い|ほしい|欲しい|したい|困|不具合|使えません|つながら|繋がら|返金|払い戻|清掃不備)/i.test(
      guest,
    )
  )
    return null
  const topics = (Object.keys(TOPICS) as Topic[]).filter(id => TOPICS[id].pattern?.test(guest))
  if (topics.includes('early_checkin')) topics.splice(topics.indexOf('checkin'), topics.includes('checkin') ? 1 : 0)
  if (topics.includes('late_checkout')) topics.splice(topics.indexOf('checkout'), topics.includes('checkout') ? 1 : 0)
  if (!topics.length) topics.push('other')
  const metadata: PendingReply = { version: 'pending-reply-v1', topics }
  const about = topics.map(id => TOPICS[id][language]).join(language === 'ja' ? '、' : ', ')
  const draft =
    language === 'ja'
      ? `お問い合わせありがとうございます。${about}について、内容を確認のうえ改めてご案内します。ほかにいただいたご質問・ご依頼も含めて確認します。`
      : `Thank you for your message about ${about}. I will check the details, including any other questions or requests in your message, and get back to you.`
  return { draft, metadata }
}
export function legacyPendingReplyFocus(metadata: PendingReply): ReviewFocusDto {
  return {
    topic: metadata.topics.map(id => TOPICS[id].ja).join('・') + 'について（仮案）',
    checks: [
      ...metadata.topics.map(id => TOPICS[id].check),
      '仮案は受付・確認待ちの文面です。質問への回答は未完了です',
    ],
  }
}
