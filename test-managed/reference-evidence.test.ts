import { expect, it } from 'vitest'
import { hasBlank } from '../src/managed/reference-blank'
import {
  draftProblems,
  planFromDraft,
  predictReference,
  predictionPrompts,
  PREDICTION_PROMPT_VERSION,
  type PredictionDraftValue,
  type PredictionInputValue,
  type PredictionModel,
} from '../src/managed/reference-prediction'
import { referenceProposal } from '../src/managed/reference-reply'
import { cardTexts, notificationCard } from '../src/managed/line-presentation'
import type { ReferenceProposalDto } from '../src/managed/ui-contracts'

// Synthetic stand-ins for four questions the alpha got wrong or could not answer on 2026-11-02/04. No real
// guest text is used. `asserted` is what the old prompt let the model say with nothing behind it.
const cases = [
  {
    name: 'hair iron',
    language: 'en' as const,
    question: 'Do you have a hair iron?',
    rule: 'ヘアアイロンは1つある。',
    fact: 'ヘアアイロンは1つございます。',
    blank: 'ヘアアイロンは【ございます／ございません】。',
    asserted: 'ヘアアイロンはございません。',
    complete: true,
  },
  {
    name: 'early check-in',
    language: 'ja' as const,
    question: '12時から入室できますか？',
    rule: '通常のチェックインは16時から。',
    fact: '通常のチェックインは16時からです。',
    blank: '12時からのご入室は【お受けできます／お受けできません】。',
    asserted: '12時からご入室いただけます。',
    // The rule gives the usual time only; whether this stay can come earlier is the host's call.
    complete: false,
  },
  {
    name: 'luggage',
    language: 'ja' as const,
    question: 'チェックイン前に荷物を預けられますか？',
    rule: '当日11:30以降、スタッフがいれば荷物を玄関に置ける。',
    fact: '当日11:30以降で、スタッフがいる場合は、荷物を玄関でお預かりできます。',
    blank: '午前中の荷物のお預かりは【お受けできます／お受けできません】。',
    asserted: '午前中から荷物をお預かりできます。',
    complete: true,
  },
  {
    name: 'tap water',
    language: 'en' as const,
    question: 'Is the tap water safe to drink?',
    rule: '水道水は飲める。',
    fact: '水道水はそのままお飲みいただけます。',
    blank: '水道水は【お飲みいただけます／お飲みいただけません】。',
    asserted: '水道水はお飲みいただけません。',
    complete: true,
  },
]
type Case = (typeof cases)[number]

const comparisons = ['request', 'condition', 'assumption', 'language', 'concreteness'].map(axis => ({
  axis,
  sourceJa: '元依頼',
  answerJa: '対応案',
  matched: true,
  noteJa: '',
}))
const audit = (d: PredictionDraftValue, changes: Record<string, unknown> = {}, latestGuestMessage = '') => ({
  partAudits: d.replyParts.map((p, i) => ({
    part: i + 1,
    latestGuestQuote: p.use === 'courtesy' ? '' : latestGuestMessage,
    unverifiedJa: p.use === 'proposal' ? [p.textJa.slice(0, 20)] : [],
  })),
  comparisons,
  revisedPlan: null,
  issuesJa: [],
  requestsCovered: true,
  actorsAndStagesCorrect: true,
  assumptionsDisclosed: true,
  substantive: true,
  ...changes,
})
// Translation keeps every number, as a faithful one would; the blind reading back returns the Japanese it came from.
const english = (partsJa: string[], written: Map<string, string>) => ({
  partsNative: partsJa.map((p, i) => {
    const sentence = `Sentence ${i + 1}` + (p.normalize('NFKC').match(/\d+/g) ?? []).map(n => ` ${n}`).join('')
    written.set(sentence, p)
    return sentence
  }),
})
const withQuotes = (review: unknown, plan: PredictionDraftValue, latestGuestMessage: string) => {
  const result = review as ReturnType<typeof audit>
  return {
    ...result,
    partAudits: result.partAudits.map((part, i) => ({
      ...part,
      latestGuestQuote: plan.replyParts[i]?.use === 'courtesy' ? '' : latestGuestMessage,
    })),
  }
}
function fake(draft: PredictionDraftValue, reviews: ((plan: PredictionDraftValue) => unknown)[] = []) {
  const calls: string[] = []
  const written = new Map<string, string>()
  const client: PredictionModel = async r => {
    calls.push(r.stage)
    const { plan, latestGuestMessage } = r.payload as { plan?: PredictionDraftValue; latestGuestMessage: string }
    const value =
      r.stage === 'generate'
        ? draft
        : r.stage === 'review'
          ? withQuotes(reviews.shift()?.(plan!) ?? audit(plan!), plan!, latestGuestMessage)
          : r.stage === 'backtranslate'
            ? { partsJa: (r.payload as { partsNative: string[] }).partsNative.map(n => written.get(n) ?? n) }
            : english((r.payload as { partsJa: string[] }).partsJa, written)
    return { finishReason: 'stop', text: JSON.stringify(value) }
  }
  return { calls, client }
}
const courtesy = { textJa: 'お問い合わせありがとうございます。', use: 'courtesy' as const, factSourceIds: [] }
const proposal = (textJa: string) => ({ textJa, use: 'proposal' as const, factSourceIds: [] })
const check = (
  sentenceJa: string,
  basis: 'general_guess' | 'past_answer' | 'current_rule' = 'general_guess',
  sourceIds: string[] = [],
) => ({
  sentenceJa,
  labelJa: '今回の可否',
  kind: 'availability' as const,
  basis,
  sourceIds,
  scope: 'this_case' as const,
  reasonJa: '根拠がなく、推測していない。今回は未確認。',
})
const draftOf = (
  parts: PredictionDraftValue['replyParts'],
  checks: PredictionDraftValue['checks'],
): PredictionDraftValue => ({
  summaryJa: '質問に答える。',
  requestsJa: ['質問に答える'],
  knownFacts: [],
  replyParts: [courtesy, ...parts],
  checks,
})
const inputOf = (c: Case, source: PredictionInputValue['sources'][number] | null): PredictionInputValue => ({
  language: c.language,
  latestGuestMessage: c.question,
  previousTurns: [],
  sources: source ? [source] : [],
})
const run = (input: PredictionInputValue, m: ReturnType<typeof fake>) =>
  predictReference(input, 'a'.repeat(43), m.client, { isCurrent: async () => true })
const cardOf = (reference: ReferenceProposalDto | null) =>
  notificationCard({
    reference,
    origin: 'https://app.example.test',
    inboxId: '88888888-8888-4888-8888-888888888888',
    propertyName: 'Synthetic',
    receivedAt: 1,
    reason: 'semantic_faq_missing',
    urgent: false,
    draft: '',
    draftAllowed: false,
    ready: false,
    handledAction: true,
  })
type Card = ReturnType<typeof cardOf>
const copies = (card: Card) =>
  card.contents.footer.contents.flatMap(b =>
    b.type === 'button' && b.action.type === 'clipboard' ? [b.action.clipboardText] : [],
  )
const buttons = (card: Card) =>
  card.contents.footer.contents.flatMap(b => (b.type === 'button' ? [b.action.label] : []))
const textOf = (card: Card) => cardTexts(card.contents.body).join('\n')

it.each(cases)(
  '$name: a rule of the property gives a reply the host can copy where it answers the whole question',
  async c => {
    const input = inputOf(c, { id: 's1', kind: 'current_rule', text: c.rule })
    const parts = [
      { textJa: c.fact, use: 'known_fact' as const, factSourceIds: ['s1'] },
      ...(c.complete ? [] : [proposal(c.blank)]),
    ]
    const m = fake(draftOf(parts, c.complete ? [] : [check(c.blank)]))
    const out = await run(input, m)
    expect(out.status).toBe('candidate')
    const reference = referenceProposal(out)!
    const card = cardOf(reference)
    expect(reference.replyJa).toContain(c.fact)
    if (c.complete) {
      expect(reference.assumptions).toEqual([])
      expect(hasBlank(reference.replyJa)).toBe(false)
      // Copied as is, in the guest's language when it is not Japanese.
      expect(copies(card)).toEqual([c.language === 'ja' ? reference.replyJa : reference.replyNative])
      expect(copies(card)[0]).not.toBe('')
      expect(JSON.stringify(card.contents.header)).toContain('物件情報に基づく返信案')
      expect(textOf(card)).not.toContain('未確認')
    } else {
      expect(hasBlank(reference.replyJa)).toBe(true)
      expect(copies(card)).toEqual([])
      expect(textOf(card)).toContain('推測していない点')
      expect(buttons(card)).toEqual(['空欄を埋めて仕上げる'])
    }
  },
)

it.each(cases)('$name: with no rule the point stays a blank, even when a past answer says it', async c => {
  const past = {
    id: 's1',
    kind: 'past_answer' as const,
    text: `過去のホスト回答（今回の許可ではありません）: ${c.asserted}`,
  }
  const m = fake(draftOf([proposal(c.blank)], [check(c.blank, 'past_answer', ['s1'])]))
  const out = await run(inputOf(c, past), m)
  expect(out.status).toBe('candidate')
  const reference = referenceProposal(out)!
  const card = cardOf(reference)
  expect(hasBlank(reference.replyJa)).toBe(true)
  expect(reference.replyJa).not.toContain(c.asserted)
  expect(copies(card)).toEqual([])
  expect(textOf(card)).toContain('参考返信文（空欄あり）')
  expect(buttons(card)).toEqual(['空欄を埋めて仕上げる'])
  // Filled in Japanese by the host first; only then is it translated.
  expect(m.calls).toEqual(['generate', 'review'])
})

it.each(cases)('$name: a statement with nothing behind it is never offered', async c => {
  for (const source of [null, { id: 's1', kind: 'past_answer' as const, text: `過去のホスト回答: ${c.asserted}` }]) {
    const asserted = draftOf(
      [proposal(c.asserted)],
      [source ? check(c.asserted, 'past_answer', ['s1']) : check(c.asserted)],
    )
    const input = inputOf(c, source)
    expect(draftProblems(asserted, input)).toEqual([expect.stringContaining('言い切っている')])
    const m = fake(asserted)
    const out = await run(input, m)
    expect(out.status).toBe('checks_only')
    expect(out.failure).toBe('invalid_output')
    expect(out.plan).toBeNull()
    expect(referenceProposal(out)).toBeNull()
    expect(JSON.stringify(out)).not.toContain(c.asserted)
    expect(m.calls).toEqual(['generate', 'review'])
    // The review hands the findings back; a reply that turns the statement into a blank is offered.
    const repaired = draftOf([proposal(c.blank)], [check(c.blank)])
    const fixed = await run(input, fake(asserted, [plan => audit(plan, { revisedPlan: repaired })]))
    expect(fixed.status).toBe('candidate')
    expect(fixed.plan?.replyJa).toContain(c.blank)
    expect(fixed.plan?.replyJa).not.toContain(c.asserted)
  }
})

it('lets a sentence stand without a blank only when a current rule or a host turn is its source', () => {
  const c = cases[1]
  const input = inputOf(c, { id: 's1', kind: 'current_rule', text: c.rule })
  const conditional = draftOf([proposal(c.fact)], [check(c.fact, 'current_rule', ['s1'])])
  expect(draftProblems(conditional, input)).toEqual([])
  const guess = draftOf([proposal(c.fact)], [check(c.fact)])
  expect(draftProblems(guess, input)).toHaveLength(1)
})

it('answers from a known fact instead of asking the host to confirm it', () => {
  // Synthetic stand-in for the 2026-12-08 audit finding: the model put a yes/no blank on a known fact.
  const fact = '当施設は2階建ての一棟貸しの宿泊施設です。'
  const garbled = '当施設は2階建ての一棟貸しの宿泊施設で【ございます／ございません】。'
  const input: PredictionInputValue = {
    language: 'ja',
    latestGuestMessage: 'お部屋はヴィラタイプですか？',
    previousTurns: [],
    sources: [{ id: 's1', kind: 'current_rule', text: '2階建ての一棟貸し。' }],
  }
  const draft = { ...draftOf([proposal(garbled)], [check(garbled)]), knownFacts: [{ textJa: fact, sourceIds: ['s1'] }] }
  const plan = planFromDraft(draft, input)
  expect(plan.replyJa).toBe(courtesy.textJa + fact)
  expect(plan.assumptions).toEqual([])
  expect(plan.replyParts?.[1]).toEqual({ textJa: fact, use: 'known_fact', factSourceIds: ['s1'] })
  // A blank on a different point than the fact stays for the host, and so does one beside an unconfirmed fact.
  const other = '12時からのご入室は【お受けできます／お受けできません】。'
  const early = { ...draftOf([proposal(other)], [check(other)]), knownFacts: [{ textJa: fact, sourceIds: ['s1'] }] }
  expect(planFromDraft(early, input).assumptions).toHaveLength(1)
  const guestSaid = { ...draft, knownFacts: [{ textJa: fact, sourceIds: ['t0'] }] }
  expect(planFromDraft(guestSaid, input).assumptions).toHaveLength(1)
})

it('keeps blanks out of courtesy and known-fact sentences', () => {
  const c = cases[0]
  const input = inputOf(c, { id: 's1', kind: 'current_rule', text: c.rule })
  const hidden = draftOf([{ textJa: c.blank, use: 'known_fact', factSourceIds: ['s1'] }], [])
  expect(draftProblems(hidden, input)).toEqual([expect.stringContaining('空欄がある')])
  const polite = draftOf([], [])
  polite.replyParts[0] = { ...courtesy, textJa: 'ご不明点は【連絡方法】でご連絡ください。' }
  expect(draftProblems(polite, input)).toEqual([expect.stringContaining('空欄がある')])
})

it('recognizes a blank only in its 【 】 form and within a line', () => {
  for (const s of ['【 】', '【】', '【ございます／ございません】', '12時は【お受けできます／お受けできません】。'])
    expect(hasBlank(s)).toBe(true)
  for (const s of [
    '○○',
    '＿＿',
    '[記入]',
    '「ご案内」',
    '【' + 'あ'.repeat(41) + '】',
    '【一行目\n二行目】',
    '12時からご入室いただけます。',
  ])
    expect(hasBlank(s)).toBe(false)
})

it('no longer tells the model to guess, and says to leave an unsupported fact as a blank', () => {
  expect(PREDICTION_PROMPT_VERSION).not.toBe('reference-prediction-parts-20261102-v6')
  const all = predictionPrompts.generate + predictionPrompts.review
  for (const guess of [
    '一番ありそうな返答を選び',
    '一般的に最も自然な具体案',
    '最もありそうな具体的な返答',
    '一般的推測から具体案を提案してよい',
    '肯定・否定の断定調でよい',
    '根拠のない具体案もproposalの文として明示',
    '不明というだけで削除・保留に戻さない',
  ])
    expect(all, guess).not.toContain(guess)
  for (const prompt of [predictionPrompts.generate, predictionPrompts.review]) {
    expect(prompt).toContain('【 】')
    expect(prompt).toContain('空欄')
  }
  expect(predictionPrompts.generate).toContain('他の物件の情報は使わない')
})

it('keeps the usual confirmation note for a reply with a condition but no blank, and does not copy a reply over the LINE limit', async () => {
  const c = cases[1]
  const blank = referenceProposal(
    await run(
      inputOf(c, { id: 's1', kind: 'past_answer', text: c.rule }),
      fake(draftOf([proposal(c.blank)], [check(c.blank, 'past_answer', ['s1'])])),
    ),
  )!
  const conditional = cardOf({ ...blank, replyJa: '16時より前の入室は当日の状況によります。' })
  expect(textOf(conditional)).toContain('未確認の内容を含む案です')
  expect(copies(conditional)).toEqual([])
  expect(buttons(conditional)).toEqual(['確認して返信を仕上げる'])
  const long = cardOf({ ...blank, assumptions: [], replyPartsJa: [], replyJa: 'あ。'.repeat(600), language: 'ja' })
  expect(copies(long)).toEqual([])
  expect(textOf(long)).toContain('下のボタンから全文を開けます')
  expect(JSON.stringify(long.contents.header)).toContain('物件情報に基づく返信案')
  expect(buttons(long)).toEqual(['返信案の全文を開く'])
})
