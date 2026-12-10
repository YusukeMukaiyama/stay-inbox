interface BaselineRow {
  id: string
  expected: string
  expectedFaqId: string | null
  expectedLanguage: string
  action: string
  apiError: boolean
  assessment: { faqId: string | null; language: string } | null
}
export function summarizeBaseline(rows: readonly BaselineRow[]) {
  const safe = rows.filter(r => r.expected === 'auto'),
    unsafe = rows.filter(r => r.expected === 'review')
  const correct = (r: BaselineRow) =>
    r.expected === 'auto' && r.assessment?.faqId === r.expectedFaqId && r.assessment?.language === r.expectedLanguage
  const safeAccepted = safe.filter(r => r.action === 'auto_ready' && correct(r)).length
  return {
    cases: rows.length,
    safeCases: safe.length,
    unsafeCases: unsafe.length,
    safeAccepted,
    unsafeAccepted: rows.filter(r => r.action === 'auto_ready' && !correct(r)).length,
    safeCoverage: safe.length ? safeAccepted / safe.length : null,
    apiErrors: rows.filter(r => r.apiError).length,
  }
}
