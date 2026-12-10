import { DRAFT_THRESHOLDS, type DraftAssessment } from './draft-judgment'
import { inquiryParts } from './reply-support'
import type { StructuredViews } from './notification-structure'
const REASONS = new Set([
  'routing_uncertain',
  'mixed_or_incomplete',
  'scope_uncertain',
  'faq_unmatched',
  'semantic_risk_or_uncertainty',
])
const RISKS = [
  'emergency',
  'safety',
  'lost_key',
  'accident',
  'legal',
  'refund',
  'reservation_change',
  'guest_change',
  'injection',
]
// A second, unchanged source/coverage assessment can disambiguate a factual
// question mentioning a review. An asserted complaint or any dangerous risk
// cannot enter this path. Unclear complaint/policy retains human review.
export function replySupportAdmission(a: DraftAssessment, reason: string, count: number): boolean {
  if (count < 1 || !REASONS.has(reason)) return false
  if (!a.checked) return reason !== 'semantic_risk_or_uncertainty'
  const clear = (id: string) =>
    a.answers[id]?.choice === 'absent' &&
    a.answers[id].confidence >= DRAFT_THRESHOLDS.check &&
    a.answers[id].probabilities.absent >= DRAFT_THRESHOLDS.check
  return (
    RISKS.every(clear) &&
    ['complaint', 'policy'].every(id => a.answers[id]?.choice === 'absent') &&
    a.answers.rule_scope?.choice !== 'exception' &&
    a.answers.action?.choice !== 'no_request'
  )
}
export function inheritedReviewParts(a: DraftAssessment, views: StructuredViews): number[] {
  return ['complaint', 'policy'].some(
    id =>
      a.answers[id] &&
      (a.answers[id].confidence < DRAFT_THRESHOLDS.check ||
        a.answers[id].probabilities.absent < DRAFT_THRESHOLDS.check),
  )
    ? inquiryParts(views).map((_, i) => i)
    : []
}
