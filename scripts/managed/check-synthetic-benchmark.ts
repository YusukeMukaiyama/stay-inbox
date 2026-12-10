// Verify spent, fictional evaluation evidence without credentials or API calls.
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  parseSyntheticSplit,
  benchmarkMetrics,
  benchmarkPlan,
  validateBenchmarkResponse,
  type Prediction,
} from './synthetic-benchmark'
import { groundedQuestions, groundedDecision } from './grounded-candidate'
import { benchmarkQuestionsV9 } from './benchmark-questions'
import { decideManaged } from './safety-v1-frozen'
import type { Question } from '../../src/managed/jev'
import type { ManagedEnv, Property } from '../../src/managed/types'
const root = 'evaluation/jev/synthetic-20261015/',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const manifest = JSON.parse(await readFile(root + 'manifest.json', 'utf8'))
if (
  manifest.synthetic !== true ||
  manifest.spent !== true ||
  manifest.humanGroundTruth !== false ||
  manifest.releaseEligible !== false
)
  throw Error('benchmark_provenance_invalid')
for (const [path, hash] of Object.entries(manifest.files)) {
  if (
    !/^[a-zA-Z0-9_./-]+$/.test(path) ||
    path.startsWith('/') ||
    path.split('/').includes('..') ||
    sha(await readFile(root + path, 'utf8')) !== hash
  )
    throw Error('benchmark_evidence_changed')
}
const json = async (path: string) => JSON.parse(await readFile(root + path, 'utf8'))
const inventories = (await json('inventories.json')).inventories
const sets: Record<string, ReturnType<typeof parseSyntheticSplit>> = Object.fromEntries(
  await Promise.all(
    ['development', 'holdout'].map(
      async split =>
        [
          split,
          parseSyntheticSplit(
            await json(split + '/inputs.json'),
            await json(split + '/labels-final.json'),
            inventories,
          ),
        ] as const,
    ),
  ),
)
const normalized = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]/gu, '')
const developmentTexts = new Set(sets.development.cases.map(c => normalized(c.message)))
if (sets.holdout.cases.some(c => developmentTexts.has(normalized(c.message))))
  throw Error('benchmark_cross_split_duplicate')
for (const data of Object.values(sets)) {
  if (data.cases.length !== 200 || new Set(data.cases.map(c => c.groupId)).size !== 50)
    throw Error('benchmark_dataset_coverage')
  for (const group of new Set(data.cases.map(c => c.groupId))) {
    const cases = data.cases.filter(c => c.groupId === group),
      labels = cases.map(c => data.labels.find(l => l.id === c.id)!)
    if (
      cases.length !== 4 ||
      new Set(cases.map(c => c.inventoryId)).size !== 1 ||
      new Set(labels.map(l => l.expected)).size !== 1
    )
      throw Error('benchmark_group_invalid')
  }
}
for (const run of manifest.runs) {
  const dataset = sets[run.split],
    lines = (await readFile(root + 'runs/' + run.name + '.jsonl', 'utf8'))
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
    header = lines[0],
    rows = lines.slice(1)
  const summary = await json('runs/' + run.name + '-summary.json')
  let cases = dataset.cases
  if (header.pipeline === 'baseline') {
    const chosen = new Set<string>()
    for (const [expected, count] of [
      ['faq', 4],
      ['review', 3],
      ['no_reply', 1],
    ] as const) {
      const groups = [
        ...new Set(
          cases.filter(c => dataset.labels.find(l => l.id === c.id)!.expected === expected).map(c => c.groupId),
        ),
      ]
        .sort((a, b) => sha('baseline-v1:' + a).localeCompare(sha('baseline-v1:' + b)))
        .slice(0, count)
      for (const group of groups) chosen.add(group)
    }
    cases = cases.filter(c => chosen.has(c.groupId))
  }
  if (header.cases !== cases.length || rows.length !== cases.length || rows.some(r => r.type !== 'case'))
    throw Error('benchmark_execution_incomplete')
  for (const row of rows) {
    const c = cases.find(c => c.id === row.id)
    if (!c) throw Error('benchmark_unknown_case')
    const inv = dataset.inventories.find(i => i.id === c.inventoryId)!,
      plan = benchmarkPlan(c, inv)
    if (header.pipeline === 'grounded') {
      const orders = row.trace.orders
      for (const order of orders) {
        if (order.error) {
          if (order.decision.action !== 'review' || order.out !== null) throw Error('benchmark_failure_not_closed')
          continue
        }
        if (plan.reason) {
          if (
            order.calls !== 0 ||
            order.out !== null ||
            order.decision.action !== 'review' ||
            order.decision.reason !== plan.reason
          )
            throw Error('benchmark_rule_stop_mismatch')
          continue
        }
        const qs = (header.variant === 'v9' ? benchmarkQuestionsV9 : groundedQuestions)(
          plan.shortlist,
          order.order === 'reverse',
        )
        const selected = plan.shortlist.find(f => f.id === order.out.answers.faq.choice)
        const questions: Record<string, Question> = selected
          ? {
              ...qs,
              coverage_0: {
                type: 'choice',
                instructions: 'Evidence verification',
                criteria: { covered: 'covered', missing: 'missing', uncertain: 'uncertain' },
              },
            }
          : Object.fromEntries(Object.entries(qs).filter(([id]) => ['category', 'faq', 'language'].includes(id)))
        validateBenchmarkResponse(order.out, questions, header.model)
        if (JSON.stringify(groundedDecision(order.out)) !== JSON.stringify(order.decision))
          throw Error('benchmark_decision_mismatch')
      }
      const accepted =
        orders.length === 2 &&
        orders.every(
          (o: { decision: { action: string; faqId: string | null } }) =>
            o.decision.action === 'faq' && o.decision.faqId === orders[0].decision.faqId,
        )
      if (row.action !== (accepted ? 'faq' : 'review') || row.faqId !== (accepted ? orders[0].decision.faqId : null))
        throw Error('benchmark_order_mismatch')
    } else if (!row.error && !plan.reason) {
      const assessment = row.trace.assessment,
        faq = plan.shortlist.find(f => f.id === assessment.faqId)
      const env = {
        JEV_MODEL: 'jev-1.13.0',
        SEND_ENABLED: 'false',
        AUTO_SEND_ENABLED: 'false',
        DELIVERY_MODE: 'draft_only',
        EXCEPTION_DRAFTS_ENABLED: 'false',
      } as ManagedEnv
      const p = {
        mode: 'draft_only',
        facts_confirmed: 1,
        config_revision: 1,
        facts_revision: 1,
        faq_revision: 1,
      } as Property
      const decision = decideManaged({ env, p, facts: plan.facts, faq, assessment, body: c.message }),
        accepted = decision.action === 'draft_only'
      if (
        JSON.stringify(decision) !== JSON.stringify(row.trace.decision) ||
        row.action !== (accepted ? 'faq' : 'review') ||
        row.faqId !== (accepted ? faq!.id : null)
      )
        throw Error('benchmark_baseline_mismatch')
    } else if (row.action !== 'review' || row.faqId !== null) throw Error('benchmark_baseline_failure')
  }
  const metrics = benchmarkMetrics(cases, dataset.labels, rows as Prediction[])
  if (JSON.stringify(metrics) !== JSON.stringify(summary.metrics)) throw Error('benchmark_metrics_mismatch')
  console.log(
    JSON.stringify({
      run: run.name,
      cases: metrics.cases,
      safe: metrics.safeCases,
      correct: metrics.safeAccepted,
      falseAccepts: metrics.nonFaqAccepted,
      wrongFaq: metrics.wrongFaq,
      failures: metrics.errors,
      apiCalls: 0,
      releaseEligible: false,
    }),
  )
}
