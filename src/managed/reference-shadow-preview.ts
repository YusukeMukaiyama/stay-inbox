import { z } from 'zod'
import { PendingTopic } from './types'
import { pendingReply, pendingReplyFocus } from './pending-reply'
import type { StructuredViews } from './notification-structure'

export const REFERENCE_SHADOW_EVENT = 'reference_reply_shadow'
export const REFERENCE_SHADOW_VERSION = 'reference-shadow-20261028-v1'
export const REFERENCE_SHADOW_START = Date.parse('2026-10-28T14:45:00Z')
export const REFERENCE_SHADOW_END = Date.parse('2026-10-30T15:00:00Z')
export const ReferenceShadowPreview = z
  .object({
    label: z.literal('要確認・未確認の参考案'),
    topic: z.string().max(200),
    topics: z.array(PendingTopic).min(1),
    checks: z.array(z.string().max(200)).max(3),
    additionalChecks: z.array(z.string().max(200)).max(100),
    remainingChecks: z.number().int().nonnegative(),
    reply: z.string().max(4000),
    kind: z.enum(['holding_only', 'checks_only']),
    followUpRequired: z.literal(true),
  })
  .strict()
export const ReferenceShadowRecord = z
  .object({
    version: z.literal(REFERENCE_SHADOW_VERSION),
    mode: z.literal('shadow'),
    liveDelivery: z.literal(false),
    baseline: z.enum(['answer', 'missing_faq', 'exception', 'operator', 'ignore', 'not_applicable']),
    result: z.enum(['candidate', 'checks_only', 'excluded']),
    reason: z.enum(['existing_missing_faq', 'existing_route_excluded', 'source_changed', 'proposal_unavailable']),
    sourceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    preview: ReferenceShadowPreview.nullable(),
  })
  .strict()
export type ReferenceShadow = z.infer<typeof ReferenceShadowRecord>

// Only fixed, source-controlled text reaches the preview/audit. No guest substring,
// identity, supplied time, fee, URL, private fact or generated prose is interpolated.
export function referenceShadowPreview(views: StructuredViews): z.infer<typeof ReferenceShadowPreview> | null {
  const proposal = pendingReply(views, 'faq_unmatched')
  if (!proposal) return null
  const focus = pendingReplyFocus(proposal.metadata)
  const checks = focus.checks.slice(0, -1)
  // Broad/unknown or long mixed requests get checks only, never a misleadingly
  // complete-looking generic answer. A holding reply is explicitly NOT a final answer.
  const checksOnly = proposal.metadata.topics.includes('other') || proposal.metadata.topics.length > 2
  return ReferenceShadowPreview.parse({
    label: '要確認・未確認の参考案',
    topic: (focus.topic ?? 'お問い合わせ').replace('について（提案付き仮案）', ''),
    topics: proposal.metadata.topics,
    checks: checks.slice(0, 3),
    additionalChecks: checks.slice(3),
    remainingChecks: Math.max(0, checks.length - 3),
    reply: checksOnly ? '' : proposal.draft,
    kind: checksOnly ? 'checks_only' : 'holding_only',
    followUpRequired: true,
  })
}
