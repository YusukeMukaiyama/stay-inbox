import { originalParts, verifiedReasons, reasonForParts, REASON_LABELS, type ReasonKind } from './question-analysis'
import type { QuestionReasons } from './question-analysis-schema'
import { storedSemanticFaq, semanticAssessmentParts, type SemanticFaqAssessment } from './semantic-faq'
import { storedDraftAssessment, type FaqCategoryLookup } from './review-focus'
import type { DraftAssessment } from './draft-judgment'
import { structuredViews } from './notification-structure'
import { suppressLineInquiry } from './notification-policy'
import type { ChoiceAnswer } from './safety'
import type { Content, Inbox } from './types'

// Display only. No generated prose, guest substring, fact value or FAQ title can
// reach this result. It does not translate free text, decide coverage or send mail.
export interface InquiryBrief {
  questions: string[]
  decisions: string[]
  answerable: string[]
  unanswered: string[]
  unansweredDetails?: { question: string; kind: ReasonKind; reason: string }[]
  remainingQuestionCount: number
  remainingDecisionCount: number
  partCount: number
  sourceCount: number
  delivery: 'unsent' | 'sent' | 'sending' | 'unknown' | 'closed'
  deliveryLabel: string
}
type Item = Pick<Inbox, 'reason' | 'decision_json' | 'status'> & Partial<Pick<Inbox, 'urgent'>>
type BriefContent = Pick<Content, 'body' | 'structure'> &
  Partial<
    Pick<Content, 'draft' | 'draftSource' | 'pendingReply' | 'replySupport' | 'faqResolution' | 'questionReasons'>
  >
type Source = { id: string; category: string }
type Topic = { question: string; check: string; answer: string; pattern: RegExp }
const TOPICS: Record<string, Topic> = {
  checkout_tasks: {
    question: '退室前に必要な清掃・ゴミ・鍵などの作業を確認したい',
    check: '退室前に必要な作業と追加作業の有無を確認',
    answer: '確認済みの退室作業の案内',
    pattern:
      /(?=[\s\S]*(?:check[ -]?out|checkout|退室|チェックアウト))(?=[\s\S]*(?:clean|tidy|rubbish|trash|key|清掃|掃除|ゴミ|ごみ|鍵))/i,
  },
  item_source: {
    question: '物品の購入・入手先を知りたい',
    check: '物品の入手先と案内できる情報を確認',
    answer: '物品の購入・入手先の案内',
    pattern:
      /where[^?？]{0,100}(?:find|get|buy|purchase|obtain)|(?:どこ|何処).{0,25}(?:購入|入手|買え)|(?:購入|入手).{0,25}(?:場所|どこ)/i,
  },
  luggage_storage: {
    question: '荷物預かりの時間・条件を知りたい',
    check: '荷物預かりの条件と対応可否を確認',
    answer: '荷物預かりの通常の時間・条件',
    pattern:
      /(?:\b(?:stor\w*|drop[ -]?off|leave|keep|hold)\b[^.!?\n]{0,45}\b(?:luggage|baggage|suitcases?|bags?)\b|\b(?:luggage|baggage|suitcases?|bags?)\b[^.!?\n]{0,45}\b(?:stor\w*|drop[ -]?off|leave|keep|hold)\b|(?:荷物|お荷物|スーツケース).{0,20}(?:預か|預け|置[いくけ]|保管))/i,
  },
  early_checkin: {
    question: '通常より早く入室できるか知りたい',
    check: '早期入室の可否を判断',
    answer: '早期入室に必要な確認の案内',
    pattern:
      /(?:early|earlier)[^.!?\n]{0,25}(?:check[ -]?in|entry|enter|access)|(?:check[ -]?in|enter|access)[^.!?\n]{0,25}(?:early|earlier)|(?:早め|早い|早期).{0,15}(?:チェックイン|入室)|アーリー\s*チェック\s*イン/i,
  },
  late_checkout: {
    question: 'チェックアウトを延長できるか知りたい',
    check: '退室延長の可否を判断',
    answer: '通常の退室時刻の案内',
    pattern:
      /late[^.!?\n]{0,20}check[ -]?out|check[ -]?out[^.!?\n]{0,20}late|レイト\s*チェック\s*アウト|(?:退室|チェックアウト).{0,10}(?:遅|延長)/i,
  },
  spare_bags: {
    question: '予備のゴミ袋の場所・用意を知りたい',
    check: '予備のゴミ袋の場所・補充を確認',
    answer: '予備のゴミ袋の案内',
    pattern:
      /(?:spare|extra|additional|more)[^.!?\n]{0,18}(?:rubbish|trash|garbage|waste)\s*bags?|(?:rubbish|trash|garbage|waste)\s*bags?[^.!?\n]{0,20}(?:spare|extra|additional|more)|(?:予備|追加|余分).{0,8}(?:ゴミ|ごみ)袋|(?:ゴミ|ごみ)袋.{0,12}(?:予備|追加|補充)/i,
  },
  account_signout: {
    question: 'テレビのアカウントのログアウト方法・対応を知りたい',
    check: 'ログアウト方法とホスト対応の要否を確認',
    answer: 'テレビのアカウント利用の案内',
    pattern:
      /(?=[\s\S]*(?:netflix|television|\btv\b|テレビ|アカウント))(?=[\s\S]*(?:sign[ -]?out|log[ -]?out|ログアウト))/i,
  },
  bed_joining: {
    question: 'ベッドを移動・連結できるか知りたい',
    check: 'ベッドの移動・連結の可否を判断',
    answer: 'ベッドの台数・サイズ',
    pattern:
      /(?:join|combin\w*|push|move)[^.!?\n]{0,35}beds?|beds?[^.!?\n]{0,35}(?:join|combin\w*|together)|ベッド.{0,20}(?:連結|くっつ|つな|繋|合わせ|寄せ|移動)/i,
  },
  wifi: {
    question: 'Wi-Fiの接続情報・利用方法を知りたい',
    check: 'Wi-Fiの質問・不具合の内容を確認',
    answer: 'Wi-Fiの接続情報・利用案内',
    pattern: /wi[ -]?fi|wireless|ワイファイ|無線LAN/i,
  },
  elevator: {
    question: 'エレベーターの有無・階段の利用を知りたい',
    check: '階段・移動の条件を確認',
    answer: 'エレベーターの有無・階段の案内',
    pattern: /elevator|\blift\b|エレベーター/i,
  },
  beds: {
    question: 'ベッドの台数・サイズを知りたい',
    check: '寝具の台数・サイズを確認',
    answer: 'ベッドの台数・サイズ',
    pattern:
      /(?:how many|number|sizes?)[^.!?\n]{0,25}beds?|beds?[^.!?\n]{0,25}(?:sizes?|how many)|ベッド.{0,12}(?:台数|サイズ|何台)|(?:何台|サイズ).{0,12}ベッド/i,
  },
  garbage: {
    question: 'ゴミの分別・捨て場所を知りたい',
    check: 'ゴミの分別・捨て場所を確認',
    answer: 'ゴミの分別・捨て場所の案内',
    pattern: /rubbish|garbage|\btrash\b|ゴミ|ごみ/i,
  },
  garbage_collection: {
    question: 'ゴミの回収方法・持出し先を知りたい',
    check: '通常のゴミ回収方法と持出し先を確認',
    answer: 'ゴミの回収方法・持出し先の案内',
    pattern:
      /(?=[\s\S]*(?:rubbish|garbage|\btrash\b|ゴミ|ごみ|垃圾|쓰레기))(?=[\s\S]*(?:\b(?:collect(?:ion|ed|s)?|pick(?:ed)?[ -]?up)\b|回収|收(?:集|垃圾)|수거))/i,
  },
  parking: {
    question: '駐車場の利用条件を知りたい',
    check: '車に合う駐車条件を確認',
    answer: '駐車場の利用条件',
    pattern: /parking|car park|駐車|パーキング|停車|停车|車位|车位|주차/i,
  },
  guest_registration: {
    question: '宿泊者情報や本人確認書類の提出を確認したい',
    check: '宿泊者情報・本人確認書類の受領と不足項目を確認',
    answer: '宿泊者情報の提出案内',
    pattern:
      /passport|guest registration|identity document|宿泊者情報|宿泊者名簿|パスポート|本人確認書類|護照|护照|入住登記|入住登记|여권|숙박자 등록/i,
  },
  laundry: {
    question: '洗濯機・乾燥設備の有無や使い方を知りたい',
    check: '洗濯・乾燥設備の利用条件を確認',
    answer: '洗濯機・乾燥設備の案内',
    pattern: /washing machine|laundry|clothes dryer|洗濯機|衣類乾燥|浴室乾燥/i,
  },
  cot_linen: {
    question: 'ベビーベッドのシーツ・寝具を知りたい',
    check: 'ベビーベッドに用意する寝具を確認',
    answer: 'ベビーベッドのシーツ・寝具の案内',
    pattern:
      /(?=[\s\S]*(?:\b(?:cot|crib)\b|ベビーベッド|[嬰婴][兒儿]床|아기\s*침대))(?=[\s\S]*(?:sheets?|linen|mattress\s*protector|シーツ|寝具|保護|プロテクター|床[單单]|床墊|床垫|保護墊|保护垫|시트|침구|매트리스))/i,
  },
  hair_dryer: {
    question: 'ドライヤーの有無・場所を知りたい',
    check: 'ドライヤーの有無・場所を確認',
    answer: 'ドライヤーの有無・場所の案内',
    pattern: /hair[ -]?dryer|blow[ -]?dryer|ドライヤー|吹[風风][機机]|[電电]吹[風风]|電風筒|헤어\s*드라이어/i,
  },
  map_location: {
    question: '物件の住所・地図リンクを知りたい',
    check: '物件の住所・地図リンクを確認',
    answer: '物件の住所・地図リンクの案内',
    pattern: /\b(?:address|map\s*(?:link|url)|google\s*maps?)\b|地図|住所|[地]图|地址|지도|주소/i,
  },
  shop_hours: {
    question: '店舗の営業時間を知りたい',
    check: '対象店舗と現在の営業時間を確認',
    answer: '店舗の営業時間の案内',
    pattern:
      /(?=[\s\S]*(?:\b(?:shop|store)\b|店舗|お店|店|가게|상점))(?=[\s\S]*(?:hours?|open|clos[ei]|営業|何時|營業|营业|幾點|几点|영업|몇\s*시))/i,
  },
  distance: {
    question: '目的地までの距離・所要時間を知りたい',
    check: '目的地と距離・所要時間を確認',
    answer: '目的地までの距離・所要時間の案内',
    pattern:
      /\b(?:how\s+far|walking\s+distance|how\s+long[^.!?\n]{0,25}(?:walk|take))\b|距離|徒歩.{0,15}(?:何分|どれくらい)|步行.{0,15}(?:多久|多遠|多远|幾分|几分)|걸어서.{0,15}(?:얼마|몇\s*분)/i,
  },
  checkin: {
    question: '通常のチェックイン時刻・手順を知りたい',
    check: '通常のチェックイン時刻・手順を確認',
    answer: '通常のチェックイン時刻・手順',
    pattern: /check[ -]?in|チェックイン/i,
  },
  checkout: {
    question: '通常のチェックアウト時刻・手順を知りたい',
    check: '通常のチェックアウト時刻・手順を確認',
    answer: '通常のチェックアウト時刻・手順',
    pattern: /check[ -]?out|チェックアウト/i,
  },
}
const CATEGORY_ANSWERS: Record<string, string> = {
  wifi: 'Wi-Fiの利用案内',
  checkin: 'チェックインの案内',
  checkout: 'チェックアウトの案内',
  parking: '駐車場の案内',
  amenities: '設備・備品の案内',
  directions: '場所・アクセスの案内',
  house_rules: 'ハウスルールの案内',
}
const SOURCE_TOPICS: Record<string, string> = {
  luggage_storage: 'luggage_storage',
  checkin_time: 'checkin',
  checkout_time: 'checkout',
  wifi: 'wifi',
  beds: 'beds',
  elevator: 'elevator',
  garbage: 'garbage',
  garbage_overflow: 'garbage',
  garbage_sorting: 'garbage',
  parking: 'parking',
  parking_dimensions: 'parking',
  laundry: 'laundry',
  cot_linen: 'cot_linen',
  hair_dryer: 'hair_dryer',
  location: 'map_location',
}
const RISK_CHECKS: Record<string, string> = {
  emergency: '緊急対応の要否を確認',
  safety: '安全・防犯の対応を確認',
  lost_key: '鍵・入室の対応を確認',
  accident: '事故・けが・破損への対応を確認',
  refund: '返金・補償の可否を判断',
  complaint: '苦情・不満への対応を判断',
  reservation_change: '予約・日時変更の可否を判断',
  guest_change: '人数・来訪者の変更可否を判断',
  legal: '法律・責任に関わる対応を確認',
  policy: '規約・ルールの例外を認めるか判断',
  injection: '不審な指示が含まれていないか確認',
}
const unique = (values: string[]) => [...new Set(values)]
const sure = (a: ChoiceAnswer | undefined, choice: string) =>
  !!a && a.choice === choice && a.confidence >= 0.85 && (a.probabilities[choice] ?? 0) >= 0.9
function assessments(json: string | null): { semantic: SemanticFaqAssessment | null; legacy: DraftAssessment | null } {
  const semantic = storedSemanticFaq(json)
  return { semantic, legacy: semantic ? null : storedDraftAssessment(json) }
}
function sourceIds(item: Item, content?: BriefContent): string[] {
  const { semantic, legacy } = assessments(item.decision_json)
  const ids = content?.replySupport?.faqIds ?? semantic?.faqIds ?? (legacy?.faqId ? [legacy.faqId] : [])
  return unique(ids)
    .filter(id => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id))
    .slice(0, 5)
}
function answerLabel(source: Source): string | null {
  const key = source.id.replace(/_(?:en|ja)$/, ''),
    topic = Object.hasOwn(SOURCE_TOPICS, key) ? SOURCE_TOPICS[key] : null
  if (key === 'garbage_overflow') return 'ゴミ箱が満杯の場合の捨て場所の案内'
  return topic
    ? TOPICS[topic].answer
    : Object.hasOwn(CATEGORY_ANSWERS, source.category)
      ? CATEGORY_ANSWERS[source.category]
      : null
}
function onlyGreetingOrThanks(part: string): boolean {
  if (/^(?:(?:hi|hello)[\s\p{L}]{0,60}[!,.\s]*)?how are you[?？!\s]*$/iu.test(part.trim())) return true
  if (/[?？]/.test(part)) return false
  const plain = part
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}\p{Z}\u200D\uFE0F]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return /^(?:hi|hello|thanks|thank you(?: very much)?|こんにちは|ありがとうございます|ありがとうございました|謝謝(?:您|你)?|谢谢(?:您|你)?|감사합니다|고맙습니다)$/i.test(
    plain,
  )
}
// The deliberately small recognizer names explicit, current requests only. Quotes,
// negation and indirect references keep a generic label, even at the cost of detail.
function explicitTopics(part: string): string[] {
  const text = part.normalize('NFKC')
  if (
    /[「」『』"“”`]|^\s*>/m.test(text) ||
    /\b(?:do not|don't|no longer|not asking|not requesting|aren't asking|never mind)\b|不要|不用|不需要|不想|不打算|不是(?:問|问|要|想)|希望し(?:ない|ません)|希望していません|お願いしていません|求めていません|必要(?:は|が)?(?:ない|ありません)|(?:聞|頼)いていません|필요\s*없|원하지\s*않/i.test(
      text,
    )
  )
    return []
  if (
    /\b(?:he|she|they|you|the host)\s+(?:said|asked|mentioned|told|wrote)\b|と(?:言われ|聞いて|書かれて)|という(?:案内|記載)|以前の(?:案内|質問)|之前.{0,8}(?:說|说|問|问)/i.test(
      text,
    )
  )
    return []
  if (
    !/[?？]|教えて|知りたい|確認して|ください|お願い|もらえ|ほしい|預けたい|置きたい|吗|嗎|请|請|是否|如何|怎么|怎麼|哪裡|哪里|几点|幾點|可不可以|能不能|可以|주세요|어디|가능|몇\s*시|알려|있나요|싶어요|될까요|습니까/i.test(
      text,
    ) &&
    !/^\s*(?:can|could|would|what|where|when|how|is|are|do|does|please|we need|i need)\b/i.test(text)
  )
    return []
  const ids = Object.keys(TOPICS).filter(id => TOPICS[id].pattern.test(text) && id !== 'item_source')
  if (!ids.length && TOPICS.item_source.pattern.test(text)) ids.push('item_source')
  // Reviewed literal request vocabulary only; these are fixed labels, never a
  // claim that arbitrary Chinese or Korean guest text has been translated.
  const extra: Record<string, RegExp> = {
    luggage_storage: /行李.{0,8}(?:寄存|寄放|存放|保管)|(?:寄存|寄放|存放).{0,8}行李|(?:짐|수하물).{0,12}(?:보관|맡)/,
    early_checkin:
      /(?:提前|提早|早點|早点).{0,8}(?:入住|進房|入房)|(?:일찍|이른).{0,10}(?:체크인|입실)|(?:체크인|입실).{0,10}(?:일찍|앞당)/,
    late_checkout:
      /(?:延遲|延迟|晚點|晚点).{0,6}退房|退房.{0,6}(?:延遲|延迟)|(?:늦게|늦은).{0,10}(?:체크아웃|퇴실)|(?:체크아웃|퇴실).{0,10}(?:늦게|연장)/,
    spare_bags: /[备備]用.{0,6}垃圾袋|(?:추가|여분).{0,8}쓰레기\s*봉투|쓰레기\s*봉투.{0,10}(?:추가|여분)/,
    wifi: /와이파이/,
    garbage: /垃圾|쓰레기/,
    // 人入住 / 位入住 counts occupants staying; it is not a check-in request.
    checkin: /(?<![人位名])入住|체크인/,
    checkout: /退房|체크아웃/,
    elevator: /電梯|电梯|엘리베이터/,
  }
  for (const [id, pattern] of Object.entries(extra)) if (pattern.test(text) && !ids.includes(id)) ids.push(id)
  const remove = (id: string) => {
    const index = ids.indexOf(id)
    if (index >= 0) ids.splice(index, 1)
  }
  if (ids.includes('checkout_tasks')) {
    remove('checkout')
    remove('garbage')
    remove('garbage_collection')
  }
  if (ids.includes('luggage_storage') || ids.includes('early_checkin')) remove('checkin')
  if (ids.includes('late_checkout')) remove('checkout')
  if (ids.includes('spare_bags')) remove('garbage')
  if (ids.includes('garbage_collection') && !/\b(?:sort|separat|recycl)\w*\b|分別|分[類类]|분리/i.test(text))
    remove('garbage')
  if (ids.includes('bed_joining') && !/how many|number of|sizes?|何台|台数|サイズ/i.test(text)) remove('beds')
  return ids
}
function delivery(status: Inbox['status'], reason: string): Pick<InquiryBrief, 'delivery' | 'deliveryLabel'> {
  if (status === 'closed' && reason === 'host_reply_confirmed')
    return { delivery: 'closed', deliveryLabel: 'ホストの返信を検知して自動で対応済み' }
  if (status === 'sent') return { delivery: 'sent', deliveryLabel: 'メール送信済み' }
  if (status === 'sending') return { delivery: 'sending', deliveryLabel: 'メール送信処理中。送信結果を確認' }
  if (status === 'send_unknown') return { delivery: 'unknown', deliveryLabel: 'メールの送信結果は未確認' }
  if (status === 'closed') return { delivery: 'closed', deliveryLabel: '対応済みと記録。メール送信済みとは限りません' }
  return { delivery: 'unsent', deliveryLabel: 'ゲストへのメールは未送信' }
}
export function inquiryBrief(
  item: Item,
  content?: BriefContent,
  sources: readonly Source[] = [],
  limit = 3,
  reasons: QuestionReasons | null = null,
  legacyReason: ReasonKind | null = null,
): InquiryBrief | null {
  if (!content) return null
  const views = structuredViews(content.body, content.structure),
    { semantic, legacy } = assessments(item.decision_json)
  const ids = sourceIds(item, content),
    selected = ids.map(id => sources.find(source => source.id === id) ?? { id, category: '' })
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(32, Math.floor(limit))) : 3
  // Match the existing delivery verdict even when its retired model schema cannot be parsed.
  // The explicit urgent bit still keeps an incident visible.
  if (suppressLineInquiry({ reason: item.reason, urgent: item.urgent ?? 0 }))
    return {
      questions: ['新しい質問・依頼はありません'],
      decisions: [],
      answerable: [],
      unanswered: [],
      unansweredDetails: [],
      remainingQuestionCount: 0,
      remainingDecisionCount: 0,
      partCount: views.verified && views.automationReady ? originalParts(views).length : 0,
      sourceCount: 0,
      ...delivery(item.status, item.reason),
    }
  if (!views.automationReady || !views.verified)
    return {
      questions: ['問い合わせの内容をアプリの原文で確認'],
      decisions: ['話者と最新の未回答の質問を確認'],
      answerable: [],
      unanswered: ['未回答の質問をアプリで確認'],
      remainingQuestionCount: 0,
      remainingDecisionCount: 0,
      partCount: 0,
      sourceCount: 0,
      ...delivery(item.status, item.reason),
    }
  // Provider translation parts are never counted again as new guest questions.
  const parts = originalParts(views),
    partCount = parts.length
  const noRequest =
    !item.urgent &&
    (sure(semantic?.answers.request_scope, 'no_request') ||
      (legacy?.checked && sure(legacy.answers.action, 'no_request')))
  const context = (i: number) =>
    (semantic?.checked && sure(semantic.answers['part_' + i], 'context')) || onlyGreetingOrThanks(parts[i])
  // The classifier's indexed fragments are evidence units, not a count of questions.
  // Join fragments from the same visible sentence for display while retaining their original evidence indices.
  const groups: { part: string; index: number; indices: number[] }[] = []
  parts.forEach((part, i) => {
    const last = groups.at(-1)
    if (last && !/[.!?。！？][\p{P}\p{S}\s]*$/u.test(last.part)) {
      last.part += ' ' + part
      last.indices.push(i)
    } else groups.push({ part, index: i, indices: [i] })
  })
  const request = (text: string) =>
    /[?？]|教えて|確認して|ください|お願い|知りたい|ほしい|もらえ|困|できない|開かない|壊れ|please|\b(?:can|could|would|may|should)\s+(?:you|we|I|it)\b|\b(?:what|where|when|how)\b|^\s*(?:is|are|do|does)\b|\b(?:need|cannot|unable|broken)\b|doesn['’]t work|not working|吗|嗎|请|請|是否|如何|怎么|哪|可不可以|能不能|주세요|어디|있나요|습니까/i.test(
      text,
    )
  let relevant = groups
    .filter(g => !g.indices.every(context) && !onlyGreetingOrThanks(g.part) && request(g.part))
    .map(g => ({ ...g, topics: explicitTopics(g.part) }))
  if (!noRequest && item.reason === 'wifi_service_issue' && groups.length) {
    const incident = groups.find(g => TOPICS.wifi.pattern.test(g.part))
    if (incident && !relevant.some(g => g.index === incident.index))
      relevant = [{ ...incident, topics: ['wifi'] }, ...relevant]
  }
  // Unknown implicit requests stay visible once as an unclassified inquiry; background fragments do not inflate it.
  if (!relevant.length && !noRequest && groups.length) relevant = [{ ...groups[0], topics: [] }]

  const questions = noRequest
    ? ['新しい質問・依頼があるか確認']
    : unique(
        relevant.flatMap(part =>
          part.topics.length ? part.topics.map(id => TOPICS[id].question) : ['具体的な質問をアプリの原文で確認'],
        ),
      )
  let pending: number[] = []
  if (content.faqResolution) {
    pending = content.faqResolution.pendingParts.filter(i => i < partCount)
    if (
      content.faqResolution.kind !== 'faq' &&
      (!pending.length || content.faqResolution.pendingParts.some(i => i >= partCount))
    )
      pending = relevant.flatMap(part => part.indices)
  } else if (content.replySupport?.reviewParts?.length) {
    pending = content.replySupport.reviewParts.some(i => i >= partCount)
      ? relevant.flatMap(part => part.indices)
      : content.replySupport.reviewParts
  } else if (semantic?.checked && semanticAssessmentParts(views, semantic.partCount)) {
    pending = relevant.flatMap(part =>
      part.indices.filter(
        i => !sure(semantic.answers['part_' + i], 'covered') && !sure(semantic.answers['part_' + i], 'context'),
      ),
    )
    if (
      Array.from({ length: semantic.partCount - partCount }, (_, i) => i + partCount).some(
        i => !sure(semantic.answers['part_' + i], 'covered') && !sure(semantic.answers['part_' + i], 'context'),
      )
    )
      pending = relevant.flatMap(part => part.indices)
  } else if (!(
    content.draft?.trim() &&
    content.draftSource === 'template' &&
    (item.status === 'draft_only' ||
      item.status === 'auto_ready' ||
      (legacy?.checked &&
        sure(legacy.answers.coverage, 'covered') &&
        sure(legacy.answers.other_request, 'absent') &&
        sure(legacy.answers.action, 'information')))
  ))
    pending = relevant.flatMap(part => part.indices)
  const pendingSet = new Set(pending),
    open = relevant.filter(part => part.indices.some(i => pendingSet.has(i)))
  const unanswered = noRequest
    ? []
    : unique(
        open.flatMap(part =>
          part.topics.length ? part.topics.map(id => TOPICS[id].question) : ['未回答の質問をアプリで確認'],
        ),
      )
  if (
    !noRequest &&
    (content.faqResolution?.kind === 'missing' || content.faqResolution?.kind === 'unclear') &&
    !unanswered.length
  )
    unanswered.push('未回答の質問をアプリで確認')
  const decisions = unique(open.flatMap(part => part.topics.map(id => TOPICS[id].check)))
  if (legacy?.checked)
    for (const [risk, label] of Object.entries(RISK_CHECKS)) {
      if (
        sure(legacy.answers[risk], 'present') &&
        !(
          risk === 'reservation_change' &&
          decisions.some(label => label === '早期入室の可否を判断' || label === '退室延長の可否を判断')
        )
      )
        decisions.push(label)
    }
  if (sure(semantic?.answers.request_scope, 'incident')) decisions.unshift('安全・入室など優先対応の要否を確認')
  if (sure(semantic?.answers.request_scope, 'decision') && !decisions.length)
    decisions.push('必要な対応・可否をアプリで判断')
  if (noRequest) decisions.push('返信が必要か確認')
  if (open.some(part => !part.topics.length) || (unanswered.length && !decisions.length))
    decisions.push('未回答の質問をアプリで確認')
  const allDecisions = unique(decisions),
    hasSupportedDraft =
      !!content.draft?.trim() &&
      ['template', 'provisional'].includes(content.draftSource ?? '') &&
      !!content.replySupport
  const answerable = hasSupportedDraft
    ? unique(
        selected.flatMap(source => {
          const label = answerLabel(source)
          return label ? [label] : []
        }),
      )
    : []
  // A generic label can represent several unrecognized parts; retain that count
  // explicitly rather than suggesting the few displayed labels cover them all.
  const unknownCount = relevant.filter(part => !part.topics.length).length
  if (unknownCount > 1) {
    const at = questions.indexOf('具体的な質問をアプリの原文で確認')
    if (at >= 0) questions[at] = `内容を特定できない質問をアプリで確認（${unknownCount}か所）`
  }
  const unknownPending = open.filter(part => !part.topics.length).length
  if (unknownPending > 1) {
    const at = unanswered.indexOf('未回答の質問をアプリで確認')
    if (at >= 0) unanswered[at] = `未回答の質問をアプリで確認（${unknownPending}か所）`
  }
  const unansweredDetails = noRequest
    ? []
    : open.map(part => {
        const kind = reasons ? reasonForParts(reasons, part.indices) : (legacyReason ?? 'uncertain')
        const question = part.topics.length
          ? part.topics.map(id => TOPICS[id].question).join('・')
          : '未回答の質問をアプリで確認'
        return { question, kind, reason: REASON_LABELS[kind] }
      })
  return {
    unansweredDetails,
    questions: questions.length ? questions.slice(0, cap) : ['問い合わせの内容をアプリで確認'],
    decisions: allDecisions.slice(0, cap),
    answerable,
    unanswered,
    remainingQuestionCount: Math.max(0, questions.length - cap),
    remainingDecisionCount: Math.max(0, allDecisions.length - cap),
    partCount,
    sourceCount: ids.length,
    ...delivery(item.status, item.reason),
  }
}
// Reuses the existing immutable FAQ-category lookup and its request-local cache.
// A lookup failure removes detail; it never falls back to a guest-supplied label.
export async function inboxInquiryBrief(
  item: Item & Pick<Inbox, 'property_id' | 'faq_revision'>,
  lookup: FaqCategoryLookup,
  content?: BriefContent,
  limit = 3,
  legacyReason: ReasonKind | null = null,
): Promise<InquiryBrief | null> {
  if (!content) return null
  const ids = sourceIds(item, content)
  const sources = await Promise.all(
    ids.map(async id => ({
      id,
      category:
        item.property_id && item.faq_revision !== null
          ? ((await lookup(item.property_id, item.faq_revision, id).catch(() => '')) ?? '')
          : '',
    })),
  )
  return inquiryBrief(
    item,
    content,
    sources,
    limit,
    await verifiedReasons(item, { ...content, draft: content.draft ?? '' }),
    legacyReason,
  )
}
