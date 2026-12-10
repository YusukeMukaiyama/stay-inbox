import { it, expect } from 'vitest'
import {
  generationRequest,
  validateGeneratedReply,
  parseGenerationResponse,
} from '../scripts/managed/archive-generation'
const state = {
  guest_message: 'Can I drop my bags at 10 AM?',
  previous_dialogue: [],
  approved_sources: [
    {
      id: 'luggage',
      question_examples: ['bags'],
      approved_answer: 'Storage from 11:30 AM; earlier needs a preparation check.',
    },
  ],
}
const valid = {
  kind: 'provisional',
  language: 'en',
  summaryJa: '10時に荷物を預けたい。',
  items: [
    {
      questionJa: '10時に荷物を預けられるか',
      status: 'needs_decision',
      sourceFaqIds: ['luggage'],
      answerNative: 'Storage starts at 11:30 AM. I will check whether an earlier drop-off is possible.',
      checkJa: '当日の準備状況を確認',
      proposalJa: '難しければ通常開始時刻または近隣の荷物預かりを確認',
    },
  ],
  replyNative: 'Storage starts at 11:30 AM. I will check whether an earlier drop-off is possible.',
}
it('builds a bounded draft-only stateless request without tools or automatic transmission', () => {
  const r = generationRequest(state)
  expect(r.store).toBe(false)
  expect(r.tools).toEqual([])
  expect(r.max_output_tokens).toBe(2048)
  expect(r.text.format.strict).toBe(true)
  expect(r.instructions).toContain('ALL current requests')
})
it('rejects a completed FAQ status when an early-time decision is pending', () => {
  expect(validateGeneratedReply(valid, state)).toEqual(valid)
  expect(() => validateGeneratedReply({ ...valid, kind: 'faq' }, state)).toThrow('generation_false_completion')
})
it('rejects invented evidence, unsupported answered items and missing owner checks', () => {
  expect(() =>
    validateGeneratedReply({ ...valid, items: [{ ...valid.items[0], sourceFaqIds: ['different_property'] }] }, state),
  ).toThrow('generation_unknown_source')
  expect(() =>
    validateGeneratedReply({ ...valid, items: [{ ...valid.items[0], status: 'answered', sourceFaqIds: [] }] }, state),
  ).toThrow('generation_answer_without_evidence')
  expect(() => validateGeneratedReply({ ...valid, items: [{ ...valid.items[0], checkJa: '' }] }, state)).toThrow(
    'generation_pending_check_missing',
  )
})
it('keeps urgent/no-request outputs out of guest drafts and rejects new destinations', () => {
  expect(() => validateGeneratedReply({ ...valid, kind: 'urgent_review' }, state)).toThrow(
    'generation_review_draft_forbidden',
  )
  expect(() => validateGeneratedReply({ ...valid, replyNative: 'Upload to https://example.test' }, state)).toThrow(
    'generation_external_reference',
  )
})
it('stops on refusal and truncation instead of using partial JSON', () => {
  const response = {
    model: 'gpt-6-luna',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(valid) }] }],
    usage: { input_tokens: 300, output_tokens: 100 },
  }
  expect(parseGenerationResponse(response, state).reply).toEqual(valid)
  expect(() => parseGenerationResponse({ ...response, status: 'incomplete' }, state)).toThrow(
    'generation_response_incomplete',
  )
  expect(() =>
    parseGenerationResponse({ ...response, output: [{ type: 'message', content: [{ type: 'refusal' }] }] }, state),
  ).toThrow('generation_refused')
})
