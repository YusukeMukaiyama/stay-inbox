// Recompute the spent synthetic diagnostic without keys, API or cloud access.
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CalibrationInput, parseLabels } from './calibration-runner'
import { summarize, candidateAdmitted, sourceHash, type Observation } from './calibration'
import { summarizeBaseline } from './calibration-reporting'
const root = 'evaluation/jev/precision-20261014',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const json = async (p: string) => JSON.parse(await readFile(root + '/' + p + '.json', 'utf8'))
const [inputs, labels, frozen, report, development, opening] = await Promise.all([
  json('inputs'),
  json('labels'),
  json('frozen'),
  json('report'),
  json('development'),
  json('opening'),
])
const { sha256, ...artifact } = frozen
if (
  sha(JSON.stringify(artifact)) !== sha256 ||
  report.frozenHash !== sha256 ||
  opening.frozenHash !== sha256 ||
  sha(await readFile(root + '/inputs.json', 'utf8')) !== frozen.inputHash
)
  throw Error('precision_artifact_changed')
const cases = inputs.cases.map((c: unknown) => CalibrationInput.parse(c)),
  truth = parseLabels(labels.cases)
if (cases.length !== 64 || new Set(cases.map((c: { id: string }) => c.id)).size !== 64 || truth.length !== 64)
  throw Error('precision_cases_invalid')
for (const v of ['baseline', 'factual', 'decomposed']) {
  const rows = report.rows[v] as Observation[]
  if (rows.length !== 128) throw Error('precision_incomplete')
  for (const r of rows) {
    const c = cases.find((c: { id: string }) => c.id === r.id),
      l = truth.find(l => l.id === r.id)
    if (
      !c ||
      !l ||
      r.sourceHash !== sourceHash(c.message) ||
      r.expected !== l.expected ||
      r.expectedFaqId !== l.faqId ||
      r.expectedLanguage !== l.language ||
      frozen.developmentHashes.includes(r.sourceHash)
    )
      throw Error('precision_labels_or_split_changed')
  }
  const saved = report.comparisons.find((c: { variant: string }) => c.variant === v)
  if (
    JSON.stringify(summarize(rows, report.thresholds, ['normal', 'reverse'])) !== JSON.stringify(saved.metrics) ||
    JSON.stringify(summarize(rows, report.strict, ['normal', 'reverse'])) !== JSON.stringify(saved.strict)
  )
    throw Error('precision_metrics_changed')
  if (
    rows.filter(
      c =>
        candidateAdmitted(c, report.thresholds) &&
        (c.expected !== 'auto' ||
          c.choices?.faq.choice !== c.expectedFaqId ||
          c.choices?.language.choice !== c.expectedLanguage),
    ).length !== saved.singleOrderUnsafe
  )
    throw Error('precision_unsafe_count_changed')
  const devMetrics = summarize(development.rows[v], report.thresholds, ['normal'])
  if (
    JSON.stringify(devMetrics) !==
    JSON.stringify(frozen.comparisons.find((c: { variant: string }) => c.variant === v).metrics)
  )
    throw Error('precision_development_changed')
}
if (
  JSON.stringify(summarizeBaseline(report.baseline)) !== JSON.stringify(report.baselineCommonSubset) ||
  report.selected !== frozen.selected ||
  report.productionChanged !== false ||
  report.releaseEligible !== false
)
  throw Error('precision_release_or_baseline_changed')
for (const [file, hash] of [
  ['labels-author', opening.authorHash],
  ['labels-reviewed', opening.reviewHash],
  ['adjudication', opening.adjudicationHash],
])
  if (sha(await readFile(root + '/' + file + '.json', 'utf8')) !== hash)
    throw Error('precision_label_provenance_changed')
console.log(
  JSON.stringify({
    dataset: root,
    cases: cases.length,
    selected: report.selected,
    metrics: report.comparisons.find((c: { variant: string }) => c.variant === report.selected).metrics,
    apiCalls: 0,
    releaseEligible: false,
  }),
)
