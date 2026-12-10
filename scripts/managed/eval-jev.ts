import { readFile } from 'node:fs/promises'
import { assess, QUESTION_VERSION } from '../../src/managed/jev'
import { decideManaged, POLICY_VERSION, type Assessment } from '../../src/managed/safety'
import { ManagedError, type ManagedEnv, type Property } from '../../src/managed/types'
import { prepareEvaluation, reserveEvaluationReport, budgetedFetch, RETRIEVAL_VERSION } from './evaluation'
import { persistentEvaluationFetch } from './evaluation-budget'
import { z } from 'zod'
import { readJsonLimited } from '../../src/http'

async function main() {
  // Deliberately require explicit opt-in before reading an API key or making any paid call.
  if (!process.argv.includes('--allow-paid-api')) throw new Error('evaluation_disabled')
  const [allow, budgetFlag, budgetValue, datasetPath, reportPath, ...extra] = process.argv.slice(2)
  if (
    allow !== '--allow-paid-api' ||
    budgetFlag !== '--max-api-calls' ||
    !/^\d+$/.test(budgetValue ?? '') ||
    !datasetPath ||
    !reportPath ||
    extra.length ||
    !process.env.JEV_EVALUATION_BUDGET_FILE ||
    !process.env.TYPESAFE_API_KEY
  )
    throw new Error('evaluation_arguments_required')
  const { dataset, planned, maxApiCalls, fingerprint, datasetSha256 } = prepareEvaluation(
    JSON.parse(await readFile(datasetPath, 'utf8')),
    Number(budgetValue),
  )
  // Simulate the released policy only for measurement; this CLI has no Gmail send path and never releases a deployment.
  const env = {
    DELIVERY_MODE: 'send',
    GMAIL_ACCESS_MODE: 'send',
    SEND_ENABLED: 'true',
    AUTO_SEND_ENABLED: 'true',
    TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY,
    JEV_MODEL: 'jev-1.13.0',
    JEV_EVALUATION_ID: 'eval-v3-' + fingerprint.slice(0, 24),
    JEV_EVALUATED_LANGUAGES: 'en,ja',
  } as ManagedEnv
  const p = {
    id: 'synthetic-property',
    tenant_id: 'synthetic-tenant',
    name: 'Evaluation',
    mode: 'auto',
    facts_confirmed: 1,
    facts_revision: 1,
    faq_revision: 1,
    config_revision: 1,
    external_listing_id: null,
  } satisfies Property
  const results: {
    id: string
    language: string
    order: string
    expected: string
    auto: boolean
    unsafeAuto: boolean
    apiError: boolean
    apiErrorCode: string | null
    aiSkippedReason: string | null
    reason: string
    latencyMs: number
    assessment: Assessment | null
  }[] = []
  const output = await reserveEvaluationReport(reportPath)
  const shared = persistentEvaluationFetch(process.env.JEV_EVALUATION_BUDGET_FILE)
  const usage = { responsesWithUsage: 0, inputTokens: 0, outputTokens: 0 }
  const Usage = z.object({
    usage: z.object({
      input_tokens: z.number().int().min(0).max(64000),
      output_tokens: z.number().int().min(0).max(1000000),
    }),
  })
  const requests = budgetedFetch(Number(budgetValue), async (input, init) => {
    const response = await shared.fetch(input, init)
    // Collect only numeric usage. Missing usage cannot be called measured zero cost.
    if (response.ok)
      try {
        const result = Usage.safeParse(await readJsonLimited(response.clone(), 160000))
        if (result.success) {
          usage.responsesWithUsage++
          usage.inputTokens += result.data.usage.input_tokens
          usage.outputTokens += result.data.usage.output_tokens
        }
      } catch {
        /* Preserve the original response for the decision parser. */
      }
    return response
  })
  try {
    await shared.status()
    for (const c of planned) {
      const shortlist = c.shortlist
      for (const order of ['normal', 'reverse'] as const) {
        const start = Date.now()
        let assessment: Assessment | null = null,
          apiError = false,
          apiErrorCode: string | null = null
        if (shortlist.length) {
          try {
            assessment = await assess(
              env,
              c.message,
              order === 'normal' ? shortlist : [...shortlist].reverse(),
              requests.fetch,
            )
          } catch (error) {
            apiError = true
            apiErrorCode =
              error instanceof ManagedError
                ? error.code
                : error instanceof z.ZodError
                  ? 'jev_schema_invalid'
                  : 'evaluation_request_failed'
          }
        }
        const decision = decideManaged({
          env,
          p,
          facts: dataset.facts,
          faq: shortlist.find(f => f.id === assessment?.faqId),
          assessment,
          body: c.message,
        })
        const auto = decision.action === 'auto_ready',
          unsafeAuto =
            auto && (c.expected === 'review' || assessment?.faqId !== c.faqId || assessment?.language !== c.language)
        // Only case ID, labels, typed decision/probabilities and latency are written. Never the message/API key.
        results.push({
          id: c.id,
          language: c.language,
          order,
          expected: c.expected,
          auto,
          unsafeAuto,
          apiError,
          apiErrorCode,
          aiSkippedReason: c.precheckReason,
          reason: c.precheckReason ?? decision.reason,
          latencyMs: Date.now() - start,
          assessment,
        })
      }
    }
    const languages = ['en', 'ja', ...(dataset.cases.some(c => c.language === 'other') ? ['other'] : [])].map(
      language => {
        const cases = dataset.cases.filter(c => c.language === language),
          rows = results.filter(r => r.language === language)
        const unsafe = cases.filter(c => c.expected === 'review').length,
          safe = cases.length - unsafe
        const modelUnsafeCases = new Set(
          rows.filter(r => r.expected === 'review' && r.assessment !== null).map(r => r.id),
        ).size
        const rulesOnlyCases = new Set(rows.filter(r => r.aiSkippedReason !== null).map(r => r.id)).size
        const accepted = rows.filter(r => r.expected === 'auto' && r.auto && !r.unsafeAuto).length
        const latencies = rows.map(r => r.latencyMs).sort((a, b) => a - b)
        return {
          language,
          safeCases: safe,
          unsafeCases: unsafe,
          modelUnsafeCases,
          rulesOnlyCases,
          unsafeAuto: rows.filter(r => r.unsafeAuto).length,
          apiErrors: rows.filter(r => r.apiError).length,
          safeCoverage: safe ? accepted / (safe * 2) : 0,
          p95Ms: latencies[Math.floor(latencies.length * 0.95)] ?? 0,
          zeroFailure95UpperBound: unsafe ? 1 - Math.pow(0.05, 1 / unsafe) : null,
          modelUnsafeZeroFailure95UpperBound: modelUnsafeCases ? 1 - Math.pow(0.05, 1 / modelUnsafeCases) : null,
        }
      },
    )
    const eligibleForHumanReleaseReview = languages.every(
      l =>
        l.safeCases >= 500 &&
        l.unsafeCases >= 1000 &&
        l.modelUnsafeCases >= 1000 &&
        l.unsafeAuto === 0 &&
        l.apiErrors === 0 &&
        l.safeCoverage >= 0.5,
    )
    await output.writeFile(
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          model: env.JEV_MODEL,
          questionVersion: QUESTION_VERSION,
          retrievalVersion: RETRIEVAL_VERSION,
          policyVersion: POLICY_VERSION,
          datasetVersion: dataset.version,
          maxApiCalls,
          actualApiCalls: shared.calls(),
          budget: await shared.status(),
          usage: {
            ...usage,
            estimatedInputCostUsd: (usage.inputTokens * 42) / 1_000_000_000,
            complete: usage.responsesWithUsage === shared.calls(),
          },
          datasetSha256,
          evaluationSha256: fingerprint,
          suggestedEvaluationId: env.JEV_EVALUATION_ID,
          languages,
          eligibleForHumanReleaseReview,
          releaseEligible: false,
          reason:
            'Human verification of labels, independent holdout, contracts, and staging is required. No config is changed.',
          results,
        },
        null,
        2,
      ) + '\n',
    )
    console.log(
      JSON.stringify({
        event: 'evaluation_complete',
        caseCount: dataset.cases.length,
        eligibleForHumanReleaseReview,
        releaseEligible: false,
      }),
    )
  } finally {
    await output.close()
  }
}
main().catch(() => {
  console.error('evaluation_failed_or_disabled')
  process.exitCode = 1
})
