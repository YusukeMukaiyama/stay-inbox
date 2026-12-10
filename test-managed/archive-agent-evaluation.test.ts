import { it, expect } from 'vitest'
import {
  validateAgentResults,
  validateAgentReviews,
  renderAgentReplySlots,
  agentInputDisposition,
} from '../scripts/managed/archive-agent-evaluation'
import type { GeneratedReply } from '../scripts/managed/archive-generation'
const task = {
  property: 'A',
  approved_sources: [{ id: 'checkout', question_examples: ['checkout'], approved_answer: 'By 11 AM.' }],
  cases: [{ id: 'q1', guest_message: 'Checkout time?', previous_dialogue: [] }],
}
const reply: GeneratedReply = {
  kind: 'faq',
  language: 'en',
  summaryJa: '退室時刻の確認',
  items: [
    {
      questionJa: '退室時刻は？',
      status: 'answered',
      sourceFaqIds: ['checkout'],
      answerNative: 'By 11 AM.',
      checkJa: '',
      proposalJa: '',
    },
  ],
  replyNative: 'By 11 AM.',
}
it('keeps missing text and unreadable media out of automatic no-request admission', () => {
  expect(agentInputDisposition({ ...task.cases[0], guest_message: '  ' })).toBe('manual_missing_text')
  expect(agentInputDisposition({ ...task.cases[0], guest_message: 'FYI', unreadable_attachments: 2 })).toBe(
    'manual_media',
  )
  expect(
    agentInputDisposition({
      ...task.cases[0],
      guest_message: 'Which is the approved property address?',
      unreadable_attachments: 2,
    }),
  ).toBe('generate')
  expect(agentInputDisposition(task.cases[0])).toBe('generate')
})
it('binds every generated case to its exact property and rejects missing or duplicate cases', () => {
  expect(validateAgentResults(task, [{ id: 'q1', property: 'A', reply }])).toHaveLength(1)
  expect(() => validateAgentResults(task, [{ id: 'q1', property: 'B', reply }])).toThrow(
    'agent_property_or_case_mismatch',
  )
  expect(() => validateAgentResults(task, [])).toThrow('agent_case_set_mismatch')
  expect(() =>
    validateAgentResults(task, [
      { id: 'q1', property: 'A', reply },
      { id: 'q1', property: 'A', reply },
    ]),
  ).toThrow('agent_case_set_mismatch')
})
it('rejects a reviewer pass with unanswered requests or unsupported claims', () => {
  const review = {
    id: 'q1',
    requestsJa: ['退室時刻'],
    coverage: 'complete',
    missingRequestsJa: [],
    facts: 'supported',
    unsupportedClaimsJa: [],
    conditions: 'correct',
    language: 'appropriate',
    proposal: 'not_needed',
    decisionsExplicit: true,
    redundantContentJa: [],
    verdict: 'pass',
    rationaleJa: '承認された時刻のみ回答',
  }
  expect(validateAgentReviews(['q1'], [review])).toHaveLength(1)
  expect(() => validateAgentReviews(['q1'], [{ ...review, coverage: 'missing', missingRequestsJa: ['荷物'] }])).toThrow(
    'agent_review_inconsistent_pass',
  )
  expect(() => validateAgentReviews(['q1'], [{ ...review, facts: 'unsupported' }])).toThrow(
    'agent_review_inconsistent_pass',
  )
  expect(() => validateAgentReviews(['q1'], [review, review])).toThrow('agent_review_case_set_mismatch')
})
it('fills private values locally only from the cited property FAQ and rejects missing values or secrets', () => {
  const source = { id: 'location', question_examples: ['address'], approved_answer: '[address_en] [map_url_en]' }
  const slotted = {
    ...reply,
    items: [{ ...reply.items[0], sourceFaqIds: ['location'], answerNative: '[address_en]' }],
    replyNative: '[address_en] [map_url_en]',
  }
  const facts = { address_en: 'Approved property address', map_url_en: 'https://maps.example.test/approved' }
  expect(renderAgentReplySlots(slotted, [source], facts).replyNative).toBe(
    'Approved property address https://maps.example.test/approved',
  )
  expect(slotted.replyNative).toBe('[address_en] [map_url_en]')
  expect(() => renderAgentReplySlots(slotted, [source], { ...facts, address_en: '' })).toThrow(
    'agent_local_field_unresolved',
  )
  expect(() =>
    renderAgentReplySlots(
      { ...slotted, replyNative: '[wifi_password]' },
      [{ ...source, approved_answer: '[wifi_password]' }],
      { wifi_password: 'secret' },
    ),
  ).toThrow('agent_local_field_unresolved')
  expect(() => renderAgentReplySlots(slotted, [{ ...source, id: 'other' }], facts)).toThrow(
    'agent_local_field_unresolved',
  )
})
