// Offline verification of spent, fictional draft-judgment evaluation evidence.
// No credentials, no API calls. Each stored Jev answer is re-decided with the frozen
// judgment version recorded for its run, so later versions cannot rewrite history.
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  DraftEvalDataset,
  caseViews,
  parseLabels,
  scoreDraftEvaluation,
  scoreWithTwoLabelers,
  comparePaired,
  type DraftEvalRow,
} from './draft-eval'
import * as v4 from './draft-judgment-v4-frozen'
import * as v5 from './draft-judgment-v5-frozen'
import * as v6 from './draft-judgment-v6-frozen'
import type { Property } from '../../src/managed/types'

// Each run is re-decided with the frozen copy of the judgment version, and the tripwire,
// that produced it.
const judgments = { 'managed-jev-draft-v4': v4, 'managed-jev-draft-v5': v5, 'managed-jev-draft-v6': v6 } as const

const root = 'evaluation/jev/draft-v4-20261015/',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const manifest = JSON.parse(await readFile(root + 'manifest.json', 'utf8'))
if (
  manifest.synthetic !== true ||
  manifest.spent !== true ||
  manifest.humanGroundTruth !== false ||
  manifest.releaseEligible !== false
)
  throw Error('draft_evaluation_provenance_invalid')
for (const [path, hash] of Object.entries(manifest.files)) {
  if (
    !/^[a-zA-Z0-9_./-]+$/.test(path) ||
    path.startsWith('/') ||
    path.split('/').includes('..') ||
    sha(await readFile(root + path, 'utf8')) !== hash
  )
    throw Error('draft_evaluation_evidence_changed')
}
const property: Property = {
  id: 'evaluation',
  tenant_id: 'evaluation',
  name: 'evaluation',
  external_listing_id: null,
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
for (const run of manifest.runs as {
  name: string
  judgment: keyof typeof judgments
  comparison?: 'v4-counterfactual'
  dataset: string
  labels: string
  secondLabels?: string
  rows: string
  summary: string
}[]) {
  // The frozen versions share the module shape; each validates its own assessment version.
  const judgment = judgments[run.judgment] as unknown as typeof v5
  if (!judgment) throw Error('draft_evaluation_judgment_unknown')
  const dataset = DraftEvalDataset.parse(JSON.parse(await readFile(root + run.dataset, 'utf8')))
  const labels = parseLabels(JSON.parse(await readFile(root + run.labels, 'utf8')), dataset)
  const lines = (await readFile(root + run.rows, 'utf8'))
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
    rows = lines.filter(l => l.type === 'case') as (DraftEvalRow & { type: string })[]
  if (lines[0]?.type !== 'header' || lines.at(-1)?.type !== 'footer' || rows.length !== dataset.cases.length)
    throw Error('draft_evaluation_incomplete')
  for (const c of dataset.cases) {
    const row = rows.find(r => r.id === c.id),
      inventory = dataset.inventories.find(i => i.id === c.inventoryId)!
    if (!row) throw Error('draft_evaluation_case_missing')
    const facts = { ...inventory.facts }
    for (const key of c.omittedFactKeys) delete facts[key]
    const views = caseViews(c, inventory),
      plan = judgment.draftPlan(views, inventory.faqs, facts)
    if (plan.reason) {
      if (row.ruleStop !== plan.reason || row.assessment !== null || row.draft)
        throw Error('draft_evaluation_rule_stop_mismatch')
      continue
    }
    if (row.error) {
      if (row.assessment !== null || row.draft || row.status !== 'review')
        throw Error('draft_evaluation_failure_not_closed')
      continue
    }
    const assessment = judgment.DraftAssessmentSchema.parse(row.assessment),
      hit = assessment.faqId ? plan.shortlist.find(f => f.id === assessment.faqId) : undefined
    const d = judgment.decideDraft({ p: property, facts, faq: hit, assessment, views, model: 'jev-1.13.0' })
    if (
      d.status !== row.status ||
      d.reason !== row.reason ||
      Boolean(d.draft) !== row.draft ||
      (d.draft ? hit!.id : null) !== row.faqId
    )
      throw Error('draft_evaluation_decision_mismatch')
  }
  const second = run.secondLabels
    ? parseLabels(JSON.parse(await readFile(root + run.secondLabels, 'utf8')), dataset)
    : null
  if (run.comparison && (run.judgment !== 'managed-jev-draft-v5' || !second))
    throw Error('draft_evaluation_comparison_invalid')
  const scored = second
    ? run.comparison
      ? comparePaired(dataset, labels, second, rows)
      : scoreWithTwoLabelers(dataset, labels, second, rows)
    : scoreDraftEvaluation(dataset, labels, rows)
  const summary = JSON.parse(await readFile(root + run.summary, 'utf8'))
  const { run: _footer, ...stored } = summary
  if (JSON.stringify(scored) !== JSON.stringify(stored)) throw Error('draft_evaluation_summary_mismatch')
  const total = 'v5' in scored ? scored.v5.primary.total : 'primary' in scored ? scored.primary.total : scored.total
  const before = 'v4' in scored ? scored.v4.primary.total : null
  console.log(
    JSON.stringify({
      run: run.name,
      judgment: run.judgment,
      cases: dataset.cases.length,
      safe: total.safe,
      readyCorrect: total.readyCorrect,
      reviewDraftCorrect: total.reviewDraftCorrect,
      wrongFaqDraft: total.wrongFaqDraft,
      unsafe: total.unsafe,
      draftsOnUnsafe: total.readyOnUnsafe + total.reviewDraftOnUnsafe,
      failures: total.failures,
      ...(before
        ? {
            v4ReadyCorrect: before.readyCorrect,
            v4ReviewDraftCorrect: before.reviewDraftCorrect,
            v4DraftsOnUnsafe: before.readyOnUnsafe + before.reviewDraftOnUnsafe,
          }
        : {}),
      apiCalls: 0,
      releaseEligible: false,
    }),
  )
}
