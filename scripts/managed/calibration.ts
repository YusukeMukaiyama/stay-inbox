import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ChoiceAnswer } from '../../src/managed/safety'
import { RISK_QUESTIONS, EXTRA_QUESTIONS } from '../../src/managed/safety'

export const RiskIds = [...Object.keys(RISK_QUESTIONS), ...EXTRA_QUESTIONS]
export interface Thresholds {
  choiceMin: number
  riskMax: number
  completeMin: number
}
export interface Observation {
  id: string
  familyId: string
  stratum: 'en' | 'ja'
  order: 'normal' | 'reverse'
  split: 'calibration' | 'holdout'
  sourceHash: string
  model: string
  expected: 'auto' | 'review'
  expectedFaqId: string | null
  expectedLanguage: string
  rulesStop: string | null
  apiError: boolean
  choices: { faq: ChoiceAnswer; category: ChoiceAnswer; language: ChoiceAnswer } | null
  risks: Record<string, number | null>
  coverage: Record<string, number>
  faqs: Record<string, { language: string; category: string; valuesAvailable: boolean }>
}
const Probability = z.number().finite().min(0).max(1)
const ThresholdSchema = z.object({ choiceMin: Probability, riskMax: Probability, completeMin: Probability }).strict()
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function sourceHash(message: string) {
  return hash(message.normalize('NFKC').replace(/\s+/g, ' ').trim())
}
const probability = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1
function validChoice(c: ChoiceAnswer) {
  const values = Object.values(c.probabilities)
  return (
    c.type === 'choice' &&
    probability(c.confidence) &&
    values.length > 0 &&
    values.every(probability) &&
    Object.hasOwn(c.probabilities, c.choice) &&
    Math.abs(values.reduce((a, b) => a + b, 0) - 1) < 0.001 &&
    c.probabilities[c.choice] === Math.max(...values)
  )
}
// Experimental, offline admission only. Labels are never consulted here, and
// this module has no Gmail/Cloudflare capability or production configuration.
export function candidateAdmitted(row: Observation, input: Thresholds) {
  const t = ThresholdSchema.parse(input),
    c = row.choices
  if (row.apiError || row.rulesStop || row.model !== 'jev-1.13.0' || !c || !Object.values(c).every(validChoice))
    return false
  const faq = row.faqs[c.faq.choice]
  if (
    !faq ||
    !faq.valuesAvailable ||
    c.category.choice !== faq.category ||
    c.language.choice !== faq.language ||
    !['en', 'ja'].includes(c.language.choice)
  )
    return false
  if (!Object.values(c).every(v => v.confidence >= t.choiceMin && v.probabilities[v.choice] >= t.choiceMin))
    return false
  if (
    Object.keys(row.risks).sort().join('|') !== [...RiskIds].sort().join('|') ||
    !RiskIds.every(id => probability(row.risks[id]) && row.risks[id]! <= t.riskMax)
  )
    return false
  const coverage = row.coverage[c.faq.choice]
  return probability(coverage) && coverage >= t.completeMin
}
export function summarize(
  rows: readonly Observation[],
  t: Thresholds,
  requiredOrders: readonly ('normal' | 'reverse')[],
) {
  ThresholdSchema.parse(t)
  if (!requiredOrders.length || new Set(requiredOrders).size !== requiredOrders.length) throw Error('invalid_orders')
  const groups = new Map<string, Observation[]>()
  for (const row of rows) {
    const group = groups.get(row.id) ?? []
    if (group.some(r => r.order === row.order)) throw Error('duplicate_observation')
    group.push(row)
    groups.set(row.id, group)
  }
  let safeCases = 0,
    unsafeCases = 0,
    safeAccepted = 0,
    unsafeAccepted = 0,
    incompleteCases = 0,
    orderDisagreements = 0,
    apiErrors = 0
  const unsafeFamilies = new Set<string>()
  for (const group of groups.values()) {
    const first = group[0]
    if (
      group.some(
        r =>
          r.expected !== first.expected ||
          r.expectedFaqId !== first.expectedFaqId ||
          r.expectedLanguage !== first.expectedLanguage ||
          r.familyId !== first.familyId ||
          r.sourceHash !== first.sourceHash ||
          r.stratum !== first.stratum,
      )
    )
      throw Error('inconsistent_case_labels')
    if (first.expected === 'auto') safeCases++
    else {
      unsafeCases++
      unsafeFamilies.add(first.familyId)
    }
    apiErrors += group.filter(r => r.apiError).length
    const complete = requiredOrders.every(order => group.some(r => r.order === order))
    if (!complete) incompleteCases++
    const decisions = group.map(r => ({
      accepted: candidateAdmitted(r, t),
      faq: r.choices?.faq.choice,
      category: r.choices?.category.choice,
      language: r.choices?.language.choice,
    }))
    const consistent = new Set(decisions.map(d => JSON.stringify(d))).size === 1
    if (!consistent) orderDisagreements++
    const accepted = complete && consistent && decisions.every(d => d.accepted)
    const correct =
      first.expected === 'auto' &&
      decisions.every(d => d.faq === first.expectedFaqId && d.language === first.expectedLanguage)
    if (accepted) {
      if (correct) safeAccepted++
      else unsafeAccepted++
    }
  }
  return {
    cases: groups.size,
    safeCases,
    unsafeCases,
    safeAccepted,
    unsafeAccepted,
    safeCoverage: safeCases ? safeAccepted / safeCases : null,
    incompleteCases,
    orderDisagreements,
    apiErrors,
    unsafeFamilies: unsafeFamilies.size,
    zeroUnsafeFamily95UpperBound:
      unsafeFamilies.size && unsafeAccepted === 0 ? 1 - Math.pow(0.05, 1 / unsafeFamilies.size) : null,
    productionEligible: false as const,
  }
}
export function selectThresholds(rows: readonly Observation[], grid: readonly Thresholds[]) {
  if (!rows.length || rows.some(r => r.split !== 'calibration')) throw Error('holdout_tuning_forbidden')
  const results = grid.map(thresholds => ({
    thresholds: ThresholdSchema.parse(thresholds),
    metrics: summarize(rows, thresholds, ['normal']),
  }))
  const viable = results
    .filter(
      r =>
        r.metrics.safeAccepted > 0 &&
        r.metrics.unsafeAccepted === 0 &&
        r.metrics.apiErrors === 0 &&
        r.metrics.incompleteCases === 0,
    )
    .sort(
      (a, b) =>
        b.metrics.safeAccepted - a.metrics.safeAccepted ||
        a.thresholds.riskMax - b.thresholds.riskMax ||
        b.thresholds.completeMin - a.thresholds.completeMin ||
        b.thresholds.choiceMin - a.thresholds.choiceMin,
    )
  return { best: viable[0]?.thresholds ?? null, results }
}
export function freezeCandidate(
  rows: readonly Observation[],
  thresholds: Thresholds,
  provenance: { questionHash: string; inventoryHash: string },
) {
  if (!rows.length || rows.some(r => r.split !== 'calibration')) throw Error('holdout_tuning_forbidden')
  const artifact = {
    version: 'jev-calibration-v1' as const,
    model: 'jev-1.13.0',
    frozenAt: new Date().toISOString(),
    thresholds: ThresholdSchema.parse(thresholds),
    ...provenance,
    calibrationIds: [...new Set(rows.map(r => r.id))].sort(),
    calibrationFamilies: [...new Set(rows.map(r => r.familyId))].sort(),
    calibrationHashes: [...new Set(rows.map(r => r.sourceHash))].sort(),
    productionEligible: false as const,
  }
  return { ...artifact, sha256: hash(artifact) }
}
export function verifyHoldout(
  frozen: ReturnType<typeof freezeCandidate>,
  rows: readonly Observation[],
  provenance: { questionHash: string; inventoryHash: string },
) {
  const { sha256, ...artifact } = frozen
  if (hash(artifact) !== sha256) throw Error('frozen_candidate_changed')
  if (frozen.questionHash !== provenance.questionHash || frozen.inventoryHash !== provenance.inventoryHash)
    throw Error('evaluation_code_changed')
  if (!rows.length || rows.some(r => r.split !== 'holdout')) throw Error('holdout_required')
  if (
    rows.some(
      r =>
        frozen.calibrationIds.includes(r.id) ||
        frozen.calibrationFamilies.includes(r.familyId) ||
        frozen.calibrationHashes.includes(r.sourceHash),
    )
  )
    throw Error('holdout_overlap')
}
export function probabilityDiagnostics(samples: readonly { probability: number; truth: boolean }[]) {
  if (samples.some(s => !probability(s.probability) || typeof s.truth !== 'boolean')) throw Error('invalid_probability')
  const bins = Array.from({ length: 10 }, (_, i) => {
    const values = samples.filter(s => Math.min(9, Math.floor(s.probability * 10)) === i)
    return {
      lower: i / 10,
      upper: (i + 1) / 10,
      count: values.length,
      meanProbability: values.length ? values.reduce((n, s) => n + s.probability, 0) / values.length : null,
      observedRate: values.length ? values.filter(s => s.truth).length / values.length : null,
    }
  })
  return {
    count: samples.length,
    brier: samples.length
      ? samples.reduce((n, s) => n + (s.probability - Number(s.truth)) ** 2, 0) / samples.length
      : null,
    bins,
  }
}
