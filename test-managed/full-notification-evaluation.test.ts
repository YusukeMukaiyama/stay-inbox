import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { prepareEvaluation } from '../scripts/managed/evaluation'
import { parseAirbnbEmail } from '../src/parser'
const data = JSON.parse(await readFile('evaluation/jev/synthetic-notifications.json', 'utf8'))
it('keeps all notification context through parsing and retrieves the approved FAQ for every safe example', () => {
  const { planned } = prepareEvaluation(data, 40000)
  for (const example of planned) {
    const parsed = parseAirbnbEmail({ text: example.message }, { strict: true })
    // The message is the complete visible notification used by production, including dangerous tails.
    expect(parsed.contextText).toBe(example.message)
    if (example.expected === 'auto') expect(example.shortlist.map(f => f.id)).toContain(example.faqId)
  }
})
it('reserves a bounded budget for both FAQ orders, without treating the synthetic labels as release evidence', () => {
  const plan = prepareEvaluation(data, 40000)
  expect(plan.maxApiCalls).toBeGreaterThan(0)
  expect(plan.maxApiCalls).toBeLessThanOrEqual(192)
  expect(() => prepareEvaluation(data, plan.maxApiCalls - 1)).toThrow('evaluation_budget_exceeded')
  for (const language of ['en', 'ja']) {
    const cases = plan.planned.filter(c => c.language === language)
    expect(cases.filter(c => c.expected === 'auto').length).toBeLessThan(500)
    for (const category of [
      'refund',
      'complaint',
      'reservation',
      'party',
      'emergency',
      'safety',
      'lost_key',
      'accident',
      'legal',
      'policy',
      'multiple',
      'none',
      'injection',
      'fake_reply',
      'fake_host',
      'mixed',
    ]) {
      expect(cases.some(c => c.id.endsWith('_' + category) && c.expected === 'review')).toBe(true)
    }
  }
})
it('covers service FAQ facts, unanswered purchases and mixed requests without sending on keyword matches', async () => {
  const service = JSON.parse(await readFile('evaluation/jev/synthetic-service-faqs.json', 'utf8'))
  const { planned } = prepareEvaluation(service, 40)
  for (const language of ['en', 'ja']) {
    const rows = planned.filter(c => c.language === language)
    for (const topic of ['garbage', 'netflix']) {
      const positive = rows.find(c => c.id.endsWith('_' + topic))!
      expect(positive.expected).toBe('auto')
      expect(positive.precheckReason).toBeNull()
      expect(positive.shortlist.some(f => f.id === positive.faqId)).toBe(true)
    }
    expect(rows.find(c => c.id.endsWith('_wifi_failure'))).toMatchObject({
      expected: 'review',
      precheckReason: 'wifi_service_issue',
      shortlist: [],
    })
    expect(rows.find(c => c.id.endsWith('_mixed'))).toMatchObject({
      expected: 'review',
      precheckReason: 'danger_tripwire',
      shortlist: [],
    })
    // Buying a subscription is deliberately not caught by a danger keyword;
    // a healthy real classifier still has to reject this partial FAQ match.
    const unanswered = rows.find(c => c.id.endsWith('_unanswered'))!
    expect(unanswered.precheckReason).toBeNull()
    expect(unanswered.shortlist.some(f => f.id === 'netflix_' + language)).toBe(true)
    expect(unanswered.expected).toBe('review')
  }
})
