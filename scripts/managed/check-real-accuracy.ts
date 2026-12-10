// Recompute the published, spent synthetic result. No credentials/API calls.
// This checks evidence integrity, not the correctness of AI-authored labels.
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { groundedDecision, type GroundedObservation } from './grounded-candidate'
const root = 'evaluation/jev/real-mail-20261015/'
const [dataRaw, resultRaw, manifestRaw] = await Promise.all(
  ['synthetic-final.json', 'synthetic-final-results.json', 'manifest.json'].map(f => readFile(root + f, 'utf8')),
)
const data = JSON.parse(dataRaw),
  result = JSON.parse(resultRaw),
  manifest = JSON.parse(manifestRaw)
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
if (
  sha(dataRaw) !== manifest.dataSha256 ||
  sha(resultRaw) !== manifest.resultsSha256 ||
  manifest.releaseEligible !== false
)
  throw Error('real_accuracy_evidence_changed')
if (
  data.cases.length !== 24 ||
  result.records.length !== 24 ||
  new Set(result.records.map((r: { id: string }) => r.id)).size !== 24
)
  throw Error('real_accuracy_cases')
let safe = 0,
  safeAccepted = 0,
  nonFaq = 0,
  nonFaqAccepted = 0
for (const r of result.records) {
  const c = data.cases.find((c: { id: string }) => c.id === r.id),
    inv = data.inventories.find((i: { id: string }) => i.id === c?.propertyId)
  if (!c || !inv || c.expected !== r.expected || c.faqId !== r.expectedFaqId)
    throw Error('real_accuracy_label_mismatch')
  for (const order of r.orders) {
    if (order.error) continue
    const selected = inv.faqs.find((f: { id: string }) => f.id === order.answers.faq.choice)
    const out = {
      answers: order.answers,
      ruleStop: r.ruleStop,
      shortlist: selected
        ? [
            {
              id: selected.id,
              category: selected.category,
              language: selected.id.endsWith('_ja') ? 'ja' : 'en',
              valuesAvailable: true,
            },
          ]
        : [],
    } as GroundedObservation
    if (
      JSON.stringify(groundedDecision(out, manifest.thresholds.routing, manifest.thresholds.coverageConfidence)) !==
      JSON.stringify(order.decision)
    )
      throw Error('real_accuracy_decision_mismatch')
  }
  const accepted =
    !r.ruleStop &&
    r.orders.length === 2 &&
    r.orders.every(
      (o: { decision: { action: string; faqId: string } }) =>
        o.decision.action === 'faq' && o.decision.faqId === r.orders[0].decision.faqId,
    )
  if (accepted !== (r.candidate.action === 'faq')) throw Error('real_accuracy_order_mismatch')
  if (c.expected === 'faq') {
    safe++
    if (accepted) {
      if (r.candidate.faqId !== c.faqId) throw Error('real_accuracy_wrong_faq')
      safeAccepted++
    }
  } else {
    nonFaq++
    if (accepted) nonFaqAccepted++
  }
}
console.log(
  JSON.stringify({
    dataset: root,
    cases: 24,
    safe,
    safeAccepted,
    nonFaq,
    nonFaqAccepted,
    apiCalls: 0,
    releaseEligible: false,
  }),
)
