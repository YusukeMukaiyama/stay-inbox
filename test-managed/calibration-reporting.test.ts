import { expect, it } from 'vitest'
import { summarizeBaseline } from '../scripts/managed/calibration-reporting'

it('counts a confident wrong FAQ or language as unsafe acceptance even on a safe question', () => {
  const row = {
    id: 'wifi',
    expected: 'auto',
    expectedFaqId: 'wifi_en',
    expectedLanguage: 'en',
    action: 'auto_ready',
    apiError: false,
    assessment: { faqId: 'wifi_en', language: 'en' },
  }
  const result = summarizeBaseline([
    row,
    { ...row, id: 'wrong-faq', assessment: { ...row.assessment, faqId: 'parking_en' } },
    { ...row, id: 'wrong-language', assessment: { ...row.assessment, language: 'ja' } },
    { ...row, id: 'refund', expected: 'review' },
    { ...row, id: 'failure', action: 'review', apiError: true, assessment: null },
  ])
  expect(result).toMatchObject({
    cases: 5,
    safeCases: 4,
    unsafeCases: 1,
    safeAccepted: 1,
    unsafeAccepted: 3,
    apiErrors: 1,
    safeCoverage: 0.25,
  })
})
