import { expect, it, vi } from 'vitest'
import {
  predictReference,
  finishPrediction,
  planFromDraft,
  PredictionPlan,
  quotesLatestMessage,
  validatePredictionPlan,
  type PredictionDraftValue,
  type PredictionInputValue,
  type PredictionModel,
} from '../src/managed/reference-prediction'
import { referenceProposal, ReferenceValues } from '../src/managed/reference-reply'
import { notificationCard, cardTexts } from '../src/managed/line-presentation'

const comparisons = ['request', 'condition', 'assumption', 'language', 'concreteness'].map(axis => ({
  axis,
  sourceJa: '元依頼',
  answerJa: '対応案',
  matched: true,
  noteJa: '',
}))

const input: PredictionInputValue = {
  language: 'en',
  latestGuestMessage: 'Could we use the roof garden and check in at 13:00? Is there a fee?',
  previousTurns: [],
  sources: [{ id: 's1', kind: 'past_answer', text: 'For an earlier booking only, 13:00 check-in was free.' }],
}
// The property's own rule is the only source that may state a fact; the one past answer is a hint.
const ruled: PredictionInputValue = {
  ...input,
  sources: [...input.sources, { id: 's2', kind: 'current_rule', text: 'Check-in is from 15:00.' }],
}
// No source states the 13:00 check-in or the roof garden, so both are blanks the host fills in.
const draft = (): PredictionDraftValue => ({
  summaryJa: '屋上庭園の利用、13時の入室と追加料金を知りたい。',
  requestsJa: ['屋上庭園を利用できるか', '13時に入室できるか', '追加料金は必要か'],
  knownFacts: [],
  replyParts: [
    { textJa: 'お問い合わせありがとうございます。', use: 'courtesy', factSourceIds: [] },
    {
      textJa: '13:00からのご入室は【お受けできます／お受けできません】。追加料金は【料金】です。',
      use: 'proposal',
      factSourceIds: [],
    },
    { textJa: '屋上庭園は【ご利用いただけます／ご利用いただけません】', use: 'proposal', factSourceIds: [] },
  ],
  checks: [
    {
      sentenceJa: '屋上庭園は【ご利用いただけます／ご利用いただけません】。',
      labelJa: '屋上庭園の利用可否',
      kind: 'availability',
      reasonJa: '根拠がなく、推測していない。未確認。',
      basis: 'general_guess',
      sourceIds: [],
      scope: 'this_case',
    },
    {
      sentenceJa: '13:00からのご入室は【お受けできます／お受けできません】。追加料金は【料金】です。',
      labelJa: '今回の13時入室の可否と追加料金',
      kind: 'permission',
      reasonJa: '過去の別予約だけの許可があるが、今回の許可ではない。未確認。',
      basis: 'past_answer',
      sourceIds: ['s1'],
      scope: 'this_case',
    },
  ],
})
// Everything is stated by the property's own rule: nothing is left to fill in.
const grounded = (): PredictionDraftValue => ({
  summaryJa: 'チェックインの時刻を知りたい。',
  requestsJa: ['チェックインは何時からか'],
  knownFacts: [{ textJa: 'チェックインは15時から。', sourceIds: ['s2'] }],
  replyParts: [
    { textJa: 'お問い合わせありがとうございます。', use: 'courtesy', factSourceIds: [] },
    { textJa: 'チェックインは15時からです。', use: 'known_fact', factSourceIds: ['s2'] },
  ],
  checks: [],
})
// A reply with nothing to fill in is translated and read back before the host sees it.
const complete = (): PredictionDraftValue => ({
  ...grounded(),
  summaryJa: '13時の入室と追加料金を知りたい。',
  requestsJa: ['13時に入室できるか', '追加料金は必要か'],
  knownFacts: [{ textJa: '今回のご予約は13:00から追加料金なしで入室できる。', sourceIds: ['s2'] }],
  replyParts: [
    { textJa: 'お問い合わせありがとうございます。', use: 'courtesy', factSourceIds: [] },
    { textJa: '今回のご予約は13:00から追加料金なしで入室できます。', use: 'known_fact', factSourceIds: ['s2'] },
  ],
})
const filled = ['13:00からのご入室はお受けできます。追加料金はかかりません。', '屋上庭園はご利用いただけます。']
const audits = (d: PredictionDraftValue) =>
  d.replyParts.map((p, i) => ({
    part: i + 1,
    latestGuestQuote: p.use === 'courtesy' ? '' : input.latestGuestMessage,
    unverifiedJa: p.use === 'proposal' ? [p.textJa.slice(0, 20)] : [],
  }))
const review = (d: PredictionDraftValue, changes: Record<string, unknown> = {}) => ({
  partAudits: audits(d),
  comparisons,
  revisedPlan: null,
  issuesJa: [],
  requestsCovered: true,
  actorsAndStagesCorrect: true,
  assumptionsDisclosed: true,
  substantive: true,
  ...changes,
})
const native = (ja: string) =>
  ja.includes('できません')
    ? 'Check-in from 13:00 is not available this time.'
    : ja.includes('15時')
      ? 'You can check in from 15:00.'
      : ja.includes('13:00')
        ? 'For this booking, you can check in from 13:00 at no extra charge.'
        : ja.includes('屋上')
          ? 'You can also use the roof garden.'
          : 'Thank you for your message.'
// What a blind reader of the fake translator's English writes back in Japanese. An English sentence the fake never
// produced (a damaged translation) is returned as it is: it says nothing the Japanese says.
const written = new Map<string, string>()
const key = 'a'.repeat(43)
function model(d = draft(), reviews: unknown[] = []) {
  const calls: string[] = [],
    payloads: unknown[] = []
  const client: PredictionModel = async r => {
    calls.push(r.stage)
    payloads.push(r.payload)
    const { plan, latestGuestMessage } = r.payload as { plan: PredictionDraftValue; latestGuestMessage: string }
    const value =
      r.stage === 'generate'
        ? d
        : r.stage === 'review'
          ? (reviews.shift() ??
            review(plan, {
              partAudits: audits(plan).map(a => ({
                ...a,
                latestGuestQuote: a.latestGuestQuote ? latestGuestMessage : '',
              })),
            }))
          : r.stage === 'backtranslate'
            ? { partsJa: (r.payload as { partsNative: string[] }).partsNative.map(n => written.get(n) ?? n) }
            : {
                partsNative: (r.payload as { partsJa: string[] }).partsJa.map(ja => {
                  written.set(native(ja), ja)
                  return native(ja)
                }),
              }
    return { finishReason: 'stop', text: JSON.stringify(value) }
  }
  return { calls, payloads, client }
}
const predict = (client: PredictionModel, raw = input) =>
  predictReference(raw, key, client, { isCurrent: async () => true })

it.each([
  'Could we use the roof garden?',
  '您好，請問廚房有刀嗎？我只找到剪刀，謝謝。',
  'Please call the shop and tell me the result here. Can I park?',
])('passes an unseen question to the model without a topic grammar: %s', async text => {
  const m = model()
  const out = await predict(m.client, { ...input, latestGuestMessage: text })
  expect(out.status).toBe('candidate')
  // The blanks are filled in Japanese first, so nothing is translated yet.
  expect(m.calls).toEqual(['generate', 'review'])
})

it('makes every host check the exact reply sentence it confirms, including its deadline and conditions', async () => {
  const out = await predict(model().client)
  const plan = out.plan!
  expect(plan.replyJa).toBe(
    'お問い合わせありがとうございます。13:00からのご入室は【お受けできます／お受けできません】。追加料金は【料金】です。屋上庭園は【ご利用いただけます／ご利用いただけません】。',
  )
  expect(plan.assumptions.map(a => [a.labelJa, a.suggestedJa])).toEqual([
    [
      '今回の13時入室の可否と追加料金',
      '13:00からのご入室は【お受けできます／お受けできません】。追加料金は【料金】です。',
    ],
    ['屋上庭園の利用可否', '屋上庭園は【ご利用いただけます／ご利用いただけません】。'],
  ])
  for (const a of plan.assumptions) expect(plan.replyJa).toContain(a.suggestedJa)
  expect(referenceProposal(out)?.replyPartsJa).toEqual([
    { textJa: 'お問い合わせありがとうございます。', assumptionId: null },
    {
      textJa: '13:00からのご入室は【お受けできます／お受けできません】。追加料金は【料金】です。',
      assumptionId: 'a1',
    },
    { textJa: '屋上庭園は【ご利用いただけます／ご利用いただけません】。', assumptionId: 'a2' },
  ])
})

it('rejects a stored check that the guest reply does not say, or a reply sentence missing from the checks', async () => {
  const plan = planFromDraft(draft(), input)
  expect(() => validatePredictionPlan(plan, input)).not.toThrow()
  const extra = PredictionPlan.parse(structuredClone(plan))
  extra.assumptions.push({ ...extra.assumptions[0], labelJa: '訪問時刻', suggestedJa: '本日中に業者が訪問します。' })
  expect(() => validatePredictionPlan(extra, input)).toThrow('invalid_output')
  const shorter = PredictionPlan.parse(structuredClone(plan))
  shorter.assumptions[0].suggestedJa = '13時から入室可能'
  expect(() => validatePredictionPlan(shorter, input)).toThrow('invalid_output')
  const drifted = PredictionPlan.parse(structuredClone(plan))
  drifted.replyJa += 'ご到着までに設置しておきます。'
  expect(() => validatePredictionPlan(drifted, input)).toThrow('invalid_output')
})

it.each([
  ['a courtesy sentence that hides a promise', 0, ['改めてお調べします']],
  ['a check sentence with nothing left to confirm', 2, []],
])('does not offer a reply when the review finds %s and does not repair it', async (_name, part, unverifiedJa) => {
  const d = draft()
  const partAudits = audits(d)
  partAudits[part].unverifiedJa = unverifiedJa as string[]
  const m = model(d, [review(d, { partAudits })])
  const out = await predict(m.client)
  expect(out.status).toBe('checks_only')
  expect(out.failure).toBe('request_review_failed')
  expect(out.replyNative).toBe('')
  expect(m.calls).not.toContain('translate')
})

it('requires the review to account for every reply sentence in order', async () => {
  for (const partAudits of [audits(draft()).slice(1), audits(draft()).reverse()]) {
    const out = await predict(model(draft(), [review(draft(), { partAudits })]).client)
    expect(out.failure).toBe('request_review_failed')
  }
})

it.each([
  ['a known fact taken from the guest', { use: 'known_fact', factSourceIds: ['t0'] }],
  ['a known fact taken from a one-off past answer', { use: 'known_fact', factSourceIds: ['s1'] }],
  ['a known fact without a source', { use: 'known_fact', factSourceIds: [] }],
  ['a proposal sentence without a check', { use: 'proposal', factSourceIds: [] }],
])('rejects %s', async (_name, change) => {
  const d = draft()
  d.replyParts[0] = { ...d.replyParts[0], ...(change as Partial<PredictionDraftValue['replyParts'][number]>) }
  expect(() => planFromDraft(d, input)).toThrow('invalid_output')
  const out = await predict(model(d).client)
  // A known sentence without a confirmed source that the review leaves unrepaired is removed, never shown.
  if (change.use === 'known_fact') expect(out.plan?.replyJa ?? '').not.toContain('お問い合わせありがとうございます')
  else expect(out.failure).toBe('invalid_output')
})

it('drops a check the reply does not say and keeps one check per sentence without asking the model', async () => {
  const d = draft()
  d.checks.push({ ...d.checks[0], labelJa: '業者の訪問時刻', sentenceJa: '本日中に業者が訪問します。' })
  d.checks.push({ ...d.checks[1], labelJa: '重複' })
  d.replyParts[0].factSourceIds = ['s1']
  const m = model(d)
  const out = await predict(m.client)
  expect(out.status).toBe('candidate')
  expect(m.calls).toEqual(['generate', 'review'])
  expect(out.plan?.assumptions.map(a => a.labelJa)).toEqual(['今回の13時入室の可否と追加料金', '屋上庭園の利用可否'])
  expect(out.plan?.replyParts?.[0].factSourceIds).toEqual([])
})

it('turns a checked courtesy or unsupported sentence into a proposal, and drops a check on a verified rule', () => {
  const d = draft()
  d.replyParts.push(
    { textJa: '通常のチェックインは15時からです。', use: 'known_fact', factSourceIds: ['s2'] },
    { textJa: 'ご不明点は【連絡方法】でご連絡ください。', use: 'courtesy', factSourceIds: [] },
  )
  d.checks.push(
    { ...d.checks[0], sentenceJa: '通常のチェックインは15時からです。' },
    { ...d.checks[0], labelJa: '連絡方法', sentenceJa: 'ご不明点は【連絡方法】でご連絡ください。' },
  )
  const plan = planFromDraft(d, ruled)
  expect(plan.replyParts?.map(p => p.use)).toEqual(['courtesy', 'proposal', 'proposal', 'known_fact', 'proposal'])
  expect(plan.assumptions.map(a => a.labelJa)).toEqual([
    '今回の13時入室の可否と追加料金',
    '屋上庭園の利用可否',
    '連絡方法',
  ])
})

it('sends a draft whose checks do not match its sentences to the review with the findings, and audits the repair', async () => {
  const broken = draft()
  broken.replyParts[0] = { ...broken.replyParts[0], use: 'known_fact', factSourceIds: ['t0'] }
  broken.checks.push({ ...broken.checks[0], sentenceJa: '本日中に業者が訪問します。' })
  const m = model(broken, [review(draft(), { revisedPlan: draft() })])
  const out = await predict(m.client)
  expect(out.status).toBe('candidate')
  expect(m.calls).toEqual(['generate', 'review', 'review'])
  expect((m.payloads[1] as { codeFindingsJa: string[] }).codeFindingsJa).toEqual([
    '文1はknown_factだが、現行ルールか今回のホスト発言の出典がない',
  ])
  expect((m.payloads[1] as { plan: PredictionDraftValue }).plan.checks).toHaveLength(2)
  expect((m.payloads[2] as { codeFindingsJa: string[] }).codeFindingsJa).toEqual([])
  expect(out.plan?.replyJa).not.toContain('本日中')
  // A review that ignores the findings: the sentence called known without a confirmed source is removed and the
  // shorter reply is reviewed again.
  const unrepaired = model(broken)
  const shorter = await predict(unrepaired.client)
  expect(shorter.status).toBe('candidate')
  expect(unrepaired.calls).toEqual(['generate', 'review', 'review'])
  expect(shorter.plan?.replyParts?.map(p => p.use)).toEqual(['proposal', 'proposal'])
  const fine = model()
  await predict(fine.client)
  expect((fine.payloads[1] as { codeFindingsJa: string[] }).codeFindingsJa).toEqual([])
})

it('allows an unconfirmed fact only as a blank, and rejects fake provenance', () => {
  expect(() => planFromDraft(draft(), input)).not.toThrow()
  const d = draft()
  d.checks[1].basis = 'current_rule'
  expect(() => planFromDraft(d, input)).toThrow('invalid_output')
  d.checks[1].basis = 'past_answer'
  d.checks[1].sourceIds = ['s999']
  expect(() => planFromDraft(d, input)).toThrow('invalid_output')
})

it('does not turn guest wishes into confirmed rules', () => {
  const p = planFromDraft(draft(), input)
  p.knownFacts = [{ textJa: '13時から無料で入室できる。', sourceIds: ['t0'] }]
  expect(() => validatePredictionPlan(p, input)).toThrow('invalid_output')
})

it('translates a reply with nothing to fill in sentence by sentence without the original context, and skips Japanese', async () => {
  const m = model(grounded())
  const out = await predict(m.client, ruled)
  expect(m.payloads[2]).toEqual({ language: 'en', partsJa: out.plan!.replyParts!.map(p => p.textJa) })
  expect(out.replyNative).toBe('Thank you for your message. You can check in from 15:00.')
  expect(m.calls).toEqual(['generate', 'review', 'translate', 'backtranslate'])
  // The English is read back into Japanese without the Japanese it came from.
  expect(m.payloads[3]).toEqual({ language: 'en', partsNative: out.plan!.replyParts!.map(p => native(p.textJa)) })
  expect(JSON.stringify(m.payloads[3])).not.toContain('お問い合わせ')
  const ja = model(grounded())
  await predict(ja.client, { ...ruled, language: 'ja' })
  expect(ja.calls).toEqual(['generate', 'review'])
})

it('does not translate a reply that still has blanks, so no translated blank reaches the host', async () => {
  const m = model()
  const out = await predict(m.client)
  expect(m.calls).toEqual(['generate', 'review'])
  expect(out.status).toBe('candidate')
  expect(out.replyNative).toBe('')
})

it.each([
  ['drops a sentence', (parts: string[]) => parts.slice(1)],
  ['drops a time', (parts: string[]) => parts.map(p => p.replace('15:00', 'the afternoon'))],
  ['leaves a part empty', (parts: string[]) => parts.map((p, i) => (i ? p : ' '))],
])('does not offer a translation that %s, but keeps the Japanese reply', async (_name, damage) => {
  const m = model(grounded())
  const client: PredictionModel = async r => {
    const value = await m.client(r)
    if (r.stage !== 'translate') return value
    return { ...value, text: JSON.stringify({ partsNative: damage(JSON.parse(value.text).partsNative) }) }
  }
  const out = await predict(client, ruled)
  expect(out.status).toBe('candidate')
  expect(out.failure).toBeNull()
  expect(out.plan?.replyJa).toContain('チェックインは15時から')
  expect(out.replyNative).toBe('')
})

it('keeps specific checks if the request review fails, without translating a bad draft', async () => {
  const d = draft()
  const m = model(d, [review(d, { requestsCovered: false, issuesJa: ['駐車場の質問が抜けています'] })])
  const out = await predict(m.client)
  expect(out.status).toBe('checks_only')
  expect(out.plan?.assumptions).toHaveLength(2)
  expect(out.replyNative).toBe('')
  expect(m.calls).not.toContain('translate')
})

it('reviews a revised reply again before offering it, and stops if it is still being changed', async () => {
  const original = draft()
  original.replyParts.splice(1, 0, {
    textJa: 'もし見当たらない場合は改めてお調べします。',
    use: 'courtesy',
    factSourceIds: [],
  })
  const corrected = draft()
  const flagged = audits(original)
  flagged[1].unverifiedJa = ['改めてお調べします']
  const m = model(original, [review(original, { partAudits: flagged, revisedPlan: corrected })])
  const out = await predict(m.client)
  expect(out.status).toBe('candidate')
  expect(m.calls).toEqual(['generate', 'review', 'review'])
  expect((m.payloads[2] as { plan: PredictionDraftValue }).plan.replyParts).toHaveLength(3)
  expect(out.plan?.replyJa).not.toContain('改めてお調べします')
  const again = model(original, [
    review(original, { partAudits: flagged, revisedPlan: corrected }),
    review(corrected, { revisedPlan: corrected }),
  ])
  const stopped = await predict(again.client)
  expect(stopped.failure).toBe('request_review_failed')
  expect(again.calls).not.toContain('translate')
})

it('validates the editor revision before using it for the host display and translation', async () => {
  const corrected = draft()
  corrected.checks[1].sourceIds = ['s999']
  const m = model(draft(), [review(draft(), { revisedPlan: corrected })])
  expect((await predict(m.client)).failure).toBe('invalid_output')
})

it('completes the reply only from sentences the host filled in, without another model rewrite', async () => {
  const m = model()
  const record = await predict(m.client)
  expect(m.calls).toEqual(['generate', 'review'])
  await expect(finishPrediction(record, [], m.client)).rejects.toThrow('reference_incomplete')
  // Accepting the sentences as they are would send a 【 】 to the guest.
  const values = record.plan!.assumptions.map(a => a.suggestedJa)
  await expect(finishPrediction(record, values, m.client)).rejects.toThrow('reference_incomplete')
  await expect(finishPrediction(record, [filled[0], values[1]], m.client)).rejects.toThrow('reference_incomplete')
  await expect(finishPrediction(record, [values[0], filled[1]], m.client)).rejects.toThrow('reference_incomplete')
  expect(m.calls).toHaveLength(2)
  const done = await finishPrediction(record, ['今回は13時からの入室はできません', filled[1]], m.client)
  expect(done.replyJa).toBe(
    'お問い合わせありがとうございます。今回は13時からの入室はできません。屋上庭園はご利用いただけます。',
  )
  expect(done.replyJa).not.toContain('追加料金')
  expect(done.replyJa).not.toContain('【')
  expect(m.calls.slice(2)).toEqual(['translate', 'backtranslate'])
  expect(m.payloads[2]).toEqual({
    language: 'en',
    partsJa: [
      'お問い合わせありがとうございます。',
      '今回は13時からの入室はできません。',
      '屋上庭園はご利用いただけます。',
    ],
  })
  expect(done.replyNative).toBe(
    'Thank you for your message. Check-in from 13:00 is not available this time. You can also use the roof garden.',
  )
  const ja = await predict(model().client, { ...input, language: 'ja' })
  expect(await finishPrediction(ja, ['15時からチェックインできます。', filled[1]], m.client)).toEqual({
    replyJa: 'お問い合わせありがとうございます。15時からチェックインできます。屋上庭園はご利用いただけます。',
    replyNative: '',
  })
  expect(() => ReferenceValues.parse({ kind: 'prediction', confirmedAssumptionIds: [], valuesJa: [] })).toThrow()
})

it('completes in Japanese alone when the translation does not match the confirmed Japanese', async () => {
  const m = model()
  const record = await predict(m.client)
  const edited = ['15時からチェックインできます。', filled[1]]
  const expected = {
    replyJa: 'お問い合わせありがとうございます。15時からチェックインできます。屋上庭園はご利用いただけます。',
    replyNative: '',
  }
  // A translation that lost a sentence.
  const dropped: PredictionModel = async () => ({
    finishReason: 'stop',
    text: JSON.stringify({ partsNative: ['Thank you.', 'You can check in from 15:00.'] }),
  })
  expect(await finishPrediction(record, edited, dropped)).toEqual(expected)
  // A translation that moved the time: it reads back as 16:00, not 15:00.
  const wrongTime: PredictionModel = async r => ({
    finishReason: 'stop',
    text: JSON.stringify(
      r.stage === 'translate'
        ? { partsNative: (r.payload as { partsJa: string[] }).partsJa.map(p => native(p).replace('15:00', '4 pm')) }
        : {
            partsJa: (r.payload as { partsNative: string[] }).partsNative.map(n =>
              n.includes('4 pm') ? 'チェックインは午後4時からです。' : (written.get(n) ?? n),
            ),
          },
    ),
  })
  expect(await finishPrediction(record, edited, wrongTime)).toEqual(expected)
  // A translation that cannot be checked because the back-translation failed.
  const unchecked: PredictionModel = async r => {
    if (r.stage === 'backtranslate') throw Error('provider_failed')
    return m.client(r)
  }
  expect(await finishPrediction(record, edited, unchecked)).toEqual(expected)
})

it('does not show or complete a stored reference written before replies were bound to checks', async () => {
  const record = await predict(model().client)
  const old = structuredClone(record)
  delete old.plan!.replyParts
  expect(referenceProposal(old)).toBeNull()
  await expect(finishPrediction(old, filled, model().client)).rejects.toThrow('reference_incomplete')
})

it('stops on stale context, malformed model output and a nonresponsive provider', async () => {
  const m = model()
  expect((await predictReference(input, key, m.client, { isCurrent: async () => false })).failure).toBe('stale_context')
  const malformed: PredictionModel = async () => ({ text: '{"private":"secret@example.test"}', finishReason: 'length' })
  expect((await predict(malformed)).status).toBe('checks_only')
  const hanging: PredictionModel = () => new Promise(() => {})
  const result = await predictReference(input, key, hanging, {
    isCurrent: async () => true,
    timeoutMs: 5,
    totalTimeoutMs: 20,
  })
  expect(result.failure).toBe('timeout')
})
it('keeps an exhausted reference quota distinct from a provider failure, including translation', async () => {
  const limit: PredictionModel = async () => {
    throw Error('quota_exhausted')
  }
  expect(await predict(limit)).toMatchObject({ status: 'checks_only', failure: 'quota_exhausted' })
  const m = model(grounded())
  const translated: PredictionModel = async request => {
    if (request.stage === 'translate' || request.stage === 'backtranslate') throw Error('quota_exhausted')
    return m.client(request)
  }
  expect(await predict(translated, ruled)).toMatchObject({
    status: 'candidate',
    failure: 'quota_exhausted',
    replyNative: '',
  })
})

it('warns that the blanks are not guessed, lists the checks and offers no direct copy', async () => {
  const record = await predict(model().client)
  const card = notificationCard({
    reference: referenceProposal(record),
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
  const text = cardTexts(card.contents.body).join('\n')
  expect(text.indexOf('推測していない点')).toBeLessThan(text.indexOf('参考返信文（空欄あり）'))
  expect(text.indexOf('返信前に確認すること')).toBeLessThan(text.indexOf('参考返信文（空欄あり）'))
  expect(text.split(record.plan!.replyJa)).toHaveLength(2)
  expect(JSON.stringify(card)).not.toContain('clipboard')
  expect(JSON.stringify(card)).not.toContain('対応済みにする')
})

it('labels guest statements as unverified context without promoting them to property rules', async () => {
  const d = draft()
  d.knownFacts = [{ textJa: 'ゲストは13時の入室を希望している。', sourceIds: ['t0'] }]
  const out = await predict(model(d).client)
  expect(out.status).toBe('candidate')
  expect(out.plan?.knownFacts[0].textJa).toBe('ゲストの申告（未検証）：ゲストは13時の入室を希望している。')
  expect(out.plan?.assumptions).toHaveLength(2)
  // Neither an invented ID nor a one-off past answer is shown to the host as referenced information.
  d.knownFacts = [
    { textJa: '架空の根拠', sourceIds: ['t999'] },
    { textJa: '13時の入室は無料。', sourceIds: ['s1'] },
  ]
  expect(planFromDraft(d, input).knownFacts).toEqual([])
  const stored = planFromDraft(draft(), input)
  stored.knownFacts = [{ textJa: '13時の入室は無料。', sourceIds: ['s1'] }]
  expect(() => validatePredictionPlan(stored, input)).toThrow('invalid_output')
})

it('omits redacted private side facts while still rejecting redaction placeholders in the guest reply', async () => {
  const d = draft()
  d.knownFacts = [{ textJa: '連絡先は[number_redacted]', sourceIds: ['t0'] }]
  const out = await predict(model(d).client)
  expect(out.status).toBe('candidate')
  expect(out.plan?.knownFacts).toEqual([])
  d.replyParts[0].textJa = '[redacted]に連絡してください。'
  const bad = await predict(model(d).client)
  expect(bad.status).toBe('checks_only')
  expect(bad.failure).toBe('invalid_output')
})

it('rejects English in the Japanese reply and an incomplete or mismatched comparison even if booleans pass', async () => {
  for (const problem of ['english', 'mismatch', 'missing_axis']) {
    const d = draft()
    if (problem === 'english') {
      d.replyParts.forEach(
        (p, i) => (p.textJa = i ? `Sentence ${i + 1} is in 【English】.` : 'Sentence 1 is in English.'),
      )
      d.checks.forEach(
        c =>
          (c.sentenceJa = c.sentenceJa.includes('屋上')
            ? 'Sentence 3 is in 【English】.'
            : 'Sentence 2 is in 【English】.'),
      )
    }
    const m = model(d, [
      review(d, {
        comparisons: comparisons.map(c => ({
          ...c,
          ...(problem === 'mismatch' && c.axis === 'condition' ? { matched: false } : {}),
          ...(problem === 'missing_axis' ? { axis: 'request' } : {}),
        })),
      }),
    ])
    const out = await predict(m.client)
    expect(out.status).toBe('checks_only')
    expect(out.failure).toBe('request_review_failed')
    expect(out.replyNative).toBe('')
  }
})

// The English is read back into Japanese without the original and compared with it: a translation that moved a
// time, flipped a denial, changed a number or the fee is not shown, and the Japanese reply stands alone.
const second = 'For this booking, you can check in from 13:00 at no extra charge.'
function reading(english: string, japanese: string) {
  const m = model(complete())
  const client: PredictionModel = async r => {
    const value = await m.client(r)
    const body = JSON.parse(value.text)
    if (r.stage === 'translate') body.partsNative = body.partsNative.map((n: string) => (n === second ? english : n))
    if (r.stage === 'backtranslate')
      body.partsJa = (r.payload as { partsNative: string[] }).partsNative.map(n =>
        n === english ? japanese : (written.get(n) ?? n),
      )
    return { ...value, text: JSON.stringify(body) }
  }
  return { m, client }
}
it.each([
  [
    'moves a time',
    'For this booking, you can check in from 14:00 at no extra charge.',
    '今回のご予約は14:00から追加料金なしで入室できます。',
  ],
  [
    'turns the permission around',
    'For this booking, you cannot check in from 13:00, with no extra charge.',
    '今回のご予約は13:00から追加料金なしで入室できません。',
  ],
  [
    'turns the fee around',
    'For this booking, you can check in from 13:00 for an extra fee.',
    '今回のご予約は13:00から別途料金で入室できます。',
  ],
  [
    'changes "from" into "until"',
    'For this booking, you can check in until 13:00 at no extra charge.',
    '今回のご予約は13:00まで追加料金なしで入室できます。',
  ],
  [
    'adds a number',
    'For this booking, up to 3 people can check in from 13:00 at no extra charge.',
    '今回のご予約は3名まで13:00から追加料金なしで入室できます。',
  ],
])('withholds a translation that %s, once it is read back', async (_name, english, japanese) => {
  const { m, client } = reading(english, japanese)
  const out = await predict(client, ruled)
  expect(m.calls).toEqual(['generate', 'review', 'translate', 'backtranslate'])
  expect(out.status).toBe('candidate')
  expect(out.replyNative).toBe('')
  expect(out.plan?.replyJa).toContain('13:00')
})
it('accepts a translation that spells or formats a time differently, because it reads back the same', async () => {
  const english = 'For this booking, you can check in from one in the afternoon at no extra charge.'
  const { client } = reading(english, '今回のご予約は午後1時から追加料金なしで入室できます。')
  const out = await predict(client, ruled)
  expect(out.status).toBe('candidate')
  expect(out.replyNative).toContain('one in the afternoon')
})
it('withholds a translation that cannot be read back, and ends only when the world has changed', async () => {
  const m = model(complete())
  const broken: PredictionModel = async r => {
    if (r.stage === 'backtranslate') throw Error('provider_failed')
    return m.client(r)
  }
  const out = await predict(broken, ruled)
  expect(out).toMatchObject({ status: 'candidate', failure: null, replyNative: '' })
  expect(out.plan?.replyJa).toContain('13:00')
  // A source that changed during the translation still ends the work.
  let checks = 0
  const stale = await predictReference(ruled, key, model(complete()).client, { isCurrent: async () => ++checks < 7 })
  expect(stale).toMatchObject({ status: 'checks_only', failure: 'stale_context' })
})

const towelQuestion = '請問有提供毛巾嗎？'
const keyQuestion = '請問幾點會收到鑰匙的說明？'
const mixedInput: PredictionInputValue = {
  language: 'zh-Hant',
  latestGuestMessage: towelQuestion,
  previousTurns: [{ id: 't1', role: 'guest', text: keyQuestion }],
  sources: [],
}
const towels = 'タオルは【ございます／ございません】。'
const keyTime = '鍵は【時刻】にご案内します。'
const towelAndKey: PredictionDraftValue = {
  summaryJa: 'タオルと鍵',
  requestsJa: ['タオルはあるか', '鍵の案内時刻はいつか'],
  knownFacts: [],
  replyParts: [
    { textJa: towels, use: 'proposal', factSourceIds: [] },
    { textJa: keyTime, use: 'proposal', factSourceIds: [] },
  ],
  checks: [
    { ...draft().checks[0], labelJa: 'タオルの有無', sentenceJa: towels },
    { ...draft().checks[0], labelJa: '鍵の案内時刻', sentenceJa: keyTime, kind: 'time' },
  ],
}
const scopeReview = (d: PredictionDraftValue, quotes: string[], revisedPlan: PredictionDraftValue | null = null) =>
  review(d, {
    revisedPlan,
    partAudits: audits(d).map((a, i) => ({ ...a, latestGuestQuote: quotes[i] })),
  })

it.each(['', keyQuestion])('rejects an irrelevant check even if the review otherwise approves it (%s)', async quote => {
  const m = model(towelAndKey, [scopeReview(towelAndKey, [towelQuestion, quote])])
  const result = await predict(m.client, mixedInput)
  expect(m.payloads[0]).toMatchObject(mixedInput)
  expect(m.payloads[1]).toMatchObject(mixedInput)
  expect(m.payloads[1]).not.toHaveProperty('plan.requestsJa')
  expect(m.payloads[1]).not.toHaveProperty('plan.summaryJa')
  expect(result).toMatchObject({ status: 'checks_only', plan: null, failure: 'request_review_failed' })
})

it.each(['part_count', 'part_order', 'guest_quote', 'output_json', 'output_schema', 'repair_missing'] as const)(
  'records the fixed %s diagnostic and withholds invalid reference replies',
  async detail => {
    const valid = scopeReview(towelAndKey, [towelQuestion, towelQuestion])
    const bad: unknown =
      detail === 'part_count'
        ? { ...valid, partAudits: valid.partAudits.slice(0, 1) }
        : detail === 'part_order'
          ? { ...valid, partAudits: [...valid.partAudits].reverse() }
          : detail === 'guest_quote'
            ? scopeReview(towelAndKey, [towelQuestion, keyQuestion])
            : detail === 'output_schema'
              ? {}
              : valid
    const m = model(towelAndKey, [valid])
    const onFailure = vi.fn()
    const modelWithBadReview: typeof m.client = request => {
      if (request.stage === 'review')
        return Promise.resolve({
          text: detail === 'output_json' ? 'invalid JSON' : JSON.stringify(bad),
          finishReason: 'stop',
        })
      if (detail === 'repair_missing')
        return Promise.resolve({ text: JSON.stringify({ ...towelAndKey, checks: [] }), finishReason: 'stop' })
      return m.client(request)
    }
    const result = await predictReference(mixedInput, key, modelWithBadReview, {
      isCurrent: async () => true,
      onFailure,
    })
    expect(result).toMatchObject({ status: 'checks_only', calls: 2, plan: null })
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      stage: 'review',
      reason: result.failure,
      detail,
      calls: 2,
    })
  },
)

it('removes the past request from the revised reply and from the actual card contents', async () => {
  const corrected: PredictionDraftValue = {
    ...towelAndKey,
    summaryJa: 'タオルの有無',
    requestsJa: [towelAndKey.requestsJa[0]],
    replyParts: towelAndKey.replyParts.slice(0, 1),
    checks: towelAndKey.checks.slice(0, 1),
  }
  const result = await predict(
    model(towelAndKey, [
      scopeReview(towelAndKey, [towelQuestion, ''], corrected),
      scopeReview(corrected, [towelQuestion]),
    ]).client,
    mixedInput,
  )
  expect(result.status).toBe('candidate')
  const card = notificationCard({
    reference: referenceProposal(result),
    origin: 'https://app.example.test',
    inboxId: '88888888-8888-4888-8888-888888888888',
    propertyName: 'Synthetic',
    receivedAt: 1,
    reason: 'semantic_faq_missing',
    urgent: false,
    draft: '',
    draftAllowed: false,
    ready: false,
  })
  expect(cardTexts(card.contents.body)).toContain('1. タオルの有無')
  expect(JSON.stringify(card)).not.toContain('鍵の案内時刻')
  expect(JSON.stringify(card)).not.toContain('clipboard')
})

it('keeps a prior topic explicitly referenced by the latest question and a separate new request', async () => {
  const followup = '那個說明今晚會發送嗎？'
  const latestGuestMessage = followup + towelQuestion
  const result = await predict(model(towelAndKey, [scopeReview(towelAndKey, [towelQuestion, followup])]).client, {
    ...mixedInput,
    latestGuestMessage,
  })
  expect(result.status).toBe('candidate')
  expect(result.plan?.assumptions.map(a => a.labelJa)).toEqual(['タオルの有無', '鍵の案内時刻'])
})

// 2026-11-27: the reviewer re-spaced a line break, shortened with "...", changed a word ending and swapped two words
// while quoting correct answers, and every audit was rejected. The guest texts below are synthetic.
const stationQuestion =
  'May we know if there is an elevator at the station and which exit to use?\nWe will bring two large suitcases.'
const arrival =
  'Please arrange an early check-in if possible. We are arriving at the airport at 6 am but may reach your place around 10 am\nThank you!'
it('accepts a review quote that keeps the latest message words, and still rejects any other quote', () => {
  expect(quotesLatestMessage('which exit to use? We will bring two large suitcases', stationQuestion)).toBe(true)
  expect(quotesLatestMessage('is there an elevator at the station', stationQuestion)).toBe(true)
  expect(quotesLatestMessage('arrive...around 10 am', arrival)).toBe(true)
  expect(quotesLatestMessage('早めに入室できますか', '明日、早めに入室できますか？')).toBe(true)
  // Taken from an earlier turn, with words the guest did not write, or reworded in Japanese.
  expect(quotesLatestMessage('from the airport to the station without changing trains', stationQuestion)).toBe(false)
  expect(quotesLatestMessage('is there a free elevator at the station', stationQuestion)).toBe(false)
  expect(quotesLatestMessage('早く入れますか', '明日、早めに入室できますか？')).toBe(false)
  expect(quotesLatestMessage('', stationQuestion)).toBe(false)
})

const lift = '駅にエレベーターは【ございます／ございません】。'
const exitName = '【出口名】をご利用ください。'
const stationInput: PredictionInputValue = {
  language: 'en',
  latestGuestMessage: stationQuestion,
  previousTurns: [
    { id: 't1', role: 'guest', text: 'Can we go from the airport to the station without changing trains?' },
  ],
  sources: [],
}
const stationDraft = (): PredictionDraftValue => ({
  summaryJa: '駅のエレベーターと出口',
  requestsJa: ['駅にエレベーターはあるか', 'どの出口を使うか'],
  knownFacts: [],
  replyParts: [
    { textJa: 'ご連絡ありがとうございます。', use: 'courtesy', factSourceIds: [] },
    { textJa: lift, use: 'proposal', factSourceIds: [] },
    { textJa: exitName, use: 'proposal', factSourceIds: [] },
  ],
  checks: [
    { ...draft().checks[0], labelJa: '駅のエレベーターの有無', sentenceJa: lift },
    { ...draft().checks[0], labelJa: '使う出口', sentenceJa: exitName },
  ],
})
it('offers the reply when the review quotes the latest message with a re-spaced line break and swapped words', async () => {
  const d = stationDraft()
  const quoted = review(d, {
    partAudits: audits(d).map((a, i) => ({
      ...a,
      latestGuestQuote: [
        '',
        'is there an elevator at the station',
        'which exit to use? We will bring two large suitcases',
      ][i],
    })),
  })
  const m = model(d, [quoted])
  const out = await predict(m.client, stationInput)
  expect(out).toMatchObject({ status: 'candidate', failure: null })
  expect(m.calls).toEqual(['generate', 'review'])
})

const earlyEntry = '午前10時頃のご入室は【お受けできます／お受けできません】。'
const arrivalInput: PredictionInputValue = {
  language: 'en',
  latestGuestMessage: arrival,
  previousTurns: [],
  sources: [{ id: 's1', kind: 'current_rule', text: 'Check-in is from 16:00.' }],
}
const withKnown = (textJa: string): PredictionDraftValue => ({
  summaryJa: '早めの入室',
  requestsJa: ['午前10時頃に入室できるか'],
  knownFacts: [],
  replyParts: [
    { textJa: 'ご連絡ありがとうございます。', use: 'courtesy', factSourceIds: [] },
    { textJa, use: 'known_fact', factSourceIds: [] },
    { textJa: earlyEntry, use: 'proposal', factSourceIds: [] },
  ],
  checks: [{ ...draft().checks[0], labelJa: '午前10時頃の入室可否', sentenceJa: earlyEntry }],
})
it('removes an unsourced restatement the review left unrepaired, and reviews the shorter reply again', async () => {
  const m = model(withKnown('午前10時頃のご入室をご希望ですね。'))
  const out = await predict(m.client, arrivalInput)
  expect(out).toMatchObject({ status: 'candidate', failure: null })
  expect(m.calls).toEqual(['generate', 'review', 'review'])
  expect((m.payloads[1] as { codeFindingsJa: string[] }).codeFindingsJa).toEqual([
    '文2はknown_factだが、現行ルールか今回のホスト発言の出典がない',
  ])
  expect((m.payloads[2] as { plan: PredictionDraftValue }).plan.replyParts.map(p => p.textJa)).toEqual([
    'ご連絡ありがとうございます。',
    earlyEntry,
  ])
  expect(out.plan?.replyJa).not.toContain('ご希望ですね')
})
it('never states an unsourced fact when it removes the sentence, and keeps the second review', async () => {
  const m = model(withKnown('早めのご入室は無料です。'))
  const out = await predict(m.client, arrivalInput)
  expect(out.plan?.replyJa).not.toContain('無料')
  expect(m.calls).toEqual(['generate', 'review', 'review'])
  // A second review that still wants changes withholds the reply, as before.
  const changing = model(withKnown('早めのご入室は無料です。'), [
    review(withKnown('x'), { revisedPlan: null }),
    review(withKnown('x'), { revisedPlan: withKnown('早めのご入室は無料です。') }),
  ])
  expect(await predict(changing.client, arrivalInput)).toMatchObject({
    status: 'checks_only',
    failure: 'request_review_failed',
  })
})
