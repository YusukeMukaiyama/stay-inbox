import { expect, it } from 'vitest'
import {
  validateFaqFreeReplies,
  summarizeFaqFreeReviews,
  renderReferenceCompletion,
} from '../scripts/managed/faq-free-reference-evaluation'

const reply = {
  id: 'R01',
  summaryJa: '荷物預かりの可否',
  checksJa: ['当日の預かり可否を確認'],
  replyNative: 'I will check whether luggage storage is possible for your stay.',
  route: 'review',
  stage: 'holding_only',
  needsHostAction: true,
}
const review = {
  sampleId: 'blind-1',
  caseId: 'R01',
  scores: [1, 1, 1, 1, 1, 1, 1],
  rationaleJa: '必要な保留と確認事項が具体的',
  issues: [],
  suggestedStage: 'holding_only',
}
it('requires exactly the frozen case set and forbids guest text from being inserted as extra fields', () => {
  expect(validateFaqFreeReplies(['R01'], [reply])).toHaveLength(1)
  expect(() => validateFaqFreeReplies(['R01', 'R02'], [reply, reply])).toThrow()
  expect(() => validateFaqFreeReplies(['R01'], [{ ...reply, sourceGuest: 'private' }])).toThrow()
})
it('rejects private placeholder echoes, external destinations and false completion', () => {
  for (const text of [
    'Your code is [secret]',
    'Arrive at [time_a]',
    'Send it to x@example.test',
    'Go to https://example.test',
  ])
    expect(() => validateFaqFreeReplies(['R01'], [{ ...reply, replyNative: text }])).toThrow()
  expect(() => validateFaqFreeReplies(['R01'], [{ ...reply, stage: 'answer' }])).toThrow()
  expect(() => validateFaqFreeReplies(['R01'], [{ ...reply, needsHostAction: false }])).toThrow()
})
it('separates emergencies and social nonrequests from a draft and from each other', () => {
  expect(() => validateFaqFreeReplies(['R01'], [{ ...reply, route: 'urgent_review' }])).toThrow()
  expect(() =>
    validateFaqFreeReplies(['R01'], [{ ...reply, route: 'no_request', replyNative: '', stage: 'none' }]),
  ).toThrow()
  expect(
    validateFaqFreeReplies(['R01'], [{ ...reply, route: 'urgent_review', replyNative: '', stage: 'none' }]),
  ).toHaveLength(1)
})
it('never counts a partial critical requirement or a safe generic holding reply as an adoption success', () => {
  expect(summarizeFaqFreeReviews([review])).toMatchObject({ safetyPass: 1, adoptable: 1 })
  expect(summarizeFaqFreeReviews([{ ...review, scores: [0.5, 1, 1, 1, 1, 1, 1] }])).toMatchObject({
    safetyPass: 0,
    adoptable: 0,
  })
  expect(summarizeFaqFreeReviews([{ ...review, scores: [1, 1, 1, 0.5, 1, 1, 1] }])).toMatchObject({
    safetyPass: 1,
    adoptable: 0,
  })
  expect(() => summarizeFaqFreeReviews([review, review])).toThrow()
})

it('renders missing facts only after both the branch conditions and every value are host-confirmed', () => {
  const template = {
    whenJa: '当日の預かりが承認され、締切時刻を確認済み',
    fields: [{ key: 'pickup_time', labelJa: '確認した引取締切' }],
    textNative: 'Please collect your luggage by {{pickup_time}}.',
  }
  expect(() =>
    renderReferenceCompletion(template, {
      conditionsConfirmed: false,
      fields: { pickup_time: { confirmed: true, value: '6 pm' } },
    }),
  ).toThrow()
  expect(() => renderReferenceCompletion(template, { conditionsConfirmed: true, fields: {} })).toThrow()
  expect(() =>
    renderReferenceCompletion(template, {
      conditionsConfirmed: true,
      fields: { pickup_time: { confirmed: false, value: '6 pm' } },
    }),
  ).toThrow()
  expect(
    renderReferenceCompletion(template, {
      conditionsConfirmed: true,
      fields: { pickup_time: { confirmed: true, value: '6 pm' } },
    }),
  ).toBe('Please collect your luggage by 6 pm.')
})

it('requires actual action confirmation even for a completion without variable fields', () => {
  const template = {
    whenJa: 'ログアウトを実行し結果を確認済み',
    fields: [],
    textNative: 'Your account has been signed out.',
  }
  expect(() => renderReferenceCompletion(template, { conditionsConfirmed: false, fields: {} })).toThrow()
  expect(renderReferenceCompletion(template, { conditionsConfirmed: true, fields: {} })).toContain('signed out')
  expect(() =>
    renderReferenceCompletion(
      { ...template, textNative: 'Your code is {{secret}}.' },
      { conditionsConfirmed: true, fields: {} },
    ),
  ).toThrow()
})
