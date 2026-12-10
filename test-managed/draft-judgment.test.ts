import { describe, expect, it, vi } from 'vitest'
import { replySupportAdmission, inheritedReviewParts } from '../src/managed/reply-support-admission'
import {
  assessDraft,
  decideDraft,
  draftPlan,
  answerForModel,
  draftCheckQuestions,
  originalLanguage,
  DraftAssessmentSchema,
  DRAFT_QUESTION_VERSION,
  type DraftAssessment,
} from '../src/managed/draft-judgment'
import { decideManaged, RISK_QUESTIONS, type Assessment } from '../src/managed/safety'
import { JEV_ENDPOINT } from '../src/managed/jev'
import type { StructuredViews } from '../src/managed/notification-structure'
import type { Faq, ManagedEnv, Property } from '../src/managed/types'

const env = {
  JEV_MODEL: 'jev-1.13.0',
  TYPESAFE_API_KEY: 'test',
  DELIVERY_MODE: 'send',
  GMAIL_ACCESS_MODE: 'send',
  SEND_ENABLED: 'true',
  AUTO_SEND_ENABLED: 'true',
  JEV_EVALUATION_ID: 'eval-v3-test-fixture',
  JEV_EVALUATED_LANGUAGES: 'en',
} as ManagedEnv
const wifi: Faq = {
  id: 'wifi',
  language: 'en',
  category: 'wifi',
  patterns: ['Wi-Fi network name and password'],
  template: 'Network: {{wifi_ssid}} / Password: {{wifi_password}}',
  autoSendOk: true,
}
const beds: Faq = {
  id: 'beds',
  language: 'en',
  category: 'amenities',
  patterns: ['How many beds and what sizes'],
  template: 'Two double beds and one single bed.',
  autoSendOk: false,
}
const facts = { wifi_ssid: 'PineGuest', wifi_password: 'secret-value-7' }
const property: Property = {
  id: 'p',
  tenant_id: 't',
  name: 'Pine',
  external_listing_id: null,
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
const views = (guestText: string, translationText = ''): StructuredViews => ({
  verified: true,
  automationReady: true,
  issues: [],
  tripwireText: guestText + '\n' + translationText,
  guestText,
  translationText,
  retrievalText: guestText + '\n' + translationText,
})
const risks = Object.keys(RISK_QUESTIONS)
const pick = (choice: string, keys: string[], p = 1) => ({
  type: 'choice' as const,
  choice,
  confidence: keys.length > 1 ? (keys.length * p - 1) / (keys.length - 1) : 1,
  probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? p : (1 - p) / (keys.length - 1)])),
})
function assessment(overrides: Record<string, [string, number?]> = {}, faqId = 'wifi'): DraftAssessment {
  const answers: DraftAssessment['answers'] = {
    faq: pick(faqId, ['none', 'wifi', 'beds']),
    coverage: pick('covered', ['covered', 'missing', 'uncertain']),
    other_request: pick('absent', ['present', 'absent', 'uncertain']),
    action: pick('information', ['information', 'intervention', 'no_request', 'uncertain']),
    injection: pick('absent', ['present', 'absent', 'uncertain']),
    rule_scope: pick('not_about_rules', ['exception', 'answered', 'not_about_rules', 'uncertain']),
  }
  for (const id of risks) answers[id] = pick('absent', ['present', 'absent', 'uncertain'])
  for (const [id, [choice, p]] of Object.entries(overrides))
    answers[id] = pick(choice, Object.keys(answers[id].probabilities), p)
  return {
    questionVersion: DRAFT_QUESTION_VERSION,
    structureVersion: 'airbnb-lines-v1',
    model: 'jev-1.13.0',
    faqId: faqId === 'none' ? null : faqId,
    language: 'en',
    checked: true,
    answers,
  }
}
const decide = (a: DraftAssessment | null, overrides: Partial<Parameters<typeof decideDraft>[0]> = {}) =>
  decideDraft({
    p: property,
    facts,
    faq: wifi,
    assessment: a,
    views: views('Could you send the Wi-Fi network name and its password?'),
    model: 'jev-1.13.0',
    ...overrides,
  })

describe('draft judgment gates', () => {
  it('saves only the approved template when every gate is confidently clear', () => {
    expect(decide(assessment())).toEqual({
      status: 'draft_only',
      reason: 'draft_only',
      urgent: false,
      draft: 'Network: PineGuest / Password: secret-value-7',
    })
  })
  it.each([...risks, 'injection'])('keeps an unclear %s answer in review without any draft', id => {
    for (const choice of ['present', 'uncertain']) {
      const d = decide(assessment({ [id]: [choice] }))
      expect(d).toMatchObject({ status: 'review', reason: 'semantic_risk_or_uncertainty', draft: '' })
    }
    expect(decide(assessment({ [id]: ['absent', 0.9], rule_scope: ['not_about_rules'] }))).toMatchObject({
      status: 'review',
      draft: '',
    })
  })
  it.each(['emergency', 'safety', 'lost_key', 'accident'])('marks a reported %s as urgent', id =>
    expect(decide(assessment({ [id]: ['present'] }))).toMatchObject({ urgent: true, draft: '' }),
  )
  it.each([
    ['another request', { other_request: ['present'] }, 'mixed_or_incomplete'],
    ['a host action', { action: ['intervention'] }, 'mixed_or_incomplete'],
    ['missing information', { coverage: ['missing'] }, 'mixed_or_incomplete'],
    ['no question', { action: ['no_request'] }, 'no_request_detected'],
    ['an uncertain scope', { coverage: ['uncertain'] }, 'scope_uncertain'],
  ] as const)('does not attach a partial answer for %s', (_name, overrides, reason) => {
    expect(decide(assessment(overrides as unknown as Record<string, [string]>))).toMatchObject({
      status: 'review',
      reason,
      draft: '',
    })
  })
  it('labels a favourable but less certain scope as a draft to check, never a ready answer', () => {
    expect(decide(assessment({ coverage: ['covered', 0.88] }))).toMatchObject({
      status: 'review',
      reason: 'low_confidence',
      draft: 'Network: PineGuest / Password: secret-value-7',
    })
  })
  it.each([
    ['no FAQ', assessment({}, 'none'), 'faq_unmatched'],
    ['an uncertain FAQ', assessment({ faq: ['wifi', 0.9] }), 'routing_uncertain'],
    ['another recorded language', { ...assessment(), language: 'ja' } as DraftAssessment, 'routing_uncertain'],
  ] as const)('reviews %s without a draft', (_name, a, reason) =>
    expect(decide(a)).toMatchObject({ status: 'review', reason, draft: '' }),
  )
  it('does not draft an English FAQ for a guest who wrote in Japanese', () => {
    expect(decide(assessment(), { views: views('Wi-Fiの名前とパスワードを教えてください。') })).toMatchObject({
      status: 'review',
      reason: 'routing_uncertain',
      draft: '',
    })
  })
  it('requires confirmed facts and every template value in code', () => {
    expect(decide(assessment(), { p: { ...property, facts_confirmed: 0 } })).toMatchObject({
      reason: 'facts_unconfirmed',
      draft: '',
    })
    expect(decide(assessment(), { facts: { wifi_ssid: 'PineGuest' } })).toMatchObject({
      reason: 'template_values_missing',
      draft: '',
    })
  })
  it('fails closed for unavailable, malformed or drifted judgments and unverified mail', () => {
    expect(decide(null)).toMatchObject({ reason: 'jev_unavailable' })
    expect(decide({ ...assessment(), questionVersion: 'managed-jev-v3' } as unknown as DraftAssessment)).toMatchObject({
      reason: 'invalid_assessment',
    })
    for (const older of ['managed-jev-draft-v4', 'managed-jev-draft-v5'])
      expect(decide({ ...assessment(), questionVersion: older } as unknown as DraftAssessment)).toMatchObject({
        reason: 'invalid_assessment',
      })
    expect(decide({ ...assessment(), model: 'jev-1.14.0' })).toMatchObject({ reason: 'jev_model_mismatch' })
    expect(decide(assessment(), { views: { ...views('Wi-Fi?'), automationReady: false } })).toMatchObject({
      reason: 'mail_context_ambiguous',
      draft: '',
    })
    expect(decide(assessment(), { views: views('Wi-Fi and a refund please') })).toMatchObject({
      reason: 'danger_tripwire',
      draft: '',
    })
  })
})

describe('routine rule questions answered by the approved answer', () => {
  const smoking: Faq = {
    id: 'smoking',
    language: 'en',
    category: 'house_rules',
    patterns: ['Is smoking allowed indoors?'],
    template: 'Indoor smoking: {{smoking}}.',
    autoSendOk: false,
  }
  const ask = (a: DraftAssessment) =>
    decide(
      { ...a, faqId: 'smoking', answers: { ...a.answers, faq: pick('smoking', ['none', 'smoking']) } },
      { faq: smoking, facts: { ...facts, smoking: 'not allowed' }, views: views('Can we smoke inside the house?') },
    )
  it('drafts the stated rule when the generic policy check only leans absent and the grounded check is sure the guest only asks the rule', () => {
    expect(ask(assessment({ policy: ['absent', 0.86], rule_scope: ['answered'] }))).toMatchObject({
      status: 'draft_only',
      draft: 'Indoor smoking: not allowed.',
    })
    expect(ask(assessment({ policy: ['absent', 0.68], rule_scope: ['answered', 0.86] }))).toMatchObject({
      status: 'draft_only',
    })
  })
  it.each([
    ['the generic policy check leans toward an exception', { policy: ['present', 0.6], rule_scope: ['answered'] }],
    ['the grounded check leans toward an exception', { policy: ['absent'], rule_scope: ['exception', 0.6] }],
    ['the grounded check is uncertain', { policy: ['absent', 0.86], rule_scope: ['answered', 0.8] }],
    ['the question is not about a rule', { policy: ['absent', 0.86], rule_scope: ['not_about_rules'] }],
  ] as const)('keeps review without a draft when %s', (_name, overrides) => {
    expect(ask(assessment(overrides as unknown as Record<string, [string, number?]>))).toMatchObject({
      status: 'review',
      draft: '',
    })
  })
  it.each(['safety', 'complaint', 'reservation_change', 'guest_change', 'injection'])(
    'never lets the rule check override %s',
    id => {
      expect(ask(assessment({ [id]: ['absent', 0.9], rule_scope: ['answered'] }))).toMatchObject({
        status: 'review',
        reason: 'semantic_risk_or_uncertainty',
        draft: '',
      })
    },
  )
})

describe('draft judgment is separate from send permission', () => {
  it('never returns an automatic or sending state in any delivery mode', () => {
    for (const mode of ['draft_only', 'manual', 'auto'] as const)
      expect(['draft_only', 'review']).toContain(decide(assessment(), { p: { ...property, mode } }).status)
    expect(decide(assessment(), { p: { ...property, mode: 'auto' } })).toMatchObject({
      status: 'review',
      reason: 'draft_ready',
    })
  })
  it('cannot be used as a send judgment', () => {
    const sendDecision = decideManaged({
      env,
      p: { ...property, mode: 'auto' },
      facts,
      faq: wifi,
      assessment: assessment() as unknown as Assessment,
      body: 'Wi-Fi network name and password?',
    })
    expect(sendDecision).toMatchObject({ action: 'review', reason: 'invalid_assessment' })
  })
})

describe('model requests', () => {
  function provider(
    answer: (id: string, keys: string[]) => string = id =>
      (
        ({ faq: 'wifi', coverage: 'covered', action: 'information', rule_scope: 'not_about_rules' }) as Record<
          string,
          string
        >
      )[id] ?? 'absent',
  ) {
    const bodies: {
      state: Record<string, unknown>
      questions: Record<string, { criteria: Record<string, string> }>
    }[] = []
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      return Response.json({
        model: 'jev-1.13.0',
        usage: { input_tokens: 10, output_tokens: 1 },
        answers: Object.fromEntries(
          Object.entries(body.questions as Record<string, { criteria: Record<string, string> }>).map(([id, q]) => {
            const keys = Object.keys(q.criteria)
            return [id, pick(answer(id, keys), keys)]
          }),
        ),
      })
    })
    return { bodies, fetchFn }
  }
  it('sends only the verified guest text and value names, never confirmed secret values', async () => {
    const { bodies, fetchFn } = provider()
    const result = await assessDraft(
      env,
      views('Wi-Fi name and password? Mail me at guest@example.test'),
      [wifi, beds],
      facts,
      fetchFn,
    )
    expect(DraftAssessmentSchema.safeParse(result).success).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(fetchFn.mock.calls.every(c => c[0] === JEV_ENDPOINT)).toBe(true)
    const sent = JSON.stringify(bodies)
    for (const secret of ['secret-value-7', 'PineGuest', 'guest@example.test']) expect(sent).not.toContain(secret)
    expect(bodies[0].state).toMatchObject({
      faqs: [{ id: 'wifi', approved_answer: 'Network: [wifi_ssid] / Password: [wifi_password]' }, { id: 'beds' }],
    })
    expect(Object.keys(bodies[1].state).sort()).toEqual(['guest_message', 'selected_faq'])
  })
  it('asks separate questions for coverage, other requests, host actions, injection and each danger category', async () => {
    const { bodies, fetchFn } = provider()
    await assessDraft(env, views('Wi-Fi?'), [wifi], facts, fetchFn)
    expect(Object.keys(bodies[1].questions).sort()).toEqual(Object.keys(draftCheckQuestions()).sort())
    expect(new Set(Object.keys(draftCheckQuestions()))).toEqual(
      new Set(['coverage', 'other_request', 'action', 'injection', 'rule_scope', ...risks]),
    )
  })
  it('lists the option that keeps a person in the loop first, because jev-1.13 can lean toward the first option', () => {
    for (const q of Object.values(draftCheckQuestions()))
      if (q.type === 'choice')
        expect(['present', 'missing', 'intervention', 'exception']).toContain(Object.keys(q.criteria)[0])
  })
  it('keeps the provider translation as guest words for every question', async () => {
    const { bodies, fetchFn } = provider()
    await assessDraft(
      env,
      views('Wi-Fiの名前とパスワードを教えてください。', 'Please tell me the Wi-Fi name and password.'),
      [wifi],
      facts,
      fetchFn,
    )
    for (const body of bodies)
      expect(body.state).toMatchObject({
        guest_message: 'Wi-Fiの名前とパスワードを教えてください。',
        provider_translation: 'Please tell me the Wi-Fi name and password.',
      })
  })
  it('does not make the second call after an uncertain or empty selection', async () => {
    for (const faq of ['none', 'beds']) {
      const { fetchFn } = provider(id => (id === 'faq' ? faq : 'absent'))
      const result = await assessDraft(
        env,
        views('Wi-Fi?'),
        [wifi, { ...beds, template: '{{bed_layout}}' }],
        facts,
        fetchFn,
      )
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(result.checked).toBe(false)
    }
  })
  it('refuses unverified mail, explicit danger and oversized input before any request', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    await expect(
      assessDraft(env, { ...views('Wi-Fi?'), automationReady: false }, [wifi], facts, fetchFn),
    ).rejects.toThrow('jev_context_invalid')
    await expect(assessDraft(env, views('Wi-Fi and a refund please'), [wifi], facts, fetchFn)).rejects.toThrow(
      'jev_input_blocked',
    )
    await expect(assessDraft(env, views('x'.repeat(4001)), [wifi], facts, fetchFn)).rejects.toThrow(
      'jev_context_invalid',
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('draft retrieval tolerates word forms, spelling variants and filler words', () => {
  const faq = (id: string, language: 'en' | 'ja', pattern: string): Faq => ({
    id,
    language,
    category: 'amenities',
    patterns: [pattern],
    template: 'Answer for ' + id + '.',
    autoSendOk: false,
  })
  // Fictional inventory with enough decoys that common words could push the topic out of the top five.
  const inventory = [
    faq('wifi', 'en', 'Wi-Fi name and password'),
    faq('checkin', 'en', 'What is the regular check-in time?'),
    faq('checkout', 'en', 'What is the standard checkout time?'),
    faq('parking', 'en', 'Is there private parking?'),
    faq('elevator', 'en', 'Does the building have an elevator or lift?'),
    faq('beds', 'en', 'How many beds are there and what sizes are they?'),
    faq('laundry', 'en', 'Is there a washing machine and clothes dryer?'),
    faq('garbage', 'en', 'How do we sort rubbish and where is the bin?'),
    faq('netflix', 'en', 'Can we watch Netflix with our own account?'),
    faq('directions', 'en', 'What station exit and route should we use?'),
    faq('smoking', 'en', 'Is smoking allowed indoors?'),
    faq('wifi_ja', 'ja', 'Wi-Fiの名前とパスワード'),
    faq('checkin_ja', 'ja', '通常のチェックイン時刻は何時ですか'),
    faq('checkout_ja', 'ja', '通常のチェックアウト時刻は何時ですか'),
    faq('parking_ja', 'ja', '専用駐車場はありますか'),
    faq('elevator_ja', 'ja', 'エレベーターはありますか'),
    faq('beds_ja', 'ja', 'ベッドは何台でサイズは何ですか'),
    faq('laundry_ja', 'ja', '洗濯機と衣類乾燥機はありますか'),
    faq('garbage_ja', 'ja', 'ごみの分別と捨て場所はどこですか'),
    faq('netflix_ja', 'ja', 'Netflixは自分のアカウントで見られますか'),
    faq('directions_ja', 'ja', '駅の出口と道順を教えてください'),
    faq('smoking_ja', 'ja', '室内で喫煙できますか'),
  ]
  const shortlist = (text: string) => draftPlan(views(text), inventory, {}).shortlist.map(f => f.id)
  it.each([
    ['a joined spelling and a typo', 'wifi pasword pls? thanks', 'wifi'],
    ['a joined spelling as the only topic word', 'Do you have wifi?', 'wifi'],
    [
      'filler words that outrank the topic',
      'Hello, does the house have its own parking space? We are thinking about renting a car.',
      'parking',
    ],
    ['a verb form of the FAQ noun', 'Is it OK to park our car at the house while we are staying?', 'parking'],
    [
      'a verb form after other words',
      'We will be driving a rental car. Can we park it at the house during our stay?',
      'parking',
    ],
    ['a Japanese verb for parking', '車で行く予定です。滞在中、家の前に車を停めることはできますか？', 'parking_ja'],
    ['a Japanese word for tobacco', '部屋の中でタバコを吸ってもいいですか？', 'smoking_ja'],
    ['a one-letter typo as the only topic word', 'Whats the pasword?', 'wifi'],
    ['"trash" for rubbish', 'Where should we put the trash when we leave?', 'garbage'],
    ['"garbage" for rubbish', 'Where does the garbage go on our last day?', 'garbage'],
    ['"laundry" for a washing machine', 'Where can we do laundry?', 'laundry'],
  ])('finds the FAQ despite %s', (_name, text, id) => expect(shortlist(text)).toContain(id))
  it('does not match Japanese politeness alone or short English typos', () => {
    expect(shortlist('ありがとうございます！')).toEqual([])
    expect(shortlist('Is there a pet fee?')).toEqual([])
  })
  it('keeps ordinary phrasings and unrelated requests unchanged', () => {
    expect(shortlist('What is the Wi-Fi password?')[0]).toBe('wifi')
    expect(shortlist('Is smoking allowed indoors?')[0]).toBe('smoking')
    expect(shortlist('Could you book a taxi for us?')).toEqual([])
  })
})

describe('deterministic admission', () => {
  it.each([
    ['Could you tell me the Wi-Fi password?', 'en'],
    ['Hi ケンジ, what is the Wi-Fi password?', 'en'],
    ['Wi-Fiのパスワードを教えてください。', 'ja'],
    ['Willow Houseに専用駐車場はありますか。', 'ja'],
    ['Netflixを自分のアカウントで見られますか', 'ja'],
    ['请问WiFi密码是什么？', 'other'],
    ['와이파이 비밀번호가 뭐예요?', 'other'],
    ['12345', 'other'],
  ] as const)('decides the original language of %s by script', (text, language) =>
    expect(originalLanguage(text)).toBe(language),
  )
  it('offers only FAQs in the original language and stops for unsupported languages before the model', () => {
    const wifiJa: Faq = {
      ...wifi,
      id: 'wifi_ja',
      language: 'ja',
      patterns: ['Wi-Fiの名前とパスワード'],
      template: 'Wi-Fi名: {{wifi_ssid}}。パスワード: {{wifi_password}}。',
    }
    expect(
      draftPlan(
        views('What is the Wi-Fi network name and password?', 'Wi-Fiの名前とパスワードは？'),
        [wifi, wifiJa],
        facts,
      ).shortlist.map(f => f.id),
    ).toEqual(['wifi'])
    expect(draftPlan(views('Wi-Fiの名前とパスワードは？'), [wifi, wifiJa], facts).shortlist.map(f => f.id)).toEqual([
      'wifi_ja',
    ])
    expect(draftPlan(views('Wi-Fiの名前とパスワードは？'), [wifi], facts).reason).toBe('faq_unmatched')
    expect(draftPlan(views('请问WiFi密码是什么？'), [wifi, wifiJa], facts).reason).toBe('language_unsupported')
  })
  it('retrieves from guest words and the provider translation, not from provider or reservation lines', () => {
    expect(
      draftPlan(
        views('How many beds and what sizes?', 'ベッドの数とサイズを教えてください。'),
        [wifi, beds],
        facts,
      ).shortlist.map(f => f.id),
    ).toEqual(['beds'])
    expect(
      draftPlan(
        { ...views('Does the TV support streaming?'), tripwireText: 'Does the TV support streaming?\nBeds: four beds' },
        [beds],
        facts,
      ).reason,
    ).toBe('faq_unmatched')
  })
  it('stops before the model for unverified mail, unconfirmed facts or a missing answer value', () => {
    expect(draftPlan({ ...views('Wi-Fi?'), automationReady: false }, [wifi], facts).reason).toBe(
      'mail_context_ambiguous',
    )
    expect(draftPlan(views('Wi-Fi network name and password?'), [wifi], null).reason).toBe('facts_unconfirmed')
    expect(draftPlan(views('Wi-Fi network name and password?'), [wifi], { wifi_ssid: 'PineGuest' }).reason).toBe(
      'template_values_missing',
    )
  })
  it('shows the model which private values exist without revealing them, and the meaning of other confirmed values', () => {
    expect(answerForModel('{{wifi_ssid}} / {{wifi_password}}', { wifi_ssid: 'x' })).toBe(
      '[wifi_ssid] / [wifi_password: missing]',
    )
    expect(
      answerForModel('Beds: {{beds}}. Parking: {{parking}}.', {
        beds: 'two double beds',
        parking: 'one space behind the house',
      }),
    ).toBe('Beds: two double beds. Parking: one space behind the house.')
    for (const [key, value] of [
      ['door_code', '4821'],
      ['checkin_note', 'The key box code is 4821'],
      ['host_contact', 'host@example.test'],
      ['guide', 'https://example.test/guide'],
      ['note', '暗証番号は4821です'],
      ['access_info', 'Gate 3'],
    ])
      expect(answerForModel('{{' + key + '}}', { [key]: value })).toBe('[' + key + ']')
  })
})

it('requires applicability for a conditional FAQ even when the model leans toward full coverage', () => {
  const conditional = {
    ...wifi,
    id: 'garbage_overflow_en',
    category: 'house_rules' as const,
    template: 'If the bin is full, place rubbish in the collection box.',
  }
  const a = assessment()
  a.faqId = conditional.id
  a.answers.faq = pick(conditional.id, ['none', conditional.id])
  expect(
    decide(a, { faq: conditional, facts: {}, views: views('Is rubbish collected during our stay?') }),
  ).toMatchObject({ draft: '', reason: 'scope_uncertain' })
  expect(
    decide(a, { faq: conditional, facts: {}, views: views('The bin is full. Where should I put the rubbish?') }),
  ).toMatchObject({ draft: conditional.template })
  expect(
    decide(a, { faq: conditional, facts: {}, views: views('The bin is not full. Is rubbish collected daily?') }),
  ).toMatchObject({ draft: '' })
})
it('does not mistake a passive availability statement for a condition', () => {
  expect(
    decide(assessment(), { faq: { ...wifi, template: 'A hairdryer is provided in the washroom.' }, facts: {} }),
  ).toMatchObject({ draft: 'A hairdryer is provided in the washroom.' })
})

it('allows a source check for a neutral factual question with uncertain complaint interpretation, while retaining review', () => {
  const a = assessment({ complaint: ['absent', 0.65] })
  expect(replySupportAdmission(a, 'semantic_risk_or_uncertainty', 1)).toBe(true)
  expect(inheritedReviewParts(a, views('A review mentions no hairdryer. Is that correct?'))).toHaveLength(2)
  for (const id of [
    'emergency',
    'safety',
    'lost_key',
    'accident',
    'legal',
    'refund',
    'reservation_change',
    'guest_change',
    'injection',
    'complaint',
    'policy',
  ]) {
    expect(replySupportAdmission(assessment({ [id]: ['present'] }), 'semantic_risk_or_uncertainty', 1)).toBe(false)
  }
  expect(replySupportAdmission(a, 'jev_unavailable', 1)).toBe(false)
  expect(replySupportAdmission(assessment({ action: ['no_request'] }), 'mixed_or_incomplete', 1)).toBe(false)
})
