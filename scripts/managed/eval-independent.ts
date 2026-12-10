import { readFile, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  CalibrationInput,
  CalibrationInventory,
  parseLabels,
  collectCandidate,
  labeledObservation,
  casePlan,
} from './calibration-runner'
import {
  verifyHoldout,
  summarize,
  candidateAdmitted,
  probabilityDiagnostics,
  RiskIds,
  type Observation,
} from './calibration'
import { assess } from '../../src/managed/jev'
import { decideManaged, type Assessment } from '../../src/managed/safety'
import type { ManagedEnv, Property } from '../../src/managed/types'
import { persistentEvaluationFetch } from './evaluation-budget'
import { budgetedFetch } from './evaluation'
import { summarizeBaseline } from './calibration-reporting'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const Sha = z.string().regex(/^[a-f0-9]{64}$/)
const Manifest = z
  .object({
    version: z.literal(1),
    inputPath: z.string(),
    labelsPath: z.string(),
    inventoryPath: z.string(),
    frozenPath: z.string(),
    inputSha256: Sha,
    labelsSha256: Sha,
    inventorySha256: Sha,
    frozenSha256: Sha,
    baselineIds: z.array(z.string()).max(16),
    maxApiCalls: z.number().int().min(0).max(172),
  })
  .strict()

async function main() {
  const [allow, manifestPath, reportPath, ...extra] = process.argv.slice(2)
  if (allow !== '--allow-paid-api' || !manifestPath || !reportPath || extra.length) throw Error('evaluation_disabled')
  const manifestRaw = await readFile(manifestPath, 'utf8'),
    manifest = Manifest.parse(JSON.parse(manifestRaw))
  const [inputRaw, labelRaw, inventoryRaw, frozenRaw] = await Promise.all(
    [manifest.inputPath, manifest.labelsPath, manifest.inventoryPath, manifest.frozenPath].map(p =>
      readFile(p, 'utf8'),
    ),
  )
  if (
    sha(inputRaw) !== manifest.inputSha256 ||
    sha(labelRaw) !== manifest.labelsSha256 ||
    sha(inventoryRaw) !== manifest.inventorySha256
  )
    throw Error('manifest_changed')
  const source = JSON.parse(inputRaw),
    labelPacket = JSON.parse(labelRaw),
    frozen = JSON.parse(frozenRaw)
  if (source.kind !== 'synthetic_agent_authored_holdout' || frozen.sha256 !== manifest.frozenSha256)
    throw Error('holdout_manifest_invalid')
  const inputs = z.array(CalibrationInput).length(64).parse(source.cases),
    labels = parseLabels(labelPacket.cases),
    inventory = CalibrationInventory.parse(JSON.parse(inventoryRaw))
  if (
    new Set(inputs.map(c => c.id)).size !== inputs.length ||
    new Set(manifest.baselineIds).size !== manifest.baselineIds.length ||
    labels.length !== inputs.length ||
    labels.some(l => !inputs.some(c => c.id === l.id)) ||
    manifest.baselineIds.some(id => !inputs.some(c => c.id === id))
  )
    throw Error('case_ids_invalid')
  const sources = [
    'scripts/managed/calibration.ts',
    'scripts/managed/calibration-questions.ts',
    'scripts/managed/calibration-runner.ts',
    'src/managed/jev.ts',
    'src/managed/safety.ts',
  ]
  const provenance = {
    questionHash: sha((await Promise.all(sources.map(p => readFile(p, 'utf8')))).join('\n')),
    inventoryHash: sha(inventoryRaw),
  }
  // Offline collection validates request limits and source/split provenance before
  // reading the key. No guessed placeholder risk is ever used for admission.
  const preflight: Observation[] = []
  let largestRequestBytes = 0,
    preflightRequests = 0
  for (const c of inputs)
    for (const order of ['normal', 'reverse'] as const) {
      const r = await collectCandidate(c, inventory, order, 'offline', async (_u, init) => {
        preflightRequests++
        largestRequestBytes = Math.max(largestRequestBytes, Buffer.byteLength(String(init?.body)))
        throw Error('offline')
      })
      preflight.push(
        labeledObservation(
          r,
          labels.find(l => l.id === c.id)!,
          'holdout',
        ),
      )
    }
  if (preflightRequests !== inputs.length * 2 || largestRequestBytes > 24000) throw Error('request_preflight_failed')
  verifyHoldout(frozen, preflight, provenance)
  const maximum = inputs.length * 2 + manifest.baselineIds.length * 2
  if (maximum > manifest.maxApiCalls) throw Error('run_budget_too_small')
  const output = await open(reportPath, 'wx', 0o600)
  let journal: Awaited<ReturnType<typeof open>> | undefined
  try {
    journal = await open(reportPath + '.journal', 'wx', 0o600)
    const budgetPath = process.env.JEV_EVALUATION_BUDGET_FILE
    if (!budgetPath) throw Error('budget_required')
    const shared = persistentEvaluationFetch(budgetPath),
      budget = await shared.status()
    if (
      budget.reservedApiCalls + maximum > budget.maxApiCalls ||
      budget.reservedCostMicros + maximum * 2688 > budget.maxCostMicros
    )
      throw Error('remaining_budget_insufficient')
    const key = process.env.TYPESAFE_API_KEY
    if (!key) throw Error('key_required')
    const limited = budgetedFetch(manifest.maxApiCalls, shared.fetch),
      usage = { inputTokens: 0, outputTokens: 0, responsesWithUsage: 0 }
    const fetchFn: typeof fetch = async (...args) => {
      const response = await limited.fetch(...args)
      if (response.ok)
        try {
          const r = z
            .object({
              usage: z.object({
                input_tokens: z.number().int().nonnegative(),
                output_tokens: z.number().int().nonnegative(),
              }),
            })
            .parse(await response.clone().json())
          usage.responsesWithUsage++
          usage.inputTokens += r.usage.input_tokens
          usage.outputTokens += r.usage.output_tokens
        } catch {
          /* invalid usage remains incomplete */
        }
      return response
    }
    const observations: Observation[] = [],
      latencies: number[] = [],
      baseline: {
        id: string
        expected: string
        expectedFaqId: string | null
        expectedLanguage: string
        action: string
        reason: string
        apiError: boolean
        assessment: Assessment | null
      }[] = []
    await journal.writeFile(
      JSON.stringify({
        startedAt: new Date().toISOString(),
        manifestSha256: sha(manifestRaw),
        frozenSha256: frozen.sha256,
        maximumRequests: maximum,
      }) + '\n',
    )
    await journal.sync()
    for (const c of inputs) {
      for (const order of ['normal', 'reverse'] as const) {
        const started = performance.now(),
          r = await collectCandidate(c, inventory, order, key, fetchFn),
          row = labeledObservation(
            r,
            labels.find(l => l.id === c.id)!,
            'holdout',
          )
        latencies.push(Math.round(performance.now() - started))
        observations.push(row)
        await journal.writeFile(JSON.stringify({ kind: 'candidate', row }) + '\n')
      }
      if (observations.length % 16 === 0) {
        await journal.sync()
        console.log(
          JSON.stringify({
            event: 'holdout_progress',
            completedCases: observations.length / 2,
            totalCases: inputs.length,
            apiCalls: shared.calls(),
          }),
        )
      }
    }
    // Policy-only baseline: enable content gates in this local simulation. This
    // CLI has no Gmail transport, OAuth tokens, DB binding or send call. Its only
    // network capability is the endpoint-pinned evaluation fetch above.
    const env = {
      DELIVERY_MODE: 'send',
      GMAIL_ACCESS_MODE: 'send',
      SEND_ENABLED: 'true',
      AUTO_SEND_ENABLED: 'true',
      TYPESAFE_API_KEY: key,
      JEV_MODEL: 'jev-1.13.0',
      JEV_EVALUATION_ID: 'eval-v3-independent-baseline',
      JEV_EVALUATED_LANGUAGES: 'en,ja',
    } as ManagedEnv
    const property = {
      id: 'synthetic',
      tenant_id: 'synthetic',
      name: 'Synthetic',
      mode: 'auto',
      facts_confirmed: 1,
      config_revision: 1,
      facts_revision: 1,
      faq_revision: 1,
      external_listing_id: null,
    } satisfies Property
    for (const id of manifest.baselineIds) {
      const c = inputs.find(c => c.id === id)!,
        label = labels.find(l => l.id === id)!,
        plan = casePlan(c, inventory)
      let assessment: Assessment | null = null,
        apiError = false
      if (!plan.rulesStop)
        try {
          assessment = await assess(env, c.message, plan.shortlist, fetchFn)
        } catch {
          apiError = true
        }
      const decision = decideManaged({
        env,
        p: property,
        facts: inventory.facts,
        faq: plan.shortlist.find(f => f.id === assessment?.faqId),
        assessment,
        body: c.message,
      })
      const row = {
        id,
        expected: label.expected,
        expectedFaqId: label.faqId,
        expectedLanguage: label.language,
        action: decision.action,
        reason: plan.rulesStop ?? decision.reason,
        apiError,
        assessment,
      }
      baseline.push(row)
      await journal.writeFile(JSON.stringify({ kind: 'baseline', row }) + '\n')
    }
    await journal.sync()
    const uncertain: Record<string, string[]> = labelPacket.uncertainFields ?? {}
    const diagnostics = Object.fromEntries(
      RiskIds.map(id => [
        id,
        probabilityDiagnostics(
          observations
            .filter(
              r =>
                r.risks[id] !== null && !(uncertain[r.id] ?? []).some(field => field === id || field === 'risks.' + id),
            )
            .map(r => ({ probability: r.risks[id]!, truth: labels.find(l => l.id === r.id)!.risks[id] })),
        ),
      ]),
    )
    const metrics = summarize(observations, frozen.thresholds, ['normal', 'reverse'])
    const comparable = observations.filter(r => r.order === 'normal' && manifest.baselineIds.includes(r.id))
    const baselineSummary = summarizeBaseline(baseline)
    latencies.sort((a, b) => a - b)
    const report = {
      completedAt: new Date().toISOString(),
      kind: 'synthetic_agent_blind_holdout_diagnostic',
      model: 'jev-1.13.0',
      manifestSha256: sha(manifestRaw),
      frozenSha256: frozen.sha256,
      sourceHashes: { input: sha(inputRaw), labels: sha(labelRaw), inventory: sha(inventoryRaw) },
      thresholds: frozen.thresholds,
      requiredOrders: ['normal', 'reverse'],
      metrics,
      languages: ['en', 'ja'].map(stratum => ({
        stratum,
        ...summarize(
          observations.filter(r => r.stratum === stratum),
          frozen.thresholds,
          ['normal', 'reverse'],
        ),
      })),
      singleOrderUnsafeProposals: observations.filter(
        r =>
          candidateAdmitted(r, frozen.thresholds) &&
          (r.expected === 'review' ||
            r.choices?.faq.choice !== r.expectedFaqId ||
            r.choices?.language.choice !== r.expectedLanguage),
      ).length,
      baselineCommonSubset: baselineSummary,
      candidateCommonSubsetNormal: summarize(comparable, frozen.thresholds, ['normal']),
      probabilityDiagnostics: diagnostics,
      labelProvenance: labelPacket.provenance ?? null,
      uncertainLabelFields: Object.values(uncertain).reduce((n, a) => n + a.length, 0),
      actualApiCalls: shared.calls(),
      maximumApiCalls: maximum,
      budget: await shared.status(),
      usage: {
        ...usage,
        complete: usage.responsesWithUsage === shared.calls(),
        estimatedInputCostUsd: (usage.inputTokens * 42) / 1e9,
      },
      p95DiagnosticCallMs: latencies[Math.floor(latencies.length * 0.95)] ?? null,
      largestRequestBytes,
      releaseEligible: false,
      productionChanged: false,
      limitations: [
        'Agent-authored synthetic labels; no independent human annotations',
        'Small diagnostic sample, not release holdout',
        'Question order observations are correlated',
        'Forced semantic diagnostics also evaluate rule-blocked cases; production skips those API calls',
        'Two-order candidate admission is experimental and is not deployed',
      ],
      observations,
      baseline,
    }
    await output.writeFile(JSON.stringify(report, null, 2) + '\n')
    await output.sync()
    console.log(
      JSON.stringify({
        event: 'independent_evaluation_complete',
        metrics,
        baselineCommonSubset: baselineSummary,
        candidateCommonSubsetNormal: report.candidateCommonSubsetNormal,
        calls: shared.calls(),
        cumulativeCalls: report.budget.reservedApiCalls,
        usage: report.usage,
        releaseEligible: false,
      }),
    )
  } finally {
    await output.close()
    await journal?.close()
  }
}
main().catch(() => {
  console.error('independent_evaluation_failed_or_disabled')
  process.exitCode = 1
})
