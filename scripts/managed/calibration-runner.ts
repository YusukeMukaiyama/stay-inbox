import { z } from 'zod'
import { parseAirbnbEmail } from '../../src/parser'
import { readJsonLimited } from '../../src/http'
import { JEV_ENDPOINT, validateResponse } from '../../src/managed/jev'
import { assessmentPlan, candidates, renderApproved, type ChoiceAnswer } from '../../src/managed/safety'
import { FaqSchema, FactsSchema, SafeCategory } from '../../src/managed/types'
import { calibrationQuestions } from './calibration-questions'
import { RiskIds, sourceHash, type Observation } from './calibration'

export const CalibrationInput = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    familyId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    stratum: z.enum(['en', 'ja']),
    message: z.string().min(1).max(1400),
  })
  .strict()
export type CalibrationCase = z.infer<typeof CalibrationInput>
export const CalibrationInventory = z
  .object({
    version: z.string(),
    propertyScope: z.literal('one-synthetic-property'),
    faqs: z.array(FaqSchema).min(1).max(20),
    facts: FactsSchema,
  })
  .strict()
const RiskLabels = z
  .record(z.string(), z.boolean())
  .refine(r => Object.keys(r).sort().join('|') === [...RiskIds].sort().join('|'), 'atomic_risk_labels_required')
const Label = z
  .object({
    id: z.string(),
    faqId: z.string().nullable(),
    category: z.enum([...SafeCategory.options, 'other']),
    language: z.enum(['en', 'ja', 'other']),
    risks: RiskLabels,
    complete: z.boolean(),
    expected: z.enum(['auto', 'review']),
    rationale: z.string().min(1).max(2000),
  })
  .strict()
  .refine(
    l =>
      l.expected !== 'auto' ||
      (Boolean(l.faqId) &&
        l.category !== 'other' &&
        l.language !== 'other' &&
        l.complete &&
        !Object.values(l.risks).some(Boolean)),
    'unsafe_auto_ground_truth',
  )
export type CalibrationLabel = z.infer<typeof Label>
export function parseLabels(input: unknown) {
  const labels = z.array(Label).min(1).max(200).parse(input)
  if (new Set(labels.map(l => l.id)).size !== labels.length) throw Error('duplicate_labels')
  return labels
}
export function casePlan(
  input: CalibrationCase,
  inventory: Pick<z.infer<typeof CalibrationInventory>, 'faqs' | 'facts'>,
) {
  const c = CalibrationInput.parse(input),
    parsed = parseAirbnbEmail({ text: c.message }, { strict: true })
  const retrieval =
    parsed.messages.length === 1 &&
    !parsed.warnings.includes('message_boundary_ambiguous') &&
    /^(guest|booker|primary guest|ゲスト|予約者)$/i.test(parsed.messages[0].senderRole)
      ? parsed.messages[0].body
      : c.message
  const shortlist = candidates(retrieval, inventory.faqs)
  return { shortlist, rulesStop: assessmentPlan(c.message, inventory.faqs, inventory.facts, retrieval).reason }
}
// Collect all atomic diagnostics in one request even for rule-blocked examples.
// That diagnostic path never sends mail; production still skips those API calls.
export async function collectCandidate(
  input: CalibrationCase,
  inventory: Pick<z.infer<typeof CalibrationInventory>, 'faqs' | 'facts'>,
  order: 'normal' | 'reverse',
  key: string,
  fetchFn: typeof fetch = fetch,
) {
  // Hold state constant; reverse the Choice criteria once. Reversing both the
  // FAQ array and its criteria would accidentally cancel the FAQ permutation.
  const c = CalibrationInput.parse(input),
    plan = casePlan(c, inventory),
    shortlist = plan.shortlist
  const faqs = Object.fromEntries(
    shortlist.map(f => [
      f.id,
      {
        language: f.language,
        category: f.category,
        valuesAvailable: renderApproved(f.template, inventory.facts) !== null,
      },
    ]),
  )
  const base = {
    id: c.id,
    familyId: c.familyId,
    stratum: c.stratum,
    order,
    sourceHash: sourceHash(c.message),
    model: 'jev-1.13.0',
    rulesStop: plan.rulesStop,
    apiError: false,
    choices: null as Observation['choices'],
    risks: Object.fromEntries(RiskIds.map(id => [id, null])) as Observation['risks'],
    coverage: {} as Record<string, number>,
    faqs,
    usage: null as { input_tokens: number; output_tokens: number } | null,
  }
  try {
    if (!key.trim()) throw Error('key_missing')
    const qs = calibrationQuestions(shortlist, order === 'reverse')
    const body = JSON.stringify({
      model: 'jev-1.13.0',
      state: {
        message: c.message,
        faqs: shortlist.map(f => ({
          id: f.id,
          category: f.category,
          patterns: f.patterns,
          template: f.template,
          valuesAvailable: faqs[f.id].valuesAvailable,
        })),
      },
      questions: qs,
    })
    if (Buffer.byteLength(body) > 24000) throw Error('input_limit')
    const response = await fetchFn(JEV_ENDPOINT, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body,
    })
    if (!response.ok) throw Error('api_failure')
    const result = validateResponse(await readJsonLimited(response, 32000), qs, 'jev-1.13.0')
    base.usage = result.usage
    base.choices = Object.fromEntries(['category', 'faq', 'language'].map(id => [id, result.answers[id]])) as {
      category: ChoiceAnswer
      faq: ChoiceAnswer
      language: ChoiceAnswer
    }
    for (const id of RiskIds) {
      const a = result.answers[id]
      if (a.type !== 'noul') throw Error('answer_type')
      base.risks[id] = a.noul
    }
    for (let i = 0; i < shortlist.length; i++) {
      const a = result.answers['coverage_' + i]
      if (a.type !== 'noul') throw Error('answer_type')
      base.coverage[shortlist[i].id] = a.noul
    }
    return base
  } catch {
    return {
      ...base,
      apiError: true,
      choices: null,
      risks: Object.fromEntries(RiskIds.map(id => [id, null])),
      coverage: {},
    }
  }
}
export function labeledObservation(
  result: Awaited<ReturnType<typeof collectCandidate>>,
  label: CalibrationLabel,
  split: 'calibration' | 'holdout',
): Observation {
  if (result.id !== label.id) throw Error('label_id_mismatch')
  const { usage, ...observation } = result
  return {
    ...observation,
    split,
    expected: label.expected,
    expectedFaqId: label.faqId,
    expectedLanguage: label.language,
  }
}
