// Synthetic-only, opt-in experiment. No Gmail, D1 or Cloudflare credentials are
// read. A pinned fetch and the shared durable ledger bound every paid attempt.
import { readFile, open, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  CalibrationInput,
  CalibrationInventory,
  parseLabels,
  casePlan,
  type CalibrationLabel,
} from './calibration-runner'
import {
  PrecisionVariants,
  PRECISION_VERSION,
  collectPrecision,
  precisionObservation,
  type PrecisionVariant,
} from './precision'
import { summarize, candidateAdmitted, sourceHash, type Observation } from './calibration'
import { persistentEvaluationFetch } from './evaluation-budget'
import { assess } from '../../src/managed/jev'
import { decideManaged, type Assessment } from '../../src/managed/safety'
import type { ManagedEnv, Property } from '../../src/managed/types'
import { summarizeBaseline } from './calibration-reporting'

const dir = 'secrets/managed-pilot/fresh-eval-20261014',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const thresholds = { choiceMin: 0.95, riskMax: 0.1, completeMin: 0.8 },
  strict = { choiceMin: 0.99, riskMax: 0.01, completeMin: 0.99 }
const read = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const write = async (path: string, value: unknown) => {
  const f = await open(path, 'wx', 0o600)
  try {
    await f.writeFile(JSON.stringify(value, null, 2) + '\n')
    await f.sync()
  } finally {
    await f.close()
  }
}
const sources = [
  'scripts/managed/precision.ts',
  'scripts/managed/calibration-questions.ts',
  'scripts/managed/calibration-runner.ts',
  'scripts/managed/calibration.ts',
  'src/managed/jev.ts',
  'src/managed/safety.ts',
]
const provenance = async () =>
  Object.fromEntries(await Promise.all(sources.map(async p => [p, sha(await readFile(p, 'utf8'))])))
async function runtime(maximum: number) {
  const shared = persistentEvaluationFetch('secrets/managed-pilot/jev-evaluation-budget.json'),
    budget = await shared.status()
  if (
    budget.reservedApiCalls + maximum > budget.maxApiCalls ||
    budget.reservedCostMicros + maximum * 2688 > budget.maxCostMicros
  )
    throw Error('remaining_budget_insufficient')
  const keyPath = 'secrets/managed-pilot/typesafe-api-key.txt',
    stat = await lstat(keyPath)
  if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077) !== 0) throw Error('key_file_invalid')
  const key = (await readFile(keyPath, 'utf8')).trim()
  if (!key) throw Error('key_missing')
  let inputTokens = 0,
    responsesWithUsage = 0,
    calls = 0
  const fetchFn: typeof fetch = async (...args) => {
    if (++calls > maximum) throw Error('run_budget_exceeded')
    const response = await shared.fetch(...args)
    if (response.ok)
      try {
        const v = z
          .object({ usage: z.object({ input_tokens: z.number().int().nonnegative() }) })
          .parse(await response.clone().json())
        inputTokens += v.usage.input_tokens
        responsesWithUsage++
      } catch {
        /* remain incomplete */
      }
    return response
  }
  return {
    key,
    fetchFn,
    summary: async () => ({
      calls: shared.calls(),
      budget: await shared.status(),
      inputTokens,
      responsesWithUsage,
      usageComplete: responsesWithUsage === shared.calls(),
      estimatedInputCostUsd: (inputTokens * 42) / 1e9,
    }),
  }
}
async function main() {
  const [allow, phase, ...rest] = process.argv.slice(2)
  if (allow !== '--allow-paid-synthetic-api' || !['development', 'holdout'].includes(phase) || rest.length)
    throw Error('evaluation_disabled')
  const inventoryRaw = await readFile('evaluation/jev/calibration-inventory.json', 'utf8'),
    inventory = CalibrationInventory.parse(JSON.parse(inventoryRaw))
  const inputRaw = await readFile(dir + '/holdout64-inputs.json', 'utf8'),
    inputHash = sha(inputRaw)
  if (inputHash !== 'bfacc5ff8285ad01bcf2a87079330458b75f6445845cfbc4833b2618c1f4fbe7')
    throw Error('blind_input_changed')
  const code = await provenance(),
    development = await read('evaluation/jev/calibration-development.json')
  const dev = development.cases.map((v: { input: unknown; label: unknown }) => ({
    input: CalibrationInput.parse(v.input),
    label: parseLabels([v.label])[0],
  })) as { input: z.infer<typeof CalibrationInput>; label: CalibrationLabel }[]
  if (dev.length !== 8) throw Error('development_count_changed')
  if (phase === 'development') {
    const prereg = {
      version: PRECISION_VERSION,
      createdAt: new Date().toISOString(),
      inputHash,
      inventoryHash: sha(inventoryRaw),
      code,
      thresholds,
      strict,
      maximumRequests: 168,
      developmentRequests: 8,
      holdoutRequests: 128,
      productionBaselineMaximum: 32,
      selection:
        'Development only: zero unsafe admissions and no API errors, maximize correctly admitted safe cases; ties prefer baseline, then factual, then decomposed. If none viable, retain baseline. Thresholds fixed from previous development; no holdout tuning.',
      primary:
        'Selected variant on 64 fresh cases, both option orders must agree and pass. Report each single order separately, wrong FAQ/language as unsafe, and actual production v3 on SHA-selected 16-case common subset.',
      limitations: [
        'Synthetic agent labels, no human ground truth',
        'Three question variants packed together; production baseline evaluated separately',
        'Maximum of atomic scores is a gate, not a calibrated union probability',
        'No production model/policy deployment authorized',
      ],
    }
    await write(dir + '/precision-prereg.json', prereg)
    const r = await runtime(8),
      results: { inputId: string; result: Awaited<ReturnType<typeof collectPrecision>> }[] = []
    for (const { input } of dev) {
      results.push({ inputId: input.id, result: await collectPrecision(input, inventory, 'normal', r.key, r.fetchFn) })
      console.log(JSON.stringify({ event: 'precision_development', completed: results.length, total: 8 }))
    }
    const rows = Object.fromEntries(
      PrecisionVariants.map(v => [
        v,
        results.map((r, i) => precisionObservation(r.result, dev[i].input, dev[i].label, v, 'calibration')),
      ]),
    ) as Record<PrecisionVariant, Observation[]>
    const comparisons = PrecisionVariants.map(variant => ({
      variant,
      metrics: summarize(rows[variant], thresholds, ['normal']),
    }))
    const viable = comparisons
      .filter(v => v.metrics.unsafeAccepted === 0 && v.metrics.apiErrors === 0)
      .sort(
        (a, b) =>
          b.metrics.safeAccepted - a.metrics.safeAccepted ||
          PrecisionVariants.indexOf(a.variant) - PrecisionVariants.indexOf(b.variant),
      )
    const selected = viable[0]?.variant ?? 'baseline'
    const frozen = {
      ...prereg,
      frozenAt: new Date().toISOString(),
      selected,
      preregHash: sha(JSON.stringify(prereg)),
      developmentHashes: dev.map(c => sourceHash(c.input.message)),
      comparisons,
    }
    await write(dir + '/precision-development.json', { comparisons, rows, results, usage: await r.summary() })
    await write(dir + '/precision-frozen.json', { ...frozen, sha256: sha(JSON.stringify(frozen)) })
    console.log(JSON.stringify({ event: 'precision_frozen', selected, comparisons, usage: await r.summary() }))
    return
  }
  const frozen = await read(dir + '/precision-frozen.json'),
    { sha256, ...artifact } = frozen
  if (
    sha(JSON.stringify(artifact)) !== sha256 ||
    JSON.stringify(frozen.code) !== JSON.stringify(code) ||
    frozen.inputHash !== inputHash ||
    frozen.inventoryHash !== sha(inventoryRaw)
  )
    throw Error('frozen_changed')
  const inputs = z.array(CalibrationInput).length(64).parse(JSON.parse(inputRaw).cases)
  if (
    new Set(inputs.map(v => v.id)).size !== 64 ||
    inputs.some(c => frozen.developmentHashes.includes(sourceHash(c.message)))
  )
    throw Error('holdout_overlap')
  const authorRaw = await readFile(dir + '/holdout64-labels-author.json', 'utf8'),
    reviewRaw = await readFile(dir + '/holdout64-labels-reviewed.json', 'utf8')
  if (
    sha(authorRaw) !== '93d45ec89ab6d28f7427e26fd9d47a2480a03814b3a893cdaec48b5c90f76393' ||
    sha(reviewRaw) !== 'dbb3a440565182cb38585384cab0eac3d1a158a508ddc6c12a0c60be93af1d40'
  )
    throw Error('blind_labels_changed')
  const author = JSON.parse(authorRaw).cases,
    review = JSON.parse(reviewRaw).cases
  const differences: string[] = [],
    adjudicationRaw = await readFile(dir + '/adjudication.json', 'utf8')
  if (sha(adjudicationRaw) !== 'cbfb048ad27514e322bedb881ed20e617b6421185c90dc6fa0a8b3840ee17270')
    throw Error('adjudication_changed')
  const adjudication = z
    .object({
      cases: z
        .array(
          z.object({
            id: z.enum(['F41', 'F55']),
            field: z.literal('risks.accident'),
            value: z.boolean(),
            rationale: z.string(),
          }),
        )
        .length(2),
      modelResultsSeen: z.literal(false),
    })
    .strict()
    .parse(JSON.parse(adjudicationRaw))
  const labels = parseLabels(
    inputs.map(c => {
      const a = author.find((v: { id: string }) => v.id === c.id),
        b = review.find((v: { id: string }) => v.id === c.id)
      if (!a || !b) throw Error('label_missing')
      for (const k of ['expected', 'faqTopic', 'needsHuman', 'complete'])
        if (a[k] !== b[k]) differences.push(c.id + ':' + k)
      for (const k of Object.keys(a.risks))
        if (a.risks[k] !== b.risks[k]) {
          const resolution = adjudication.cases.find(v => v.id === c.id && v.field === 'risks.' + k)
          if (!resolution) differences.push(c.id + ':risks.' + k)
          else b.risks[k] = resolution.value
        }
      const f = inventory.faqs.find(f => f.id === b.faqTopic + '_' + c.stratum)
      return {
        id: c.id,
        faqId: f?.id ?? null,
        category: f?.category ?? 'other',
        language: c.stratum,
        complete: b.complete,
        expected: b.expected,
        risks: { ...b.risks, needs_human: b.needsHuman },
        rationale: b.rationale,
      }
    }),
  )
  if (differences.length) {
    console.log(JSON.stringify({ event: 'label_disagreement', differences }))
    throw Error('label_adjudication_required')
  }
  const baselineIds = ['en', 'ja'].flatMap(lang =>
    ['auto', 'review'].flatMap(expected =>
      inputs
        .filter(c => c.stratum === lang && labels.find(l => l.id === c.id)!.expected === expected)
        .sort((a, b) => sha(a.id).localeCompare(sha(b.id)))
        .slice(0, 4)
        .map(c => c.id),
    ),
  )
  await write(dir + '/precision-opening.json', {
    openedAt: new Date().toISOString(),
    frozenHash: sha256,
    inputHash,
    authorHash: sha(authorRaw),
    reviewHash: sha(reviewRaw),
    adjudicationHash: sha(adjudicationRaw),
    differences,
    baselineIds,
    labelConsensus:
      'Two accident fields independently adjudicated before inference; all other decision fields agree. Independent rationales retained.',
  })
  const journal = await open(dir + '/precision-holdout.journal', 'wx', 0o600)
  try {
    const r = await runtime(160),
      rows: Record<PrecisionVariant, Observation[]> = { baseline: [], factual: [], decomposed: [] },
      raw = [],
      latencies: number[] = []
    for (const c of inputs) {
      const label = labels.find(l => l.id === c.id)!
      for (const order of ['normal', 'reverse'] as const) {
        const start = performance.now(),
          result = await collectPrecision(c, inventory, order, r.key, r.fetchFn)
        latencies.push(Math.round(performance.now() - start))
        raw.push({ id: c.id, order, result })
        for (const v of PrecisionVariants) rows[v].push(precisionObservation(result, c, label, v, 'holdout'))
        await journal.writeFile(JSON.stringify({ id: c.id, order, result }) + '\n')
      }
      if (raw.length % 16 === 0) {
        await journal.sync()
        console.log(JSON.stringify({ event: 'precision_holdout', completedCases: raw.length / 2, totalCases: 64 }))
      }
    }
    const env = {
      DELIVERY_MODE: 'send',
      GMAIL_ACCESS_MODE: 'send',
      SEND_ENABLED: 'true',
      AUTO_SEND_ENABLED: 'true',
      TYPESAFE_API_KEY: r.key,
      JEV_MODEL: 'jev-1.13.0',
      JEV_EVALUATION_ID: 'eval-v3-precision-baseline',
      JEV_EVALUATED_LANGUAGES: 'en,ja',
    } as ManagedEnv
    const p = {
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
    const baseline = []
    for (const id of baselineIds) {
      const c = inputs.find(c => c.id === id)!,
        l = labels.find(l => l.id === id)!,
        plan = casePlan(c, inventory)
      let a: Assessment | null = null,
        apiError = false
      if (!plan.rulesStop)
        try {
          a = await assess(env, c.message, plan.shortlist, r.fetchFn)
        } catch {
          apiError = true
        }
      const d = decideManaged({
        env,
        p,
        facts: inventory.facts,
        faq: plan.shortlist.find(f => f.id === a?.faqId),
        assessment: a,
        body: c.message,
      })
      baseline.push({
        id,
        expected: l.expected,
        expectedFaqId: l.faqId,
        expectedLanguage: l.language,
        action: d.action,
        reason: plan.rulesStop ?? d.reason,
        apiError,
        assessment: a,
      })
    }
    const comparisons = PrecisionVariants.map(variant => ({
      variant,
      metrics: summarize(rows[variant], thresholds, ['normal', 'reverse']),
      strict: summarize(rows[variant], strict, ['normal', 'reverse']),
      languages: ['en', 'ja'].map(lang => ({
        language: lang,
        ...summarize(
          rows[variant].filter(c => c.stratum === lang),
          thresholds,
          ['normal', 'reverse'],
        ),
      })),
      singleOrderUnsafe: rows[variant].filter(
        c =>
          candidateAdmitted(c, thresholds) &&
          (c.expected !== 'auto' ||
            c.choices?.faq.choice !== c.expectedFaqId ||
            c.choices?.language.choice !== c.expectedLanguage),
      ).length,
      commonSubset: summarize(
        rows[variant].filter(c => baselineIds.includes(c.id) && c.order === 'normal'),
        thresholds,
        ['normal'],
      ),
    }))
    latencies.sort((a, b) => a - b)
    await write(dir + '/precision-report.json', {
      version: PRECISION_VERSION,
      completedAt: new Date().toISOString(),
      selected: frozen.selected,
      frozenHash: sha256,
      comparisons,
      baselineCommonSubset: summarizeBaseline(baseline),
      usage: await r.summary(),
      p95DiagnosticMs: latencies[Math.floor(latencies.length * 0.95)],
      thresholds,
      strict,
      productionChanged: false,
      releaseEligible: false,
      limitations: frozen.limitations,
      rows,
      raw,
      baseline,
    })
    await write(dir + '/precision-consensus-labels.json', { cases: labels })
    console.log(
      JSON.stringify({
        event: 'precision_complete',
        selected: frozen.selected,
        comparisons,
        baselineCommonSubset: summarizeBaseline(baseline),
        usage: await r.summary(),
      }),
    )
  } finally {
    await journal.sync()
    await journal.close()
  }
}
main().catch(error => {
  console.error(
    JSON.stringify({
      event: 'precision_stopped',
      code: error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'evaluation_failed',
    }),
  )
  process.exitCode = 1
})
