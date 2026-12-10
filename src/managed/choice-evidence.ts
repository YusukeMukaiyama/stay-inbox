// API observations round probabilities and confidence to two decimals. Keep
// original values; accept only a feasible rounded distribution and confidence
// consistent with the documented Choice statistic, within rounding intervals.
export function validChoiceEvidence(a: {
  choice: string
  confidence: number
  probabilities: Record<string, number>
}): boolean {
  const values = Object.values(a.probabilities),
    n = values.length,
    halfUnit = 0.005 + 1e-9
  if (
    !n ||
    !Object.hasOwn(a.probabilities, a.choice) ||
    !Number.isFinite(a.confidence) ||
    a.confidence < 0 ||
    a.confidence > 1 ||
    values.some(p => !Number.isFinite(p) || p < 0 || p > 1) ||
    a.probabilities[a.choice] < Math.max(...values)
  )
    return false
  const lower = values.reduce((s, p) => s + Math.max(0, p - halfUnit), 0),
    upper = values.reduce((s, p) => s + Math.min(1, p + halfUnit), 0)
  const expected = n === 1 ? 1 : (n * a.probabilities[a.choice] - 1) / (n - 1)
  return lower <= 1 && upper >= 1 && Math.abs(a.confidence - expected) <= halfUnit * (1 + (n === 1 ? 0 : n / (n - 1)))
}
