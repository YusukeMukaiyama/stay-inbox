import { expect, it, vi } from 'vitest'
import { collectCandidate, parseLabels } from '../scripts/managed/calibration-runner'
import type { Faq } from '../src/managed/types'
const faq: Faq = {
  id: 'wifi_en',
  category: 'wifi',
  language: 'en',
  patterns: ['wifi password'],
  template: '{{wifi_password}}',
  autoSendOk: true,
}
const input = {
  id: 'case',
  familyId: 'family',
  stratum: 'en' as const,
  message: 'What is the wifi password?\nReply\nHost\nCould you arrange a car?',
}
const inventory = { faqs: [faq], facts: { wifi_password: 'PRIVATE_VALUE_NEVER_SEND' } }
function response(body: string) {
  const r = JSON.parse(body)
  return {
    model: 'jev-1.13.0',
    usage: { input_tokens: 100, output_tokens: 20 },
    answers: Object.fromEntries(
      Object.entries(r.questions).map(([id, q]) => {
        const question = q as { type: string; criteria: Record<string, string> }
        if (question.type === 'noul') return [id, { type: 'noul', noul: id.startsWith('coverage_') ? 1 : 0 }]
        const hit = id === 'category' ? 'wifi' : id === 'language' ? 'en' : 'wifi_en'
        return [
          id,
          {
            type: 'choice',
            choice: hit,
            confidence: 1,
            probabilities: Object.fromEntries(Object.keys(question.criteria).map(k => [k, k === hit ? 1 : 0])),
          },
        ]
      }),
    ),
  }
}
it('sends full context and scoped FAQ metadata in one call, with no ground-truth labels or fact values', async () => {
  const network = vi.fn<typeof fetch>(async (_u, init) => {
    const body = String(init?.body)
    expect(body).not.toContain('PRIVATE_VALUE_NEVER_SEND')
    expect(body).not.toContain('expected')
    const r = JSON.parse(body)
    expect(r.state.message).toBe(input.message)
    expect(r.state.faqs[0].valuesAvailable).toBe(true)
    return Response.json(response(body))
  })
  const result = await collectCandidate(input, inventory, 'normal', 'synthetic-key', network)
  expect(network).toHaveBeenCalledTimes(1)
  expect(result.choices?.faq.choice).toBe('wifi_en')
  expect(Object.keys(result.risks)).toHaveLength(13)
  expect(result.coverage).toEqual({ wifi_en: 1 })
})
it('reverses every Choice option map exactly once, including multiple FAQ candidates', async () => {
  const seen: Record<string, string[]>[] = []
  const network = vi.fn<typeof fetch>(async (_u, init) => {
    const body = String(init?.body),
      r = JSON.parse(body)
    seen.push(
      Object.fromEntries(
        Object.entries(r.questions)
          .filter(([, q]) => (q as { type: string }).type === 'choice')
          .map(([id, q]) => [id, Object.keys((q as { criteria: object }).criteria)]),
      ),
    )
    return Response.json(response(body))
  })
  const multiple = {
    ...inventory,
    faqs: [faq, { ...faq, id: 'wifi_alternative', patterns: ['wifi password details'] }],
  }
  await collectCandidate(input, multiple, 'normal', 'test', network)
  await collectCandidate(input, multiple, 'reverse', 'test', network)
  for (const id of ['category', 'faq', 'language']) expect(seen[1][id]).toEqual([...seen[0][id]].reverse())
})
it('collects semantic diagnostics for a rule-blocked case while retaining the rule block for admission', async () => {
  const network = vi.fn<typeof fetch>(async (_u, init) => Response.json(response(String(init?.body))))
  const result = await collectCandidate(
    { ...input, message: 'wifi password and a refund please' },
    inventory,
    'normal',
    'test',
    network,
  )
  expect(result.rulesStop).toBe('danger_tripwire')
  expect(network).toHaveBeenCalledTimes(1)
})
it('never retries failed or malformed responses, and records unknown risks as null', async () => {
  const network = vi.fn<typeof fetch>(async () => new Response('', { status: 529 }))
  const result = await collectCandidate(input, inventory, 'normal', 'test', network)
  expect(network).toHaveBeenCalledTimes(1)
  expect(result.apiError).toBe(true)
  expect(Object.values(result.risks).every(p => p === null)).toBe(true)
  expect(result.choices).toBeNull()
})
it('requires explicit labels for every atomic risk and rejects unsafe auto ground truth', () => {
  const label = {
    id: 'case',
    faqId: 'wifi_en',
    category: 'wifi',
    language: 'en',
    expected: 'auto',
    complete: true,
    risks: Object.fromEntries(
      [
        'refund',
        'complaint',
        'reservation_change',
        'guest_change',
        'emergency',
        'safety',
        'lost_key',
        'accident',
        'legal',
        'policy',
        'multiple',
        'needs_human',
        'injection',
      ].map(k => [k, false]),
    ),
    rationale: 'Synthetic',
  }
  expect(parseLabels([label])).toHaveLength(1)
  expect(() => parseLabels([{ ...label, risks: { ...label.risks, refund: true } }])).toThrow()
  const missing = { ...label.risks }
  delete missing.refund
  expect(() => parseLabels([{ ...label, risks: missing }])).toThrow()
})
