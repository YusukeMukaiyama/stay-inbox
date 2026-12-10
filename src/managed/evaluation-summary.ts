import { z } from 'zod'
import { db } from './db'
import { open, inboxAad } from './crypto'
import {
  evaluationSourceKey,
  evaluationVersionsMatch,
  evaluationReviewAuditJson,
  evaluationReviewSeconds,
  evaluationReplyUsage,
  evaluationReplyUsageInvalid,
} from './inbox-evaluation'
import { ContentSchema, type Inbox, type ManagedEnv } from './types'
import type { DraftQuality, InquiryLabel, EvaluationSummaryDto } from './ui-contracts'

export const EVALUATION_SAMPLE_LIMIT = 50
interface SummaryRow extends Inbox {
  source_key: string
  human_label: InquiryLabel
  human_quality: DraftQuality
  evaluation_revision: number
  review_effort_json: string | null
  p_id: string | null
  p_config: number
  p_facts: number
  p_faq: number
  p_confirmed: number
}
const Totals = z.object({ retained: z.number().int().nonnegative(), labeled: z.number().int().nonnegative() })
export function countEvaluationQuality(
  out: Pick<EvaluationSummaryDto, 'labels' | 'faqDrafts' | 'nonFaqWithDraft'>,
  label: InquiryLabel,
  quality: DraftQuality,
  preparedDraft: string,
): void {
  out.labels[label]++
  if (label === 'faq_answerable') {
    if (quality === 'unknown') {
      out.faqDrafts.unrated++
      return
    }
    out.faqDrafts.eligible++
    const key = quality === 'no_draft' ? 'none' : quality
    out.faqDrafts[key]++
  } else if (label !== 'unknown' && preparedDraft.trim()) out.nonFaqWithDraft++
}
export async function evaluationSummary(
  env: ManagedEnv,
  tenantId: string,
  days: number,
): Promise<EvaluationSummaryDto> {
  const now = Date.now(),
    since = now - days * 86400000,
    s = db(env),
    scope = [tenantId, since, now]
  const where = 'WHERE i.tenant_id=? AND i.created_at>=? AND i.expires_at>?'
  const [counts, rows] = await s.batch<SummaryRow | z.infer<typeof Totals>>([
    s
      .prepare(
        `SELECT COUNT(*) AS retained,COUNT(e.inbox_id) AS labeled FROM inbox i
   LEFT JOIN inbox_evaluations e ON e.tenant_id=i.tenant_id AND e.inbox_id=i.id ${where}`,
      )
      .bind(...scope),
    s
      .prepare(
        `SELECT i.*,e.source_key,e.revision AS evaluation_revision,e.label AS human_label,e.draft_quality AS human_quality,
    ${evaluationReviewAuditJson} AS review_effort_json,
    p.id AS p_id,p.config_revision AS p_config,p.facts_revision AS p_facts,p.faq_revision AS p_faq,p.facts_confirmed AS p_confirmed
   FROM inbox_evaluations e JOIN inbox i ON i.tenant_id=e.tenant_id AND i.id=e.inbox_id
   LEFT JOIN properties p ON p.tenant_id=i.tenant_id AND p.id=i.property_id ${where}
   ORDER BY e.evaluated_at DESC,e.inbox_id DESC LIMIT ?`,
      )
      .bind(...scope, EVALUATION_SAMPLE_LIMIT),
  ])
  const totals = Totals.parse(counts.results[0]),
    out: EvaluationSummaryDto = {
      days,
      since,
      sampleLimit: EVALUATION_SAMPLE_LIMIT,
      ...totals,
      inspected: rows.results.length,
      truncated: totals.labeled > rows.results.length,
      excluded: { stale: 0, versionsChanged: 0, unmeasured: 0, unreadable: 0 },
      labels: { faq_answerable: 0, faq_missing: 0, human_required: 0, not_question: 0, unknown: 0 },
      faqDrafts: { eligible: 0, correct: 0, incorrect: 0, none: 0, unrated: 0 },
      nonFaqWithDraft: 0,
      reviewEffort: { sample: 0, medianSeconds: null, measurement: 'self_report' },
      usage: {
        sample: 0,
        invalid: 0,
        use: { unrecorded: 0, unchanged: 0, edited: 0, not_used: 0 },
        airbnbReply: { unrecorded: 0, not_replied: 0, replied: 0 },
        measurement: 'self_report',
      },
    }
  const reviewSeconds: number[] = []
  // Both queries share one DB snapshot. No FAQ reads per item, plaintext output,
  // external API or writes. Work is bounded to the latest 50 human labels.
  for (const row of rows.results) {
    if (!('human_label' in row)) throw Error('evaluation_summary_invalid')
    const p = row.p_id
      ? {
          id: row.p_id,
          config_revision: row.p_config,
          facts_revision: row.p_facts,
          faq_revision: row.p_faq,
          facts_confirmed: row.p_confirmed,
        }
      : null
    try {
      if (!row.content_cipher) {
        out.excluded.unreadable++
        continue
      }
      const content = ContentSchema.parse(await open(env, inboxAad(row), row.content_cipher))
      if ((await evaluationSourceKey(row, content, p)) !== row.source_key) {
        out.excluded.stale++
        continue
      }
      if (!evaluationVersionsMatch(row, p)) {
        out.excluded.versionsChanged++
        continue
      }
      const usage = evaluationReplyUsage(row.review_effort_json, row.source_key, row.evaluation_revision)
      if (evaluationReplyUsageInvalid(row.review_effort_json, row.source_key, row.evaluation_revision))
        out.usage!.invalid!++
      else {
        out.usage!.sample++
        out.usage!.use[usage?.use ?? 'unrecorded']++
        out.usage!.airbnbReply[usage?.airbnbReply ?? 'unrecorded']++
      }
      const seconds = evaluationReviewSeconds(row.review_effort_json, row.source_key, row.evaluation_revision)
      if (seconds !== null) reviewSeconds.push(seconds)
      if (content.preparedDraft === undefined) {
        out.excluded.unmeasured++
        continue
      }
      countEvaluationQuality(out, row.human_label, row.human_quality, content.preparedDraft)
    } catch {
      out.excluded.unreadable++
    }
  }
  reviewSeconds.sort((a, b) => a - b)
  const middle = Math.floor(reviewSeconds.length / 2)
  out.reviewEffort = {
    sample: reviewSeconds.length,
    medianSeconds: reviewSeconds.length
      ? reviewSeconds.length % 2
        ? reviewSeconds[middle]
        : (reviewSeconds[middle - 1] + reviewSeconds[middle]) / 2
      : null,
    measurement: 'self_report',
  }
  return out
}
