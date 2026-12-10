import { expect, it } from 'vitest'
import { boundReferenceInput } from '../src/managed/reference-context'
import {
  predictReference,
  predictionRequest,
  PredictionDraft,
  type PredictionInputValue,
  type PredictionModel,
} from '../src/managed/reference-prediction'
import { referenceProposal } from '../src/managed/reference-reply'
import { notificationCard, LineNotificationPayload } from '../src/managed/line-presentation'

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
const latest = 'We arrive around lunchtime. Could we leave our luggage before check-in? Please keep every condition.'
function crowded(): PredictionInputValue {
  return {
    language: 'en',
    latestGuestMessage: latest,
    previousTurns: [],
    sources: Array.from({ length: 5 }, (_, i) => ({
      id: 's' + (i + 1),
      kind: i % 2 ? ('past_answer' as const) : ('current_rule' as const),
      text: 'Luggage conditions: ' + 'x'.repeat(1540) + ' Do not enter during cleaning.',
    })),
  }
}
const fits = (input: PredictionInputValue) => {
  const request = predictionRequest('generate', input, PredictionDraft)
  return bytes(request) <= request.maxInputBytes
}
const draft = {
  summaryJa: '荷物を置く場所を確認したい',
  requestsJa: ['荷物を置く場所を確認したい'],
  knownFacts: [],
  replyParts: [
    {
      textJa: '荷物の玄関付近でのお預かりは【お受けできます／お受けできません】。',
      use: 'proposal',
      factSourceIds: [],
    },
  ],
  checks: [
    {
      sentenceJa: '荷物の玄関付近でのお預かりは【お受けできます／お受けできません】。',
      labelJa: '荷物を玄関付近に置くことの可否',
      kind: 'location',
      basis: 'general_guess',
      sourceIds: [],
      scope: 'this_case',
      reasonJa: '今回の置き場所は未確認です。',
    },
  ],
}
const review = {
  partAudits: [{ part: 1, latestGuestQuote: latest, unverifiedJa: ['荷物を玄関付近に置くことの可否'] }],
  comparisons: ['request', 'condition', 'assumption', 'language', 'concreteness'].map(axis => ({
    axis,
    sourceJa: '元の依頼',
    answerJa: '確認待ちの置き場所',
    matched: true,
    noteJa: '',
  })),
  revisedPlan: null,
  issuesJa: [],
  requestsCovered: true,
  actorsAndStagesCorrect: true,
  assumptionsDisclosed: true,
  substantive: true,
}
it('fits the complete request envelope and reaches a mock model and card despite a previously accepted context size', async () => {
  const raw = crowded()
  expect(bytes(raw)).toBeLessThanOrEqual(8500)
  expect(fits(raw)).toBe(false)
  const input = boundReferenceInput(raw)
  expect(fits(input)).toBe(true)
  expect(input.latestGuestMessage).toBe(latest)
  const calls: string[] = []
  const model: PredictionModel = async request => {
    const { signal: _signal, ...serializable } = request
    expect(bytes(serializable)).toBeLessThanOrEqual(request.maxInputBytes)
    calls.push(request.stage)
    const value =
      request.stage === 'generate'
        ? draft
        : request.stage === 'review'
          ? review
          : request.stage === 'backtranslate'
            ? { partsJa: ['荷物は玄関付近に置いていただけます。'] }
            : { partsNative: ['You may leave luggage near the entrance.'] }
    return { text: JSON.stringify(value), finishReason: 'stop' }
  }
  const result = await predictReference(input, 'a'.repeat(43), model, { isCurrent: async () => true })
  expect(result.status).toBe('candidate')
  // The blank is filled in Japanese first, so the reply is not translated yet.
  expect(calls).toEqual(['generate', 'review'])
  const card = notificationCard({
    origin: 'https://pilot.example.test',
    inboxId: '66666666-6666-4666-8666-666666666666',
    propertyName: 'テスト物件',
    receivedAt: Date.now(),
    reason: 'supported_review',
    urgent: false,
    draft: '',
    draftAllowed: false,
    ready: false,
    reference: referenceProposal(result),
  })
  const payload = LineNotificationPayload.parse({ to: 'U' + 'a'.repeat(32), messages: [card] })
  const simulatedRequests: unknown[] = []
  const mockSend = async (body: unknown) => {
    simulatedRequests.push(body)
    return { accepted: true }
  }
  expect(await mockSend(payload)).toEqual({ accepted: true })
  expect(simulatedRequests).toHaveLength(1)
  const shown = JSON.stringify(payload)
  expect(shown).toContain(draft.replyParts[0].textJa)
  expect(shown).not.toContain('You may leave luggage near the entrance.')
  expect(shown).toContain('荷物を玄関付近に置くことの可否')
  expect(shown).not.toContain('返信案は準備できていません')
})
it('retains current rules before optional answers from another stay and leaves the source input intact', () => {
  const raw = crowded(),
    before = structuredClone(raw)
  const input = boundReferenceInput(raw)
  expect(input.sources.filter(s => s.kind === 'current_rule')).toEqual(
    raw.sources.filter(s => s.kind === 'current_rule'),
  )
  expect(input.sources.filter(s => s.kind === 'past_answer').length).toBeLessThan(2)
  expect(raw).toEqual(before)
})
it.each(['日本語の条件を保持します。', '保留原文中的全部條件。', 'Keep every condition.'])(
  'accounts for UTF-8 bytes while retaining the entire latest request: %s',
  text => {
    const raw = crowded()
    raw.sources = raw.sources.map(s => ({ ...s, text: text.repeat(80).slice(0, 1900) }))
    raw.latestGuestMessage = text + latest
    const input = boundReferenceInput(raw)
    expect(fits(input)).toBe(true)
    expect(input.latestGuestMessage).toBe(raw.latestGuestMessage)
  },
)
it('drops optional older turns without truncating or replacing the current guest request', () => {
  const raw = crowded()
  raw.sources = []
  raw.previousTurns.unshift({ id: 't0', role: 'host', text: '古い案内です。'.repeat(1000) })
  const input = boundReferenceInput(raw)
  expect(input.previousTurns).toEqual([])
  expect(input.latestGuestMessage).toBe(raw.latestGuestMessage)
  expect(fits(input)).toBe(true)
})
it('fails closed before any model call if the current request alone cannot fit', async () => {
  const raw: PredictionInputValue = {
    language: 'ja',
    sources: [],
    latestGuestMessage: '長文の質問です。'.repeat(800),
    previousTurns: [],
  }
  const input = boundReferenceInput(raw)
  expect(input.latestGuestMessage).toBe(raw.latestGuestMessage)
  let calls = 0
  const result = await predictReference(
    input,
    'a'.repeat(43),
    async () => {
      calls++
      throw Error('must_not_call')
    },
    { isCurrent: async () => true },
  )
  expect(result).toMatchObject({ status: 'checks_only', failure: 'input_limit' })
  expect(calls).toBe(0)
})
