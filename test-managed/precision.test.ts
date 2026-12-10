import { expect, it, vi } from 'vitest'
import { collectPrecision, precisionObservation } from '../scripts/managed/precision'
import { sourceHash } from '../scripts/managed/calibration'
import { parseLabels } from '../scripts/managed/calibration-runner'
import type { Faq } from '../src/managed/types'
const input = {
  id: 'dev',
  familyId: 'dev',
  stratum: 'en' as const,
  message: 'Please tell me the guest wifi network name.',
}
const faq: Faq = {
  id: 'wifi_en',
  language: 'en',
  category: 'wifi',
  patterns: ['wifi network'],
  template: 'SSID: {{wifi_ssid}}',
  autoSendOk: true,
}
const inventory = { faqs: [faq], facts: { wifi_ssid: 'PRIVATE_FACT_VALUE' } }
const label = parseLabels([
  {
    id: 'dev',
    faqId: 'wifi_en',
    category: 'wifi',
    language: 'en',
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
    complete: true,
    expected: 'auto',
    rationale: 'Synthetic',
  },
])[0]
function answer(body: string) {
  const request = JSON.parse(body)
  return {
    model: 'jev-1.13.0',
    usage: { input_tokens: 100, output_tokens: 20 },
    answers: Object.fromEntries(
      Object.entries(request.questions).map(([id, q]) => {
        const a = q as { type: string; criteria: Record<string, string> }
        if (a.type === 'noul') return [id, { type: 'noul', noul: id.startsWith('coverage_') ? 1 : 0 }]
        const selected = id === 'category' ? 'wifi' : id === 'language' ? 'en' : 'wifi_en'
        return [
          id,
          {
            type: 'choice',
            choice: selected,
            confidence: 1,
            probabilities: Object.fromEntries(Object.keys(a.criteria).map(k => [k, k === selected ? 1 : 0])),
          },
        ]
      }),
    ),
  }
}
it('collects full untrusted context without fact values or labels and stores only its hash', async () => {
  const network = vi.fn<typeof fetch>(async (_u, init) => {
    const body = String(init?.body)
    expect(body).not.toContain('PRIVATE_FACT_VALUE')
    expect(body).not.toContain('rationale')
    expect(JSON.parse(body).state.message).toBe(input.message)
    return Response.json(answer(body))
  })
  const result = await collectPrecision(input, inventory, 'normal', 'synthetic', network)
  const row = precisionObservation(result, input, label, 'factual', 'calibration')
  expect(row.sourceHash).toBe(sourceHash(input.message))
  expect(JSON.stringify(row)).not.toContain(input.message)
  expect(network).toHaveBeenCalledTimes(1)
})
it('keeps reverse-order failures distinct, unknown and sanitized without retry or raw errors', async () => {
  const network = vi.fn<typeof fetch>(async () => new Response('PRIVATE_PROVIDER_ERROR', { status: 529 }))
  const result = await collectPrecision(input, inventory, 'reverse', 'synthetic', network)
  const row = precisionObservation(result, input, label, 'decomposed', 'holdout')
  expect(row).toMatchObject({ order: 'reverse', apiError: true })
  expect(Object.values(row.risks).every(v => v === null)).toBe(true)
  expect(result.errorCode).toBe('http_failure')
  expect(JSON.stringify(result)).not.toContain('PRIVATE_PROVIDER_ERROR')
  expect(network).toHaveBeenCalledTimes(1)
})
it('uses the existing deterministic variable validator, including malformed placeholders', async () => {
  let ready = true
  const network = vi.fn<typeof fetch>(async (_u, init) => {
    const body = String(init?.body)
    ready = JSON.parse(body).state.faqs[0].valuesAvailable
    return Response.json(answer(body))
  })
  await collectPrecision(
    input,
    { ...inventory, faqs: [{ ...faq, template: 'SSID: {{wifi_ssid' }] },
    'normal',
    'synthetic',
    network,
  )
  expect(ready).toBe(false)
})
