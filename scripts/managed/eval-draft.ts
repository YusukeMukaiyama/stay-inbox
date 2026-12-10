// Explicit, bounded, fictional-data evaluation of the draft judgment (v4). No Worker
// bindings, Gmail, LINE or guest mail. Paid calls require --paid-evaluation, a fresh
// pricing check in the persistent synthetic ledger, and (for a holdout) a matching freeze.
import { readFile, writeFile, open, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { syntheticBenchmarkFetch } from './evaluation-budget'
import {
  DraftEvalDataset,
  parseLabels,
  planCase,
  runCase,
  scoreDraftEvaluation,
  scoreWithTwoLabelers,
  comparePaired,
  type DraftEvalRow,
} from './draft-eval'
import { DRAFT_POLICY_VERSION, DRAFT_QUESTION_VERSION, DRAFT_THRESHOLDS } from '../../src/managed/draft-judgment'
import { STRUCTURE_VERSION } from '../../src/managed/notification-structure'
import type { ManagedEnv } from '../../src/managed/types'

const DRAFT_EVAL_SOURCES = [
  'src/parser.ts',
  'src/managed/notification-structure.ts',
  'src/managed/draft-judgment.ts',
  'src/managed/safety.ts',
  'src/managed/jev.ts',
  'src/managed/choice-evidence.ts',
  'src/managed/types.ts',
  'scripts/managed/draft-eval.ts',
  'scripts/managed/draft-judgment-v4-frozen.ts',
  'scripts/managed/draft-judgment-v5-frozen.ts',
  'scripts/managed/draft-judgment-v6-frozen.ts',
  'scripts/managed/safety-v1-frozen.ts',
  'scripts/managed/eval-draft.ts',
  'scripts/managed/evaluation-budget.ts',
]
const MODEL = 'jev-1.13.0',
  CREDENTIAL = 'secrets/managed-pilot/typesafe-api-key.txt'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const args = process.argv.slice(2),
  command = args[0],
  arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const sources = async () =>
  Object.fromEntries(await Promise.all(DRAFT_EVAL_SOURCES.map(async path => [path, sha(await readFile(path, 'utf8'))])))
const configuration = {
  model: MODEL,
  questionVersion: DRAFT_QUESTION_VERSION,
  policyVersion: DRAFT_POLICY_VERSION,
  structureVersion: STRUCTURE_VERSION,
  thresholds: DRAFT_THRESHOLDS,
  primaryMetric: 'ready draft with the labelled FAQ',
}
async function load(path: string) {
  const raw = await readFile(path, 'utf8')
  return { raw, dataset: DraftEvalDataset.parse(JSON.parse(raw)) }
}

if (command === 'plan') {
  // Offline: shows rule stops and the maximum number of paid calls. No key is read.
  const { raw, dataset } = await load(args[1]),
    stops: Record<string, number> = {}
  let modelCases = 0
  for (const c of dataset.cases) {
    const plan = planCase(
      c,
      dataset.inventories.find(i => i.id === c.inventoryId)!,
    )
    if (plan.reason) stops[plan.reason] = (stops[plan.reason] ?? 0) + 1
    else modelCases++
  }
  console.log(
    JSON.stringify({
      dataset: args[1],
      datasetSha256: sha(raw),
      cases: dataset.cases.length,
      modelCases,
      maximumCalls: modelCases * 2,
      ruleStops: stops,
      apiCalls: 0,
    }),
  )
} else if (command === 'freeze') {
  // Fixes data, labels, code, model, questions, thresholds and the analysis before a holdout is opened.
  const { raw, dataset } = await load(args[1]),
    labelsRaw = await readFile(args[2], 'utf8'),
    out = arg('--out'),
    secondPath = arg('--second-labels')
  if (!out) throw Error('freeze_output_required')
  parseLabels(JSON.parse(labelsRaw), dataset)
  const secondRaw = secondPath ? await readFile(secondPath, 'utf8') : null
  if (secondRaw) parseLabels(JSON.parse(secondRaw), dataset)
  const analysis = {
    agreement:
      'Primary metrics use cases where both labelers chose the same FAQ, or both chose review/no_reply. Other cases are reported separately.',
    answer: 'ready draft (draft_only) with the labelled FAQ, divided by agreed FAQ cases',
    falseDraft: 'any draft (ready or review) on an agreed non-FAQ case',
    reviewDraft: 'a review draft with the labelled FAQ is reported separately and is not counted as an answer',
    failures: 'provider or validation failures stay in every denominator',
    runs: 'one run, no retry of failed cases',
  }
  await writeFile(
    out,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        datasetSha256: sha(raw),
        labelsSha256: sha(labelsRaw),
        secondLabelsSha256: secondRaw ? sha(secondRaw) : null,
        sourceSha256: await sources(),
        configuration,
        analysis,
      },
      null,
      1,
    ) + '\n',
    { mode: 0o600, flag: 'wx' },
  )
  console.log(
    JSON.stringify({
      frozen: out,
      datasetSha256: sha(raw),
      labelsSha256: sha(labelsRaw),
      secondLabelsSha256: secondRaw ? sha(secondRaw) : null,
    }),
  )
} else if (command === 'run') {
  if (!args.includes('--paid-evaluation')) throw Error('paid_evaluation_not_requested')
  const { raw, dataset } = await load(args[1]),
    out = arg('--out'),
    ledger = arg('--ledger'),
    freezePath = arg('--freeze')
  if (!out || !ledger) throw Error('run_paths_required')
  if (freezePath) {
    // A holdout runs once, with exactly the frozen data and code.
    const freeze = JSON.parse(await readFile(freezePath, 'utf8')),
      current = await sources()
    if (
      freeze.datasetSha256 !== sha(raw) ||
      JSON.stringify(freeze.sourceSha256) !== JSON.stringify(current) ||
      JSON.stringify(freeze.configuration) !== JSON.stringify(configuration)
    )
      throw Error('freeze_mismatch')
  }
  // Every offline condition is checked before the opening record, the output or the key.
  const budget = syntheticBenchmarkFetch(ledger)
  await budget.status()
  const stat = await lstat(CREDENTIAL)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 1024) throw Error('private_credential_required')
  const file = await open(out, 'wx', 0o600)
  if (freezePath)
    await writeFile(
      freezePath + '.opened.json',
      JSON.stringify({
        openedAt: new Date().toISOString(),
        freezeSha256: sha(await readFile(freezePath, 'utf8')),
        out,
      }) + '\n',
      { mode: 0o600, flag: 'wx' },
    )
  const key = (await readFile(CREDENTIAL, 'utf8')).trim()
  const env = { TYPESAFE_API_KEY: key, JEV_MODEL: MODEL } as ManagedEnv
  let requests = 0,
    inputTokens = 0,
    consecutive = 0
  const limited: typeof fetch = async (input, init) => {
    await new Promise(resolve => setTimeout(resolve, 150))
    requests++
    const response = await budget.fetch(input, init)
    if (response.ok) {
      try {
        const body = (await response.clone().json()) as { usage?: { input_tokens?: unknown } }
        if (typeof body.usage?.input_tokens === 'number') inputTokens += body.usage.input_tokens
      } catch {
        /* bounded by the reservation */
      }
    }
    return response
  }
  const append = async (value: unknown) => {
    await file.writeFile(JSON.stringify(value) + '\n')
    await file.sync()
  }
  await append({
    type: 'header',
    at: new Date().toISOString(),
    datasetSha256: sha(raw),
    sourceSha256: await sources(),
    configuration,
    freeze: freezePath ?? null,
  })
  let completed = 0
  try {
    for (const c of dataset.cases) {
      const row = await runCase(
        c,
        dataset.inventories.find(i => i.id === c.inventoryId)!,
        env,
        limited,
      )
      await append({ type: 'case', ...row })
      completed++
      consecutive = row.error ? consecutive + 1 : 0
      if (consecutive >= 3) throw Error('provider_circuit_open')
    }
  } finally {
    await append({
      type: 'footer',
      completed,
      requests,
      inputTokens,
      estimatedInputFeeUsd: (inputTokens * 0.042) / 1e6,
      budget: await budget.status(),
      newGmailReads: 0,
      mailSends: 0,
      gmailDrafts: 0,
      lineSends: 0,
      cloudChanges: 0,
    })
    await file.close()
    console.log(JSON.stringify({ completed, total: dataset.cases.length, requests, inputTokens }))
  }
} else if (command === 'score') {
  // Labels are read only after the blind run.
  const { dataset } = await load(args[1]),
    labels = parseLabels(JSON.parse(await readFile(args[2], 'utf8')), dataset)
  const lines = (await readFile(args[3], 'utf8'))
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
    rows = lines.filter(l => l.type === 'case') as (DraftEvalRow & { type: string })[]
  const second = arg('--second-labels'),
    secondLabels = second ? parseLabels(JSON.parse(await readFile(second, 'utf8')), dataset) : null
  if (args.includes('--compare-v4') && !secondLabels) throw Error('compare_requires_second_labels')
  const scored = secondLabels
    ? args.includes('--compare-v4')
      ? comparePaired(dataset, labels, secondLabels, rows)
      : scoreWithTwoLabelers(dataset, labels, secondLabels, rows)
    : scoreDraftEvaluation(dataset, labels, rows)
  const summary = { ...scored, run: lines.find(l => l.type === 'footer') ?? null }
  const out = arg('--out')
  if (out) await writeFile(out, JSON.stringify(summary, null, 1) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(JSON.stringify(summary))
} else throw Error('usage: eval-draft.ts plan|freeze|run|score [--second-labels file] [--compare-v4]')
