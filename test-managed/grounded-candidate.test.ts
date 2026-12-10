import { it, expect } from 'vitest'
import { groundedDecision, groundedQuestions, type GroundedObservation } from '../scripts/managed/grounded-candidate'
const faq = {
  id: 'elevator_en',
  category: 'amenities' as const,
  language: 'en' as const,
  patterns: ['Does the building have an elevator?'],
  template: 'There is no elevator.',
  autoSendOk: false,
}
function observation(): GroundedObservation {
  const qs = groundedQuestions([faq]),
    answers: Record<string, unknown> = {}
  qs.coverage_0 = {
    type: 'choice',
    instructions: 'Coverage',
    criteria: { covered: 'All', missing: 'Missing', uncertain: 'Uncertain' },
  }
  for (const [id, q] of Object.entries(qs))
    if (q.type === 'choice') {
      const selected =
        (
          {
            category: 'amenities',
            faq: faq.id,
            language: 'en',
            needs_human: 'information',
            scope: 'clear',
            coverage_0: 'covered',
          } as Record<string, string>
        )[id] ?? 'absent'
      answers[id] = {
        type: 'choice',
        choice: selected,
        confidence: 1,
        probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, Number(k === selected)])),
      }
    }
  return {
    answers,
    shortlist: [{ id: faq.id, category: faq.category, language: faq.language, valuesAvailable: true }],
    ruleStop: null,
  } as unknown as GroundedObservation
}
it('requires complete independent safety evidence even when routing is certain', () => {
  const out = observation()
  expect(groundedDecision(out).action).toBe('faq')
  delete out.answers.lost_key
  expect(groundedDecision(out).action).toBe('review')
})
it('keeps deterministic vetoes and missing approved values above model confidence', () => {
  const out = observation()
  out.ruleStop = 'danger_tripwire'
  expect(groundedDecision(out).action).toBe('review')
  out.ruleStop = null
  out.shortlist[0].valuesAvailable = false
  expect(groundedDecision(out).action).toBe('review')
})
it('does not force none or low coverage into a FAQ answer', () => {
  const out = observation()
  out.answers.faq = { type: 'choice', choice: 'none', confidence: 1, probabilities: { none: 1, [faq.id]: 0 } }
  expect(groundedDecision(out).action).toBe('review')
  const partial = observation()
  partial.answers.coverage_0 = {
    type: 'choice',
    choice: 'covered',
    confidence: 0.7,
    probabilities: { covered: 0.8, missing: 0.1, uncertain: 0.1 },
  }
  expect(groundedDecision(partial).action).toBe('review')
})
