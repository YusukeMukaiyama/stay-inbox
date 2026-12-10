// Explicit, bounded, local synthetic-only API evaluation. No Worker bindings.
import { readFile, writeFile, open, lstat, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { syntheticBenchmarkFetch } from './evaluation-budget'
import {
  parseSyntheticSplit,
  benchmarkMetrics,
  collectBenchmark,
  benchmarkPlan,
  type Prediction,
} from './synthetic-benchmark'
import { assess } from '../../src/managed/jev'
import { decideManaged } from '../../src/managed/safety'
import type { ManagedEnv, Property } from '../../src/managed/types'
import { benchmarkSourcePaths, verifyBenchmarkFreeze } from './benchmark-freeze'
const args = process.argv.slice(2),
  arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
if (!args.includes('--execute-approved')) throw Error('explicit_evaluation_required')
const split = arg('--split') ?? '',
  model = arg('--model') ?? '',
  pipeline = arg('--pipeline') ?? '',
  variant = arg('--variant') ?? 'v8'
if (
  !['development', 'holdout'].includes(split) ||
  !['jev-1.13.0', 'jev-1.14.0'].includes(model) ||
  !['grounded', 'baseline'].includes(pipeline) ||
  !['v8', 'v9'].includes(variant) ||
  (pipeline === 'baseline' && (model !== 'jev-1.13.0' || variant !== 'v8'))
)
  throw Error('benchmark_run_invalid')
const root = '.managed-plan-synthetic-20261015',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const [approval, registration] = await Promise.all(
  ['approval.json', 'preregistration.json'].map(async name => JSON.parse(await readFile(join(root, name), 'utf8'))),
)
if (!approval.approved || registration.syntheticOnly !== true || registration.cloudChanges !== false)
  throw Error('benchmark_approval_missing')
const sourceSha256 = Object.fromEntries(
  await Promise.all(benchmarkSourcePaths.map(async path => [path, sha(await readFile(path, 'utf8'))])),
)
const name = split + '-' + pipeline + '-' + model + (variant === 'v9' ? '-v9' : '')
if (split === 'holdout') {
  const frozen = JSON.parse(await readFile(join(root, 'selection-freeze.json'), 'utf8'))
  verifyBenchmarkFreeze(frozen, await readFile(join(root, 'preregistration.json'), 'utf8'), sourceSha256, {
    pipeline,
    variant,
    model,
  })
  // The immutable opening record also prevents silently repeating a held-out run.
  await writeFile(
    join(root, 'opening-' + name + '.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      selectionSha256: sha(JSON.stringify(frozen)),
      config: { pipeline, variant, model },
    }) + '\n',
    { mode: 0o600, flag: 'wx' },
  )
}
const [dataRaw, labelsRaw, inventoryRaw] = await Promise.all(
  [split + '/inputs.json', split + '/labels-final.json', 'inventories.json'].map(name =>
    readFile(join(root, name), 'utf8'),
  ),
)
if (
  sha(dataRaw) !== registration.splits[split].inputSha256 ||
  sha(labelsRaw) !== registration.splits[split].labelsSha256 ||
  sha(inventoryRaw) !== registration.inventorySha256
)
  throw Error('benchmark_data_changed')
const dataset = parseSyntheticSplit(JSON.parse(dataRaw), JSON.parse(labelsRaw), JSON.parse(inventoryRaw).inventories)
let cases = dataset.cases
if (pipeline === 'baseline') {
  // A preregistered common subset, chosen by scenario groups without predictions.
  const chosen = new Set<string>()
  for (const [expected, count] of [
    ['faq', 4],
    ['review', 3],
    ['no_reply', 1],
  ] as const) {
    const groups = [
      ...new Set(cases.filter(c => dataset.labels.find(l => l.id === c.id)!.expected === expected).map(c => c.groupId)),
    ]
      .sort((a, b) => sha('baseline-v1:' + a).localeCompare(sha('baseline-v1:' + b)))
      .slice(0, count)
    for (const group of groups) chosen.add(group)
  }
  cases = cases.filter(c => chosen.has(c.groupId))
}
const credential = 'secrets/managed-pilot/typesafe-api-key.txt',
  stat = await lstat(credential)
if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw Error('private_credential_required')
const key = (await readFile(credential, 'utf8')).trim(),
  budget = syntheticBenchmarkFetch(join(root, 'budget.json'))
await mkdir(join(root, 'runs'), { recursive: true })
let routingSourceSha256: string | null = null
const routingCache = new Map<string, unknown>()
if (variant === 'v9') {
  const source = await readFile(join(root, 'runs', split + '-grounded-' + model + '.jsonl'), 'utf8'),
    lines = source
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
    header = lines[0]
  if (
    header.type !== 'header' ||
    header.model !== model ||
    header.pipeline !== 'grounded' ||
    header.inputSha256 !== sha(dataRaw) ||
    header.labelSha256 !== sha(labelsRaw) ||
    (header.variant && header.variant !== 'v8')
  )
    throw Error('benchmark_routing_source_invalid')
  routingSourceSha256 = sha(source)
  for (const row of lines.slice(1))
    if (row.type === 'case')
      for (const order of row.trace.orders) {
        if (order.out && !order.error)
          routingCache.set(row.id + ':' + order.order, {
            model: order.out.model,
            answers: Object.fromEntries(['category', 'faq', 'language'].map(id => [id, order.out.answers[id]])),
            usage: { input_tokens: 0, output_tokens: 0 },
          })
      }
}
const file = await open(join(root, 'runs', name + '.jsonl'), 'wx', 0o600)
const summaryPath = join(root, 'runs', name + '-summary.json'),
  rows: Prediction[] = [],
  traces: unknown[] = []
const header = {
  at: new Date().toISOString(),
  split,
  model,
  pipeline,
  variant,
  cases: cases.length,
  inputSha256: sha(dataRaw),
  labelSha256: sha(labelsRaw),
  codeSha256: sha(await readFile('scripts/managed/synthetic-benchmark.ts', 'utf8')),
  sourceSha256,
  routingSourceSha256,
  thresholds:
    pipeline === 'baseline'
      ? { routing: 0.99, riskProbabilityMaximum: 0.01, coverageProbability: 0.99 }
      : { routing: 0.95, risk: 0.95, coverageConfidence: 0.85, coverageProbability: 0.9 },
  productionChanged: false,
}
let consecutiveErrors = 0,
  requests = 0,
  inputTokens = 0
const append = async (value: unknown) => {
  await file.writeFile(JSON.stringify(value) + '\n')
  await file.sync()
}
await append({ type: 'header', ...header })
const limited: typeof fetch = async (input, init) => {
  // Small pacing interval. No unbounded SDK retries or parallel budget races.
  await new Promise(resolve => setTimeout(resolve, 150))
  requests++
  const response = await budget.fetch(input, init)
  if (response.ok) {
    try {
      const raw = (await response.clone().json()) as { usage?: { input_tokens?: unknown } }
      if (typeof raw.usage?.input_tokens === 'number') inputTokens += raw.usage.input_tokens
    } catch {
      /* unknown usage remains bounded by the full-context reservation */
    }
  }
  return response
}
try {
  for (const c of cases) {
    const inventory = dataset.inventories.find(i => i.id === c.inventoryId)!,
      start = performance.now()
    let row: Prediction, trace: unknown
    if (pipeline === 'grounded') {
      const orders = []
      for (const order of ['normal', 'reverse'] as const) {
        const routing = variant === 'v9' ? routingCache.get(c.id + ':' + order) : undefined
        if (variant === 'v9' && !benchmarkPlan(c, inventory).reason && !routing)
          throw Error('benchmark_routing_evidence_missing')
        orders.push(
          await collectBenchmark(c, inventory, model as 'jev-1.13.0' | 'jev-1.14.0', order, key, limited, {
            variant: variant as 'v8' | 'v9',
            routing,
          }),
        )
        if (orders.at(-1)!.error) break
      }
      const accepted =
        orders.length === 2 &&
        orders.every(o => o.decision.action === 'faq') &&
        orders[0].decision.faqId === orders[1].decision.faqId
      row = {
        id: c.id,
        action: accepted ? 'faq' : 'review',
        faqId: accepted ? orders[0].decision.faqId : null,
        error: orders.some(o => o.error) ? 'provider_failure' : null,
      }
      trace = { orders }
    } else {
      const plan = benchmarkPlan(c, inventory)
      if (plan.reason) {
        row = { id: c.id, action: 'review', faqId: null }
        trace = { reason: plan.reason }
      } else {
        try {
          const env = {
            TYPESAFE_API_KEY: key,
            JEV_MODEL: 'jev-1.13.0',
            JEV_EVALUATION_ID: 'synthetic-baseline',
            SEND_ENABLED: 'false',
            AUTO_SEND_ENABLED: 'false',
            DELIVERY_MODE: 'draft_only',
            EXCEPTION_DRAFTS_ENABLED: 'false',
          } as ManagedEnv
          const assessment = await assess(env, c.message, plan.shortlist, limited),
            faq = plan.shortlist.find(f => f.id === assessment.faqId),
            p = {
              mode: 'draft_only',
              facts_confirmed: 1,
              config_revision: 1,
              facts_revision: 1,
              faq_revision: 1,
            } as Property
          const decision = decideManaged({ env, p, facts: plan.facts, faq, assessment, body: c.message })
          row = {
            id: c.id,
            action: decision.action === 'draft_only' ? 'faq' : 'review',
            faqId: decision.action === 'draft_only' ? faq!.id : null,
          }
          trace = { assessment, decision }
        } catch {
          row = { id: c.id, action: 'review', faqId: null, error: 'provider_failure' }
          trace = { reason: 'provider_failure' }
        }
      }
    }
    consecutiveErrors = row.error ? consecutiveErrors + 1 : 0
    rows.push(row)
    traces.push(trace)
    await append({ type: 'case', ...row, ms: Math.round(performance.now() - start), trace })
    if (rows.length % 20 === 0)
      console.log(
        JSON.stringify({ split, model, pipeline, completed: rows.length, total: cases.length, requests, inputTokens }),
      )
    if (consecutiveErrors >= 3) throw Error('provider_circuit_open')
  }
} finally {
  const metrics = benchmarkMetrics(cases, dataset.labels, rows),
    summary = {
      ...header,
      completed: rows.length,
      requests,
      inputTokens,
      estimatedInputFeeUsd: (inputTokens * 0.042) / 1e6,
      metrics,
      budget: await budget.status(),
      apiCallsOnlySynthetic: true,
      newGmailReads: 0,
      mailSends: 0,
      lineSends: 0,
      cloudChanges: 0,
    }
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 })
  await file.close()
  console.log(JSON.stringify(summary))
}
