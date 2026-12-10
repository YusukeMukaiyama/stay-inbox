import { z } from 'zod'
import { PREDICTION_VERSION, type PredictionValue } from './reference-prediction'
import type { ReferenceProposalDto } from './ui-contracts'

export const REFERENCE_REPLY_VERSION = PREDICTION_VERSION
export const ReferenceValues = z
  .object({
    kind: z.literal('prediction'),
    confirmedAssumptionIds: z.array(z.string().regex(/^a[1-9]\d?$/)).max(10),
    valuesJa: z.array(z.string().trim().min(1).max(300)).max(10),
    assumptionsApproved: z.literal(true),
  })
  .strict()
export const ReferenceConfirmation = z
  .object({
    version: z.literal(PREDICTION_VERSION),
    sourceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    userId: z.uuid(),
    confirmedAt: z.number().int().positive(),
    values: ReferenceValues,
    replyJa: z.string().min(1).max(2400),
    replyNative: z.string().max(3000),
  })
  .strict()
export function referenceProposal(record: PredictionValue, languageNeedsReview = false): ReferenceProposalDto | null {
  if (record.status !== 'candidate' || !record.plan?.replyParts) return null
  const p = record.plan
  let next = 0
  return {
    version: PREDICTION_VERSION,
    kind: 'prediction',
    language: languageNeedsReview ? 'ja' : record.language,
    ...(languageNeedsReview ? { languageNeedsReview } : {}),
    summaryJa: p.summaryJa,
    checksJa: p.assumptions.map(a => a.labelJa + '：' + a.suggestedJa),
    knownFactsJa: p.knownFacts.map(f => f.textJa),
    assumptions: p.assumptions.map((a, i) => ({ id: 'a' + (i + 1), ...a })),
    conditionJa: '推測した内容を確認・必要なら修正してから使う参考案です。',
    replyJa: p.replyJa,
    replyPartsJa: p.replyParts!.map(part => ({
      textJa: part.textJa,
      assumptionId: part.use === 'proposal' ? 'a' + ++next : null,
    })),
    replyNative: languageNeedsReview ? '' : record.replyNative,
  }
}
