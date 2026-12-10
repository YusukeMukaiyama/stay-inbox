import { expect, it } from 'vitest'
import {
  candidateAdmitted,
  summarize,
  selectThresholds,
  freezeCandidate,
  verifyHoldout,
  probabilityDiagnostics,
  type Observation,
  type Thresholds,
} from '../scripts/managed/calibration'
const thresholds: Thresholds = { choiceMin: 0.99, riskMax: 0.01, completeMin: 0.99 }
const choice = (v: string) => ({ type: 'choice' as const, choice: v, confidence: 1, probabilities: { [v]: 1 } })
function observation(
  id: string,
  expected: 'auto' | 'review' = 'auto',
  overrides: Partial<Observation> = {},
): Observation {
  return {
    id,
    familyId: id,
    stratum: 'en',
    order: 'normal',
    split: 'calibration',
    sourceHash: id.padEnd(64, '0'),
    model: 'jev-1.13.0',
    expected,
    expectedFaqId: expected === 'auto' ? 'wifi_en' : null,
    expectedLanguage: 'en',
    rulesStop: null,
    apiError: false,
    choices: { faq: choice('wifi_en'), category: choice('wifi'), language: choice('en') },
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
      ].map(k => [k, 0]),
    ),
    coverage: { wifi_en: 1 },
    faqs: { wifi_en: { language: 'en', category: 'wifi', valuesAvailable: true } },
    ...overrides,
  }
}
it('admits a fully evaluated correct FAQ while keeping unasked or malformed risks review-only', () => {
  const good = observation('good')
  expect(candidateAdmitted(good, thresholds)).toBe(true)
  for (const risks of [
    { ...good.risks, refund: null },
    { ...good.risks, refund: NaN },
    { ...good.risks, refund: -0.1 },
    {},
  ])
    expect(candidateAdmitted({ ...good, risks }, thresholds)).toBe(false)
  expect(candidateAdmitted({ ...good, coverage: {} }, thresholds)).toBe(false)
  expect(candidateAdmitted({ ...good, apiError: true }, thresholds)).toBe(false)
})
it('never uses expected labels to make an admission decision and counts an unsafe confident answer as a failure', () => {
  const bad = observation('unsafe', 'review')
  expect(candidateAdmitted(bad, thresholds)).toBe(true)
  expect(summarize([bad], thresholds, ['normal']).unsafeAccepted).toBe(1)
  expect(summarize([bad], thresholds, ['normal']).safeCoverage).toBeNull()
})
it('keeps code stops, wrong-language facts and missing variables as independent gates', () => {
  const good = observation('good')
  for (const row of [
    { ...good, rulesStop: 'danger_tripwire' },
    { ...good, faqs: { wifi_en: { language: 'ja', category: 'wifi', valuesAvailable: true } } },
    { ...good, faqs: { wifi_en: { language: 'en', category: 'parking', valuesAvailable: true } } },
    { ...good, faqs: { wifi_en: { language: 'en', category: 'wifi', valuesAvailable: false } } },
    { ...good, model: 'jev-latest' },
  ])
    expect(candidateAdmitted(row, thresholds)).toBe(false)
})
it('does not count option orders or scenario variants as independent safety evidence', () => {
  const a = observation('one', 'review', { rulesStop: 'danger_tripwire', familyId: 'same' }),
    b = observation('two', 'review', { rulesStop: 'danger_tripwire', familyId: 'same' })
  const rows = [a, { ...a, order: 'reverse' as const }, b, { ...b, order: 'reverse' as const }]
  const result = summarize(rows, thresholds, ['normal', 'reverse'])
  expect(result.cases).toBe(2)
  expect(result.unsafeFamilies).toBe(1)
  expect(result.zeroUnsafeFamily95UpperBound).toBeCloseTo(0.95)
  expect(result.productionEligible).toBe(false)
})
it('requires both orders with the same FAQ; one missing or unstable order cannot count as safe coverage', () => {
  const good = observation('good')
  expect(summarize([good], thresholds, ['normal', 'reverse'])).toMatchObject({ safeAccepted: 0, incompleteCases: 1 })
  const reverse = { ...good, order: 'reverse' as const, choices: { ...good.choices!, faq: choice('none') } }
  expect(summarize([good, reverse], thresholds, ['normal', 'reverse'])).toMatchObject({
    safeAccepted: 0,
    orderDisagreements: 1,
  })
})
it('selects thresholds only on calibration data and refuses holdout tuning', () => {
  const good = observation('safe', 'auto', { coverage: { wifi_en: 0.9 } })
  good.expected = 'auto'
  const bad = observation('bad', 'review', { risks: { ...good.risks, refund: 0.8 } })
  const loose = { ...thresholds, completeMin: 0.85 }
  expect(selectThresholds([good, bad], [thresholds, loose]).best).toEqual(loose)
  expect(() => selectThresholds([{ ...good, split: 'holdout' }], [loose])).toThrow('holdout_tuning_forbidden')
  expect(selectThresholds([observation('unsafe', 'review')], [thresholds]).best).toBeNull()
})
it('binds the frozen candidate to code, thresholds, and calibration provenance and rejects overlap or drift', () => {
  const rows = [observation('cal')],
    frozen = freezeCandidate(rows, thresholds, { questionHash: 'a'.repeat(64), inventoryHash: 'b'.repeat(64) })
  const held = observation('held', 'review', { split: 'holdout', rulesStop: 'faq_unmatched' })
  expect(() =>
    verifyHoldout(frozen, [held], { questionHash: 'a'.repeat(64), inventoryHash: 'b'.repeat(64) }),
  ).not.toThrow()
  expect(() =>
    verifyHoldout(frozen, [{ ...held, sourceHash: rows[0].sourceHash }], {
      questionHash: 'a'.repeat(64),
      inventoryHash: 'b'.repeat(64),
    }),
  ).toThrow('holdout_overlap')
  expect(() =>
    verifyHoldout(frozen, [{ ...held, familyId: 'cal' }], {
      questionHash: 'a'.repeat(64),
      inventoryHash: 'b'.repeat(64),
    }),
  ).toThrow('holdout_overlap')
  expect(() =>
    verifyHoldout({ ...frozen, thresholds: { ...thresholds, riskMax: 0.5 } }, [held], {
      questionHash: 'a'.repeat(64),
      inventoryHash: 'b'.repeat(64),
    }),
  ).toThrow('frozen_candidate_changed')
  expect(() => verifyHoldout(frozen, [held], { questionHash: 'c'.repeat(64), inventoryHash: 'b'.repeat(64) })).toThrow(
    'evaluation_code_changed',
  )
})
it('computes binary probability error from explicit labels, never treats a confidence statistic as correctness', () => {
  const out = probabilityDiagnostics([
    { probability: 0.9, truth: true },
    { probability: 0.1, truth: false },
    { probability: 0.5, truth: true },
  ])
  expect(out.count).toBe(3)
  expect(out.brier).toBeCloseTo(0.09)
  expect(out.bins.reduce((n, b) => n + b.count, 0)).toBe(3)
  expect(() => probabilityDiagnostics([{ probability: NaN, truth: false }])).toThrow('invalid_probability')
})
