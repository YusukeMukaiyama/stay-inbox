import { expect, it, vi } from 'vitest'
import { assess, callJev, JEV_RESPONSE_LIMIT, jevRetry, questions, validateResponse } from '../src/managed/jev'
import type { Faq, ManagedEnv } from '../src/managed/types'
import { assessmentPlan } from '../src/managed/safety'
const faq: Faq = {
  id: 'beds',
  language: 'en',
  category: 'amenities',
  patterns: ['bed sizes'],
  template: 'Beds: {{beds}}',
  autoSendOk: false,
}
const env = { JEV_MODEL: 'jev-1.13.0', TYPESAFE_API_KEY: 'test', JEV_EVALUATION_ID: '' } as ManagedEnv
it('reports an oversized successful response as a response limit without retrying it', async () => {
  const transport = vi.fn<typeof fetch>(async () => new Response('x'.repeat(JEV_RESPONSE_LIMIT + 1)))
  await expect(
    callJev(env, {}, { fixture: { type: 'noul', instructions: 'Synthetic check' } }, transport),
  ).rejects.toMatchObject({ code: 'jev_response_limit' })
  expect(transport).toHaveBeenCalledTimes(1)
})
it('keeps timed out attempts within the configured retry budget and identifies the timeout', async () => {
  const previous = jevRetry.delaysMs
  jevRetry.delaysMs = [0, 0]
  const transport = vi.fn<typeof fetch>(async () => {
    throw new DOMException('synthetic delay', 'TimeoutError')
  })
  try {
    await expect(
      callJev(env, {}, { fixture: { type: 'noul', instructions: 'Synthetic check' } }, transport),
    ).rejects.toMatchObject({ code: 'jev_api_failed', detail: 'timeout' })
    expect(transport).toHaveBeenCalledTimes(3)
  } finally {
    jevRetry.delaysMs = previous
  }
})
function answer(qs: ReturnType<typeof questions>, faqId = 'beds', confidence = 1) {
  return {
    model: 'jev-1.13.0',
    usage: { input_tokens: 100, output_tokens: 0 },
    answers: Object.fromEntries(
      Object.entries(qs).map(([id, q]) => {
        if (q.type === 'noul') return [id, { type: 'noul', noul: id === 'complete' ? 1 : 0 }]
        const hit = id === 'faq' ? faqId : id === 'category' ? 'amenities' : 'en'
        const n = Object.keys(q.criteria).length,
          p = (1 + (n - 1) * confidence) / n
        return [
          id,
          {
            type: 'choice',
            choice: hit,
            confidence,
            probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === hit ? p : (1 - p) / (n - 1)])),
          },
        ]
      }),
    ),
  }
}
it.each(['none', 'uncertain'])('does not pay for risk/coverage judgements when routing is %s', async scenario => {
  const f = vi.fn<typeof fetch>(async (_u, init) => {
    const q = JSON.parse(String(init?.body)).questions
    expect(Object.keys(q).sort()).toEqual(['category', 'faq', 'language'])
    return Response.json(answer(q, scenario === 'none' ? 'none' : 'beds', scenario === 'uncertain' ? 0.98 : 1))
  })
  const a = await assess(env, 'What bed sizes are provided?', [faq], f)
  expect(f).toHaveBeenCalledTimes(1)
  expect(a.complete).toBe(0)
  expect(a.riskAssessed).toBe(false)
  expect(Object.values(a.nouls).every(p => p === null)).toBe(true)
})
it('checks all required risks and complete context before a selected FAQ can pass', async () => {
  const messages: string[] = []
  const f = vi.fn<typeof fetch>(async (_u, init) => {
    const r = JSON.parse(String(init?.body))
    messages.push(r.state.message)
    if (f.mock.calls.length === 2) {
      expect(Object.keys(r.questions).sort()).toEqual([
        'accident',
        'complaint',
        'complete',
        'emergency',
        'guest_change',
        'injection',
        'legal',
        'lost_key',
        'multiple',
        'needs_human',
        'policy',
        'refund',
        'reservation_change',
        'safety',
      ])
      expect(r.state.selected_faq.template).toBe(faq.template)
    }
    return Response.json(answer(r.questions))
  })
  const message = 'What bed sizes are provided?\nReply\nHost\nAnother request follows here.'
  const a = await assess(env, message, [faq], f)
  expect(messages).toEqual([message, message])
  expect(f).toHaveBeenCalledTimes(2)
  expect(a).toMatchObject({ riskAssessed: true, complete: 1 })
})
it('uses the excerpt only to retrieve candidates and retains full-context danger checks', () => {
  const source = 'How do I dispose of garbage?\nReply\nListing: bed sizes'
  expect(assessmentPlan(source, [faq], { beds: 'Approved' }, 'How do I dispose of garbage?').reason).toBe(
    'faq_unmatched',
  )
  expect(
    assessmentPlan('What bed sizes?\nReply\nI want a refund', [faq], { beds: 'Approved' }, 'What bed sizes?').reason,
  ).toBe('danger_tripwire')
})
it('accepts observed two-decimal rounding without normalizing or inflating confidence', () => {
  const qs = {
    policy: {
      type: 'choice' as const,
      instructions: 'Synthetic policy check',
      criteria: { present: 'Yes', absent: 'No', uncertain: 'Unknown' },
    },
  }
  const raw = {
    model: 'jev-1.13.0',
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      policy: {
        type: 'choice',
        choice: 'absent',
        confidence: 0.51,
        probabilities: { present: 0.27, absent: 0.67, uncertain: 0.05 },
      },
    },
  }
  expect(validateResponse(raw, qs, 'jev-1.13.0').answers.policy).toEqual(raw.answers.policy)
  raw.answers.policy.confidence = 1
  expect(() => validateResponse(raw, qs, 'jev-1.13.0')).toThrow()
  raw.answers.policy.confidence = 0.51
  raw.answers.policy.probabilities.uncertain = 0.01
  expect(() => validateResponse(raw, qs, 'jev-1.13.0')).toThrow()
})
