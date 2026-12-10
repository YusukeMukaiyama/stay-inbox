import { open, readFile, rename, lstat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { z } from 'zod'

// Official Jev 1.13 limits/pricing: 64,000 input tokens/request at $0.042/M,
// output free. Reserve the entire context ($0.002688) even for errors/timeouts.
// This bounds token fees at the verified price, not provider billing or taxes.
export const JEV_CALL_RESERVATION_MICROS = 2688
const Fields = z.object({
  model: z.literal('jev-1.13.0'),
  // Ceiling for the separately approved calibration run. Existing ledgers keep
  // their original limit; this does not extend or recreate any budget file.
  maxApiCalls: z.number().int().min(1).max(530),
  maxCostMicros: z.number().int().min(1).max(1_500_000),
  reservedApiCalls: z.number().int().nonnegative(),
  reservedCostMicros: z.number().int().nonnegative(),
  pricingVerifiedAt: z.string().datetime(),
})
const consistent = (v: {
  reservedApiCalls: number
  reservedCostMicros: number
  maxApiCalls: number
  maxCostMicros: number
}) =>
  v.reservedApiCalls <= v.maxApiCalls &&
  v.reservedCostMicros <= v.maxCostMicros &&
  v.reservedCostMicros === v.reservedApiCalls * JEV_CALL_RESERVATION_MICROS
const Ledger = Fields.extend({ version: z.literal(1) })
  .strict()
  .refine(consistent, 'evaluation_budget_invalid')
// Separate, explicitly bounded campaign. Neither reader accepts the other's
// ledger; the old 530 slots (including live allocation) cannot be revived.
const RealMailLedger = Fields.extend({
  version: z.literal(2),
  campaign: z.literal('real-mail-20261015'),
  maxApiCalls: z.number().int().min(1).max(700),
  maxCostMicros: z.number().int().min(1).max(2_000_000),
})
  .strict()
  .refine(consistent, 'evaluation_budget_invalid')
// Raised once on explicit approval (2026-10-15) from 2600 attempts / 7 USD for the v6 holdout.
const SyntheticLedger = Fields.omit({ model: true })
  .extend({
    version: z.literal(3),
    campaign: z.literal('synthetic-20261015'),
    models: z.tuple([z.literal('jev-1.13.0'), z.literal('jev-1.14.0')]),
    maxApiCalls: z.number().int().min(1).max(2820),
    maxCostMicros: z.number().int().min(1).max(7_600_000),
  })
  .strict()
  .refine(consistent, 'evaluation_budget_invalid')
type Campaign = 'legacy' | 'real-mail-20261015' | 'synthetic-20261015'
export type EvaluationBudget = z.infer<typeof Ledger>

export async function readEvaluationBudget(path: string): Promise<EvaluationBudget> {
  return readBudget(path, 'legacy') as Promise<EvaluationBudget>
}
async function readBudget(path: string, campaign: Campaign) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077) !== 0) throw new Error('evaluation_budget_file_invalid')
  const ledger = (
    campaign === 'legacy' ? Ledger : campaign === 'real-mail-20261015' ? RealMailLedger : SyntheticLedger
  ).parse(JSON.parse(await readFile(path, 'utf8')))
  const age = Date.now() - Date.parse(ledger.pricingVerifiedAt)
  if (age < 0 || age > 86_400_000) throw new Error('evaluation_pricing_reverification_required')
  return ledger
}

async function reserve(path: string, count = 1, campaign: Campaign = 'legacy') {
  // No automatic creation/reset or stale-lock removal: a crash can only stop work.
  const lock = await open(path + '.lock', 'wx', 0o600)
  const next = path + '.next-' + randomUUID()
  try {
    const ledger = await readBudget(path, campaign)
    if (
      ledger.reservedApiCalls + count > ledger.maxApiCalls ||
      ledger.reservedCostMicros + count * JEV_CALL_RESERVATION_MICROS > ledger.maxCostMicros
    )
      throw new Error('evaluation_total_budget_exceeded')
    ledger.reservedApiCalls += count
    ledger.reservedCostMicros += count * JEV_CALL_RESERVATION_MICROS
    const output = await open(next, 'wx', 0o600)
    try {
      await output.writeFile(JSON.stringify(ledger) + '\n')
      await output.sync()
    } finally {
      await output.close()
    }
    await rename(next, path)
    const directory = await open(dirname(path), 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } finally {
    await unlink(next).catch(() => {})
    await lock.close()
    await unlink(path + '.lock')
  }
}
// Explicit operator allocation to a separately bounded cloud deployment. This
// reserves capacity without claiming an HTTP call occurred and is never refunded
// automatically. Existing local runners then cannot spend the same capacity.
export async function reserveEvaluationAllocation(path: string, count: number) {
  if (!Number.isInteger(count) || count < 1 || count > 20) throw Error('evaluation_allocation_invalid')
  await reserve(path, count)
  return readEvaluationBudget(path)
}

export function persistentEvaluationFetch(path: string, fetchFn: typeof fetch = fetch) {
  return campaignFetch(path, fetchFn, 'legacy')
}
export function realMailEvaluationFetch(path: string, fetchFn: typeof fetch = fetch) {
  return campaignFetch(path, fetchFn, 'real-mail-20261015')
}
export function syntheticBenchmarkFetch(path: string, fetchFn: typeof fetch = fetch) {
  return campaignFetch(path, fetchFn, 'synthetic-20261015')
}
function campaignFetch(path: string, fetchFn: typeof fetch, campaign: Campaign) {
  let calls = 0
  const limited: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (
      url !== 'https://api.typesafe.ai/v1/systemone' ||
      init?.method !== 'POST' ||
      init.redirect !== 'manual' ||
      typeof init.body !== 'string' ||
      Buffer.byteLength(init.body) > 24_000 ||
      !(campaign === 'synthetic-20261015' ? ['jev-1.13.0', 'jev-1.14.0'] : ['jev-1.13.0']).includes(
        JSON.parse(init.body).model,
      )
    )
      throw new Error('evaluation_request_not_permitted')
    await reserve(path, 1, campaign)
    calls++
    return fetchFn(input, init)
  }
  return { fetch: limited, calls: () => calls, status: () => readBudget(path, campaign) }
}
