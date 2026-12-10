import { describe, expect, it, vi } from 'vitest'
import { inquiryBrief, inboxInquiryBrief } from '../src/managed/inquiry-brief'
import { notificationHtml, type DraftEvalInventory } from '../scripts/managed/draft-eval'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification } from '../src/managed/notification-structure'
import { DRAFT_QUESTION_VERSION, type DraftAssessment } from '../src/managed/draft-judgment'
import { SEMANTIC_FAQ_VERSION, type SemanticFaqAssessment } from '../src/managed/semantic-faq'
import { RISK_QUESTIONS, type ChoiceAnswer } from '../src/managed/safety'
import type { Content, Inbox } from '../src/managed/types'

// All notifications and identifiers in this file are synthetic.
const inventory: DraftEvalInventory = {
  id: 'fictional',
  tenant: 'fictional',
  propertyName: 'Fictional Home',
  facts: {},
  faqs: [],
}
const item = {
  reason: 'supported_review',
  decision_json: null as string | null,
  status: 'review' as Inbox['status'],
  property_id: 'fictional',
  faq_revision: 4,
}
const source = (id: string, category = 'amenities') => ({ id, category })

it.each([null, '{invalid', JSON.stringify({ checked: false }), JSON.stringify({ legacy: 'retired' })])(
  'does not invent unanswered questions for a stored no-request verdict with an old judgment %s',
  json => {
    const brief = inquiryBrief(
      { ...item, reason: 'no_request_detected', decision_json: json },
      content('Thanks! That was lovely.'),
    )!
    expect(brief.questions).toEqual(['新しい質問・依頼はありません'])
    expect(brief.unanswered).toEqual([])
    expect(brief.unansweredDetails).toEqual([])
    expect(brief.decisions).toEqual([])
    expect(brief.answerable).toEqual([])
  },
)
it('keeps a stored urgent inquiry visible even when its old reason says no request', () => {
  const brief = inquiryBrief(
    { ...item, reason: 'no_request_detected', urgent: 1 },
    content('I cannot get inside. Please help!'),
  )!
  expect(brief.unanswered.length).toBeGreaterThan(0)
})
it('does not claim a request-free message when parsing is uncertain but no no-request verdict exists', () => {
  expect(inquiryBrief(item, { ...content('Please help.'), structure: undefined })?.questions).not.toEqual([
    '新しい質問・依頼はありません',
  ])
})
function content(message: string, translation?: string): Content {
  const input = {
    id: 'fictional',
    inventoryId: 'fictional',
    layout: translation ? ('airbnb_ja_translated' as const) : ('airbnb_ja' as const),
    message,
    translation,
    omittedFactKeys: [],
  }
  const parsed = parseAirbnbEmail({ html: notificationHtml(input, inventory.propertyName) }, { strict: true }),
    body = parsed.contextText!
  return {
    body,
    structure: structureNotification(body.split('\n'), parsed.warnings),
    draft: '',
    subject: '',
    replyTo: '',
    rfcMessageId: '',
    references: '',
    internalDate: 1,
    authenticated: true,
    draftSource: 'none',
  }
}
function support(c: Content, ids: string[], pending: number[] = []): Content {
  return {
    ...c,
    draft: 'A synthetic approved reply.',
    draftSource: 'template',
    replySupport: {
      version: 'reply-evidence-v1',
      propertyId: '00000000-0000-4000-8000-000000000001',
      configRevision: 1,
      factsRevision: 1,
      faqRevision: 4,
      faqIds: ids,
      ...(pending.length ? { reviewParts: pending } : {}),
    },
  }
}
const pick = (choice: string): ChoiceAnswer => ({
  type: 'choice',
  choice,
  confidence: 1,
  probabilities: { [choice]: 1 },
})
function legacy(changes: Record<string, string> = {}): DraftAssessment {
  const answers: DraftAssessment['answers'] = {
    faq: pick('wifi_en'),
    coverage: pick('missing'),
    other_request: pick('present'),
    action: pick('intervention'),
    rule_scope: pick('not_about_rules'),
    injection: pick('absent'),
  }
  for (const risk of Object.keys(RISK_QUESTIONS)) answers[risk] = pick('absent')
  for (const [id, choice] of Object.entries(changes)) answers[id] = pick(choice)
  return {
    questionVersion: DRAFT_QUESTION_VERSION,
    structureVersion: 'airbnb-lines-v1',
    model: 'jev-1.13.0',
    faqId: 'wifi_en',
    language: 'en',
    checked: true,
    answers,
  }
}
function semantic(parts: string[], scope = 'information'): SemanticFaqAssessment {
  const answers: SemanticFaqAssessment['answers'] = {
    request_scope: pick(scope),
    injection: pick('absent'),
    source_0: pick('answers'),
    resolved_scope: pick(scope),
    complete: pick('incomplete'),
    faithful: pick('supported'),
    applicability: pick('match'),
  }
  parts.forEach((choice, i) => (answers['part_' + i] = pick(choice)))
  return {
    version: SEMANTIC_FAQ_VERSION,
    model: 'jev-1.13.0',
    guestLanguage: 'en',
    replyLanguage: 'en',
    contextKey: 'a'.repeat(43),
    catalogIds: ['luggage_storage_en'],
    faqIds: ['luggage_storage_en'],
    partCount: parts.length,
    checked: true,
    answers,
  }
}

describe('a fixed Japanese inquiry brief', () => {
  it('separates ordinary luggage information from an individual early-entry decision', () => {
    const c = support(content('What time can we store luggage? Can we check in early?'), ['luggage_storage_en'], [1])
    const brief = inquiryBrief(item, c, [source('luggage_storage_en', 'checkin')])!
    expect(brief.questions).toEqual(['荷物預かりの時間・条件を知りたい', '通常より早く入室できるか知りたい'])
    expect(brief.answerable).toEqual(['荷物預かりの通常の時間・条件'])
    expect(brief.unanswered).toEqual(['通常より早く入室できるか知りたい'])
    expect(brief.decisions).toEqual(['早期入室の可否を判断'])
    expect(brief).toMatchObject({
      partCount: 2,
      sourceCount: 1,
      delivery: 'unsent',
      deliveryLabel: 'ゲストへのメールは未送信',
    })
  })
  it('does not mistake a disposal FAQ for the location of spare bags', () => {
    const c = support(content('How do we sort rubbish? Where are spare garbage bags?'), ['garbage_sorting_en'], [1])
    const brief = inquiryBrief(item, c, [source('garbage_sorting_en', 'house_rules')])!
    expect(brief.questions).toEqual(['ゴミの分別・捨て場所を知りたい', '予備のゴミ袋の場所・用意を知りたい'])
    expect(brief.answerable).toEqual(['ゴミの分別・捨て場所の案内'])
    expect(brief.decisions).toEqual(['予備のゴミ袋の場所・補充を確認'])
    expect(brief.unanswered).toEqual(['予備のゴミ袋の場所・用意を知りたい'])
  })
  it('distinguishes joining beds and logging out from equipment information', () => {
    const brief = inquiryBrief(item, content('Could you join the beds? Please log out of Netflix on the TV.'))!
    expect(brief.questions).toEqual([
      'ベッドを移動・連結できるか知りたい',
      'テレビのアカウントのログアウト方法・対応を知りたい',
    ])
    expect(brief.decisions).toContain('ベッドの移動・連結の可否を判断')
    expect(brief.answerable).toEqual([])
  })
  it('keeps every unanswered label and makes limited questions and decisions explicit', () => {
    const brief = inquiryBrief(
      item,
      content(
        'Where is Wi-Fi information? Is there an elevator? How many beds are there? What time can we check in? Where can we park?',
      ),
      [],
      2,
    )!
    expect(brief.questions).toHaveLength(2)
    expect(brief.remainingQuestionCount).toBe(3)
    expect(brief.decisions).toHaveLength(2)
    expect(brief.remainingDecisionCount).toBe(3)
    expect(brief.unanswered).toHaveLength(5)
    expect(brief.partCount).toBe(5)
  })
  it('does not silently collapse several questions whose meaning is unknown', () => {
    const brief = inquiryBrief(item, content('What about that? Could you confirm it?'))!
    expect(brief.questions).toEqual(['内容を特定できない質問をアプリで確認（2か所）'])
    expect(brief.unanswered).toEqual(['未回答の質問をアプリで確認（2か所）'])
    expect(brief.partCount).toBe(2)
  })
  it.each(['🙂 thanks!', '謝謝您。', '谢谢你！', '감사합니다!'])(
    'does not count a standalone decorated thank-you as another question: %s',
    thanks => {
      const brief = inquiryBrief(item, content('Can I get the Google Maps link? ' + thanks))!
      expect(brief.questions).toEqual(['物件の住所・地図リンクを知りたい'])
      expect(brief.unanswered).toEqual(['物件の住所・地図リンクを知りたい'])
      expect(brief.partCount).toBe(2)
    },
  )
  it('retains a request in the same part as thanks', () => {
    const brief = inquiryBrief(item, content('Thanks, could we have early check-in?'))!
    expect(brief.questions).toEqual(['通常より早く入室できるか知りたい'])
    expect(brief.decisions).toContain('早期入室の可否を判断')
  })
  it.each([
    'Who collects the rubbish?',
    'ゴミは誰が回収しますか？',
    '請問會有人來收垃圾嗎？',
    '쓰레기는 누가 수거하나요?',
  ])('names collection separately from sorting: %s', message => {
    const c = support(content(message), ['garbage_overflow_en'], [0])
    const brief = inquiryBrief(item, c, [source('garbage_overflow_en', 'house_rules')])!
    expect(brief.questions).toEqual(['ゴミの回収方法・持出し先を知りたい'])
    expect(brief.decisions).toEqual(['通常のゴミ回収方法と持出し先を確認'])
    expect(brief.answerable).toEqual(['ゴミ箱が満杯の場合の捨て場所の案内'])
  })
  it('keeps both sorting and collection when both are requested', () => {
    const brief = inquiryBrief(item, content('How do we sort rubbish and who collects it?'))!
    expect(brief.questions).toEqual(['ゴミの分別・捨て場所を知りたい', 'ゴミの回収方法・持出し先を知りたい'])
  })
  it('counts original parts once and treats unmatched translation coverage conservatively', () => {
    const c = support(
      content(
        'What time can we store luggage? Can we enter early?',
        '荷物は何時に預けられますか？早期入室は可能ですか？',
      ),
      ['luggage_storage_en'],
      [3],
    )
    const brief = inquiryBrief(item, c, [source('luggage_storage_en', 'checkin')])!
    expect(brief.partCount).toBe(2)
    expect(brief.questions).toHaveLength(2)
    expect(brief.unanswered).toHaveLength(2)
  })
  it('uses stored semantic part coverage when a resolution reference is absent', () => {
    const brief = inquiryBrief(
      { ...item, decision_json: JSON.stringify(semantic(['covered', 'pending'], 'decision')) },
      support(content('What time can we store luggage? Can we check in early?'), ['luggage_storage_en']),
      [source('luggage_storage_en', 'checkin')],
    )!
    expect(brief.unanswered).toEqual(['通常より早く入室できるか知りたい'])
    expect(brief.decisions).toEqual(['早期入室の可否を判断'])
  })
  it('reads risks from a valid v6 choice assessment and ignores stale or malformed judgments', () => {
    const c = content('Could you confirm that?')
    expect(
      inquiryBrief(
        { ...item, decision_json: JSON.stringify(legacy({ refund: 'present', guest_change: 'present' })) },
        c,
      )?.decisions,
    ).toEqual(['返金・補償の可否を判断', '人数・来訪者の変更可否を判断', '未回答の質問をアプリで確認'])
    for (const json of [
      '{',
      JSON.stringify({ ...legacy({ refund: 'present' }), questionVersion: 'managed-jev-draft-v5' }),
      JSON.stringify({ answers: { refund: pick('present') } }),
    ]) {
      expect(inquiryBrief({ ...item, decision_json: json }, c)?.decisions).toEqual(['未回答の質問をアプリで確認'])
    }
  })
  it.each([
    ['Does the cot have a mattress protector and sheet?', 'ベビーベッドのシーツ・寝具を知りたい'],
    ['嬰兒床是否提供床單', 'ベビーベッドのシーツ・寝具を知りたい'],
    ['婴儿床有床垫保护垫吗？', 'ベビーベッドのシーツ・寝具を知りたい'],
    ['아기 침대 시트가 있나요?', 'ベビーベッドのシーツ・寝具を知りたい'],
    ['I saw a review: is there a hair dryer?', 'ドライヤーの有無・場所を知りたい'],
    ['是否有吹風機', 'ドライヤーの有無・場所を知りたい'],
    ['헤어 드라이어는 어디에 있나요?', 'ドライヤーの有無・場所を知りたい'],
    ['Can I get the Google map link for the location?', '物件の住所・地図リンクを知りたい'],
    ['這個地址的地圖連結在哪裡？', '物件の住所・地図リンクを知りたい'],
    ['지도 링크를 알려 주세요.', '物件の住所・地図リンクを知りたい'],
    ['What time does the downstairs store close?', '店舗の営業時間を知りたい'],
    ['樓下商店的營業時間是幾點？', '店舗の営業時間を知りたい'],
    ['가게 영업 시간은 몇 시인가요?', '店舗の営業時間を知りたい'],
    ['Is the market within walking distance?', '目的地までの距離・所要時間を知りたい'],
    ['駅まで徒歩で何分ですか？', '目的地までの距離・所要時間を知りたい'],
    ['备用垃圾袋在哪里？', '予備のゴミ袋の場所・用意を知りたい'],
    ['備用垃圾袋在哪裡？', '予備のゴミ袋の場所・用意を知りたい'],
    ['可以提前入住吗？', '通常より早く入室できるか知りたい'],
    ['可以早點入住嗎？', '通常より早く入室できるか知りたい'],
    ['可以延遲退房嗎？', 'チェックアウトを延長できるか知りたい'],
    ['可以寄存行李吗？', '荷物預かりの時間・条件を知りたい'],
    ['와이파이 정보가 있나요?', 'Wi-Fiの接続情報・利用方法を知りたい'],
    ['여분의 쓰레기 봉투는 어디에 있나요?', '予備のゴミ袋の場所・用意を知りたい'],
    ['일찍 체크인 가능할까요?', '通常より早く入室できるか知りたい'],
  ])('maps the explicit known request %s to a fixed Japanese label', (guest, label) => {
    const brief = inquiryBrief(item, content(guest))!
    expect(brief.questions).toEqual([label])
    expect(JSON.stringify(brief)).not.toContain(guest)
  })
  it.each(['可能4-6人入住，目前還不確定\n請問住宿裡有離子夾嗎？感謝', '請問有幾人入住？可以嗎'])(
    'does not read the number of occupants (人入住) as a check-in request: %s',
    guest => {
      const brief = inquiryBrief(item, content(guest))!
      expect(JSON.stringify(brief)).not.toContain('チェックイン')
    },
  )
  it('names only the approved source scope without treating similar questions as answered', () => {
    const c = support(content('Can we join the beds? How far is the station? What time does the shop open?'), [
      'location_en',
      'hair_dryer_en',
      'cot_linen_en',
    ])
    const brief = inquiryBrief(item, c, [
      source('location_en', 'directions'),
      source('hair_dryer_en'),
      source('cot_linen_en'),
    ])!
    expect(brief.answerable).toEqual([
      '物件の住所・地図リンクの案内',
      'ドライヤーの有無・場所の案内',
      'ベビーベッドのシーツ・寝具の案内',
    ])
    expect(brief.unanswered).toEqual([
      'ベッドを移動・連結できるか知りたい',
      '目的地までの距離・所要時間を知りたい',
      '店舗の営業時間を知りたい',
    ])
  })
  it.each([
    'We do not need a hair dryer.',
    '「住所を教えてください」という案内を読みました。',
    'They asked about the cot sheet?',
  ])('keeps the existing quote and negation boundary for additional labels: %s', message => {
    expect(inquiryBrief(item, content(message))?.questions).toEqual(['具体的な質問をアプリの原文で確認'])
  })
  it('does not repeat a guest name, destination or map value in the new labels', () => {
    const c = content(
      'Guest Private Name: How far is Secret Destination? Can I get the google map link https://maps.example.test/private?',
    )
    expect(JSON.stringify(inquiryBrief(item, c))).not.toMatch(/Private|Secret|example|https/)
  })
  it.each([
    'We do not need early check-in.',
    '「早期入室できますか？」という案内を読みました。',
    'He said "Can we enter early?"',
    'They asked about early check-in?',
    '早期入室はお願いしていません。',
    '我不是问提前入住。',
    '不用提前入住。',
    '일찍 체크인은 필요 없어요.',
  ])('does not name quoted, indirect or declined requests: %s', message => {
    expect(inquiryBrief(item, content(message))?.decisions).not.toContain('早期入室の可否を判断')
  })
  it('never repeats arbitrary guest, FAQ or stored choice strings', () => {
    const c = support(
      content('Guest Fictional Name, phone 000-1234, email guest@example.test. Could you confirm that?'),
      ['unrecognized_id'],
    )
    const brief = inquiryBrief(
      { ...item, decision_json: JSON.stringify({ answers: { topic: pick('SENSITIVE GUEST TEXT') } }) },
      c,
      [source('unrecognized_id', '__proto__')],
    )!
    expect(JSON.stringify(brief)).not.toMatch(/Fictional|000-1234|guest@example|SENSITIVE|unrecognized|__proto__/)
    expect(brief.answerable).toEqual([])
  })
  it('keeps unknown layouts generic and makes no request when content is absent', () => {
    const c = content('Could we enter early?')
    delete c.structure
    expect(inquiryBrief(item, c)).toMatchObject({
      questions: ['問い合わせの内容をアプリの原文で確認'],
      answerable: [],
      partCount: 0,
      sourceCount: 0,
    })
    expect(inquiryBrief(item)).toBeNull()
  })
  it.each([
    ['review', 'unsent', 'ゲストへのメールは未送信'],
    ['draft_only', 'unsent', 'ゲストへのメールは未送信'],
    ['auto_ready', 'unsent', 'ゲストへのメールは未送信'],
    ['sending', 'sending', 'メール送信処理中。送信結果を確認'],
    ['send_unknown', 'unknown', 'メールの送信結果は未確認'],
    ['closed', 'closed', '対応済みと記録。メール送信済みとは限りません'],
    ['sent', 'sent', 'メール送信済み'],
  ] as const)('reports delivery status %s faithfully', (status, delivery, deliveryLabel) => {
    expect(inquiryBrief({ ...item, status }, content('Can we enter early?'))).toMatchObject({ delivery, deliveryLabel })
  })
  it('uses the judged FAQ revision and tolerates a failed category lookup', async () => {
    const lookup = vi.fn(async () => {
      throw Error('unavailable')
    })
    const brief = await inboxInquiryBrief(
      item,
      lookup,
      support(content('What time can we store luggage?'), ['luggage_storage_en']),
    )
    expect(lookup).toHaveBeenCalledExactlyOnceWith('fictional', 4, 'luggage_storage_en')
    expect(brief?.answerable).toEqual(['荷物預かりの通常の時間・条件'])
    expect(await inboxInquiryBrief(item, lookup)).toBeNull()
  })
})

it('counts actual requests rather than greeting, compliments and travel background', () => {
  const c = content(
    'Hello Synthetic Host! How are you? We have had a lovely stay. You think of everything! Could you remind us what to do before checkout: cleaning, rubbish and returning the key? Thank you!',
  )
  const b = inquiryBrief(item, c)!
  expect(b.questions).toEqual(['退室前に必要な清掃・ゴミ・鍵などの作業を確認したい'])
  expect(b.unanswered).toEqual(b.questions)
})
it('names a request for obtaining an item without counting the reason for the gift', () => {
  const c = content(
    'Where can I find a folded paper crane? I would like to send one to my teacher. She recently read a moving story. Thank you!',
  )
  const b = inquiryBrief(item, c)!
  expect(b.questions).toEqual(['物品の購入・入手先を知りたい'])
  expect(b.unanswered).toEqual(b.questions)
})
