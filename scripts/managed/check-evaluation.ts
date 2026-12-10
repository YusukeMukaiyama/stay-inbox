import { readFile } from 'node:fs/promises'
import { prepareEvaluation } from './evaluation'
for (const path of [
  'evaluation/jev/synthetic-seed.json',
  'evaluation/jev/synthetic-notifications.json',
  'evaluation/jev/synthetic-service-faqs.json',
]) {
  const plan = prepareEvaluation(JSON.parse(await readFile(path, 'utf8')), 40000)
  console.log(
    JSON.stringify({
      dataset: path,
      cases: plan.planned.length,
      rulesOnlyCases: plan.planned.filter(c => c.precheckReason !== null).length,
      maxApiCalls: plan.maxApiCalls,
      fingerprint: plan.fingerprint,
      apiCalls: 0,
      releaseEligible: false,
    }),
  )
}
