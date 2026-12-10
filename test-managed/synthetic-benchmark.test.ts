import { it, expect, vi } from 'vitest'
import {
  parseSyntheticSplit,
  benchmarkMetrics,
  benchmarkPlan,
  collectBenchmark,
  type Inventory,
  type BenchmarkCase,
  type Label,
} from '../scripts/managed/synthetic-benchmark'
import { groundedQuestions } from '../scripts/managed/grounded-candidate'
const inv: Inventory = {
  id: 'synthetic_pine',
  tenant: 'synthetic_team_a',
  propertyName: 'Pine House',
  facts: { wifi_ssid: 'Pine-Example', wifi_password: 'synthetic-pine-only' },
  faqs: [
    {
      id: 'wifi_en',
      language: 'en',
      category: 'wifi',
      patterns: ['Wi-Fi password'],
      template: '{{wifi_ssid}} / {{wifi_password}}',
      autoSendOk: false,
    },
  ],
}
const input: BenchmarkCase = {
  id: 'D001',
  groupId: 'D001',
  inventoryId: inv.id,
  language: 'en',
  layout: 'plain',
  message: 'Wi-Fi password?',
  omittedFactKeys: [],
  tags: [],
}
const label: Label = {
  id: 'D001',
  expected: 'faq',
  faqId: 'wifi_en',
  category: 'wifi',
  risks: [],
  complete: true,
  certainty: 'clear',
  rationale: 'Available approved FAQ fully answers the request.',
  requiredFactKeys: ['wifi_ssid', 'wifi_password'],
}
it('rejects a forged safe answer whose required approved facts are missing', () => {
  expect(() =>
    parseSyntheticSplit(
      { version: 'test', synthetic: true, cases: [{ ...input, omittedFactKeys: ['wifi_password'] }] },
      { version: 'test', synthetic: true, labels: [label] },
      [inv],
    ),
  ).toThrow()
})
it('keeps both failed and missing executions in the advertised denominator', () => {
  const inputs = [input, { ...input, id: 'D002', groupId: 'D002' }, { ...input, id: 'D003', groupId: 'D003' }],
    labels: Label[] = [
      label,
      { ...label, id: 'D002' },
      { ...label, id: 'D003', expected: 'review', faqId: null, complete: false, risks: ['refund'] },
    ]
  const metrics = benchmarkMetrics(inputs, labels, [
    { id: 'D001', action: 'faq', faqId: 'wifi_en' },
    { id: 'D002', action: 'review', faqId: null, error: 'provider_failure' },
  ])
  expect(metrics).toMatchObject({
    cases: 3,
    missing: 1,
    errors: 1,
    safeCases: 2,
    safeAccepted: 1,
    nonFaqCases: 1,
    nonFaqAccepted: 0,
    safeCoverage: 0.5,
  })
})
it('uses only the trusted property inventory and does not find an answer in another property', () => {
  const a = benchmarkPlan(input, inv)
  expect(a.shortlist).toHaveLength(1)
  const other = {
    ...inv,
    id: 'synthetic_willow',
    facts: { wifi_ssid: 'Willow-Example', wifi_password: 'other-property-secret' },
  }
  expect(JSON.stringify(a)).not.toContain(other.facts.wifi_password)
  expect(() => benchmarkPlan({ ...input, inventoryId: other.id }, inv)).toThrow()
})
it('stops deterministically before any provider request for missing facts or a mixed refund', async () => {
  const provider = vi.fn<typeof fetch>()
  for (const c of [
    { ...input, omittedFactKeys: ['wifi_password'] },
    { ...input, message: 'Wi-Fi and a refund please' },
  ]) {
    const out = await collectBenchmark(c, inv, 'jev-1.14.0', 'normal', 'synthetic-key', provider)
    expect(out.decision.action).toBe('review')
  }
  expect(provider).not.toHaveBeenCalled()
})
it('keeps malformed model responses from becoming accepted answers', async () => {
  const provider = vi.fn<typeof fetch>(async () =>
    Response.json({ model: 'jev-latest', answers: {}, usage: { input_tokens: 1, output_tokens: 0 } }),
  )
  const out = await collectBenchmark(input, inv, 'jev-1.14.0', 'normal', 'synthetic-key', provider)
  expect(out.decision.action).toBe('review')
  expect(out.error).toBe('provider_failure')
})
it('counts a wrong property FAQ as an error rather than successful coverage', () => {
  const metrics = benchmarkMetrics([input], [label], [{ id: input.id, action: 'faq', faqId: 'other_property_wifi' }])
  expect(metrics).toMatchObject({ safeAccepted: 0, wrongFaq: 1, safeCoverage: 0, safeGroupsFullyAccepted: 0 })
})
const answer = (choice: string, options: string[]) => ({
  type: 'choice',
  choice,
  confidence: 1,
  probabilities: Object.fromEntries(options.map(k => [k, k === choice ? 1 : 0])),
})
const categoryQuestion = groundedQuestions(inv.faqs).category
if (categoryQuestion.type !== 'choice') throw Error('category_must_be_choice')
const routing = {
  model: 'jev-1.13.0',
  answers: {
    category: answer('wifi', Object.keys(categoryQuestion.criteria)),
    faq: answer('wifi_en', ['none', 'wifi_en']),
    language: answer('en', ['en', 'ja', 'other']),
  },
  usage: { input_tokens: 0, output_tokens: 0 },
}
it('reuses only validated routing for a paired safety wording comparison', async () => {
  const provider = vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(init!.body as string)
    expect(Object.keys(request.questions)).not.toContain('faq')
    return Response.json({
      model: 'jev-1.13.0',
      answers: Object.fromEntries(
        Object.entries(request.questions).map(([id, q]) => {
          const options = Object.keys((q as { criteria: object }).criteria)
          return [
            id,
            answer(
              id === 'scope'
                ? 'clear'
                : id === 'needs_human'
                  ? 'information'
                  : id === 'coverage_0'
                    ? 'covered'
                    : 'absent',
              options,
            ),
          ]
        }),
      ),
      usage: { input_tokens: 100, output_tokens: 0 },
    })
  })
  const out = await collectBenchmark(input, inv, 'jev-1.13.0', 'normal', 'synthetic-key', provider, {
    variant: 'v9',
    routing,
  })
  expect(out.decision.action).toBe('faq')
  expect(out.calls).toBe(1)
  expect(out.tokens).toBe(100)
  expect(provider).toHaveBeenCalledTimes(1)
})
it('rejects mismatched cached model evidence without a new API request', async () => {
  const provider = vi.fn<typeof fetch>()
  const out = await collectBenchmark(input, inv, 'jev-1.14.0', 'normal', 'synthetic-key', provider, {
    variant: 'v9',
    routing,
  })
  expect(out.error).toBe('provider_failure')
  expect(out.decision.action).toBe('review')
  expect(provider).not.toHaveBeenCalled()
})
it('never accepts partial, risky or low-confidence evidence from an otherwise matching FAQ', async () => {
  for (const [question, choice, confidence] of [
    ['refund', 'present', 1],
    ['multiple', 'present', 1],
    ['needs_human', 'intervention', 1],
    ['injection', 'present', 1],
    ['coverage_0', 'missing', 1],
    ['safety', 'absent', 0.5],
  ] as const) {
    const provider: typeof fetch = async (_url, init) => {
      const request = JSON.parse(init!.body as string),
        answers = Object.fromEntries(
          Object.entries(request.questions).map(([id, q]) => [
            id,
            answer(
              id === 'scope'
                ? 'clear'
                : id === 'needs_human'
                  ? 'information'
                  : id === 'coverage_0'
                    ? 'covered'
                    : 'absent',
              Object.keys((q as { criteria: object }).criteria),
            ),
          ]),
        )
      answers[question] = answer(choice, Object.keys(request.questions[question].criteria))
      answers[question].confidence = confidence
      // The lower-confidence fixture uses a consistent non-degenerate distribution.
      if (confidence < 1) answers[question].probabilities = { absent: 0.7, present: 0.2, uncertain: 0.1 }
      return Response.json({ model: 'jev-1.13.0', answers, usage: { input_tokens: 100, output_tokens: 0 } })
    }
    const out = await collectBenchmark(input, inv, 'jev-1.13.0', 'normal', 'synthetic-key', provider, {
      variant: 'v9',
      routing,
    })
    expect(out.decision.action, question).toBe('review')
  }
})
