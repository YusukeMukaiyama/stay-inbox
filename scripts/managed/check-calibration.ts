import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CalibrationInput, CalibrationInventory, parseLabels } from './calibration-runner'
import { summarize, verifyHoldout, sourceHash, type Observation } from './calibration'
import { summarizeBaseline } from './calibration-reporting'

// Offline integrity/reproducibility check of a spent synthetic diagnostic.
// Historical question hashes are retained, not compared to future source edits.
// This neither calls the API nor certifies labels/model accuracy or a release.
const root = 'evaluation/jev/diagnostic-20261014',
  sha = (s: string) => createHash('sha256').update(s).digest('hex')
const [inputRaw, labelRaw, inventoryRaw, reportRaw, frozenRaw] = await Promise.all(
  [
    root + '/inputs.json',
    root + '/labels.json',
    'evaluation/jev/calibration-inventory.json',
    root + '/report.json',
    root + '/frozen.json',
  ].map(p => readFile(p, 'utf8')),
)
const inputs = JSON.parse(inputRaw).cases.map((c: unknown) => CalibrationInput.parse(c)),
  labels = parseLabels(JSON.parse(labelRaw).cases),
  inventory = CalibrationInventory.parse(JSON.parse(inventoryRaw)),
  report = JSON.parse(reportRaw),
  frozen = JSON.parse(frozenRaw)
if (new Set(inputs.map((c: { id: string }) => c.id)).size !== 64 || inputs.length !== 64 || labels.length !== 64)
  throw Error('diagnostic_case_ids')
for (const c of inputs) {
  const label = labels.find(l => l.id === c.id)
  if (!label) throw Error('diagnostic_missing_label')
  if (
    label.expected === 'auto' &&
    !inventory.faqs.some(f => f.id === label.faqId && f.language === label.language && f.category === label.category)
  )
    throw Error('diagnostic_label_scope')
}
if (
  sha(inputRaw) !== report.sourceHashes.input ||
  sha(labelRaw) !== report.sourceHashes.labels ||
  sha(inventoryRaw) !== report.sourceHashes.inventory ||
  frozen.sha256 !== report.frozenSha256
)
  throw Error('diagnostic_artifact_changed')
const rows = report.observations as Observation[]
if (rows.length !== 128) throw Error('diagnostic_observations_incomplete')
for (const row of rows) {
  const c = inputs.find((c: { id: string }) => c.id === row.id),
    label = labels.find(l => l.id === row.id)
  if (
    !c ||
    !label ||
    row.sourceHash !== sourceHash(c.message) ||
    row.expected !== label.expected ||
    row.expectedFaqId !== label.faqId ||
    row.expectedLanguage !== label.language
  )
    throw Error('diagnostic_observation_mismatch')
}
verifyHoldout(frozen, rows, { questionHash: frozen.questionHash, inventoryHash: sha(inventoryRaw) })
const metrics = summarize(rows, frozen.thresholds, ['normal', 'reverse'])
if (
  JSON.stringify(metrics) !== JSON.stringify(report.metrics) ||
  JSON.stringify(summarizeBaseline(report.baseline)) !== JSON.stringify(report.baselineCommonSubset)
)
  throw Error('diagnostic_metrics_changed')
if (report.releaseEligible !== false || report.productionChanged !== false) throw Error('diagnostic_release_forbidden')
console.log(JSON.stringify({ dataset: root, cases: inputs.length, metrics, apiCalls: 0, releaseEligible: false }))
