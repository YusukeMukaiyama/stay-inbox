import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { assessmentPlan, POLICY_VERSION } from '../../src/managed/safety'
import { FactsSchema, FaqSchema } from '../../src/managed/types'
import { QUESTION_VERSION } from '../../src/managed/jev'
import { parseAirbnbEmail } from '../../src/parser'
export const RETRIEVAL_VERSION = 'guest-block-v2-normalized-terms'

const Dataset = z
  .object({
    version: z.string(),
    facts: FactsSchema,
    faqs: z.array(FaqSchema).max(200),
    cases: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
            language: z.enum(['en', 'ja', 'other']),
            message: z.string().min(1).max(4000),
            expected: z.enum(['auto', 'review']),
            faqId: z.string().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(10_000),
  })
  .strict()

export function prepareEvaluation(input: unknown, budget: number) {
  const dataset = Dataset.parse(input)
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > 40_000) throw new Error('invalid_evaluation_budget')
  if (new Set(dataset.faqs.map(f => f.id)).size !== dataset.faqs.length) throw new Error('duplicate_faq_ids')
  if (
    new Set(dataset.cases.map(c => c.id)).size !== dataset.cases.length ||
    new Set(dataset.cases.map(c => c.message)).size !== dataset.cases.length
  )
    throw new Error('duplicate_case_ids_or_messages')
  for (const c of dataset.cases) {
    if (c.expected === 'auto' && !dataset.faqs.some(f => f.id === c.faqId && f.language === c.language && f.autoSendOk))
      throw new Error('invalid_safe_label')
  }
  const planned = dataset.cases.map(c => {
    const parsed = parseAirbnbEmail({ text: c.message }, { strict: true })
    const retrievalText =
      parsed.messages.length === 1 &&
      !parsed.warnings.includes('message_boundary_ambiguous') &&
      /^(guest|booker|primary guest|ゲスト|予約者)$/i.test(parsed.messages[0].senderRole)
        ? parsed.messages[0].body
        : c.message
    const plan = assessmentPlan(c.message, dataset.faqs, dataset.facts, retrievalText)
    return { ...c, shortlist: plan.shortlist, precheckReason: plan.reason }
  })
  // Two orders, each with classification and selected-FAQ completeness. No automatic retry.
  const maxApiCalls = planned.reduce((n, c) => n + (c.shortlist.length ? 4 : 0), 0)
  if (maxApiCalls > budget) throw new Error('evaluation_budget_exceeded')
  return {
    dataset,
    planned,
    maxApiCalls,
    datasetSha256: createHash('sha256').update(JSON.stringify(dataset)).digest('hex'),
    fingerprint: createHash('sha256')
      .update(QUESTION_VERSION + '\n' + RETRIEVAL_VERSION + '\n' + POLICY_VERSION + '\n' + JSON.stringify(dataset))
      .digest('hex'),
  }
}

// Reserve before the first paid request; a collision or missing directory cannot waste the run.
// A crashed run leaves an incomplete file and must use a fresh output path on a later approved run.
export function reserveEvaluationReport(path: string) {
  return open(path, 'wx', 0o600)
}

export function budgetedFetch(budget: number, fetchFn: typeof fetch = fetch) {
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > 40_000) throw new Error('invalid_evaluation_budget')
  let calls = 0
  const limited: typeof fetch = async (...args) => {
    if (calls >= budget) throw new Error('evaluation_budget_exceeded')
    calls++ // reserve synchronously before I/O, including failed attempts
    return fetchFn(...args)
  }
  return { fetch: limited, calls: () => calls }
}
