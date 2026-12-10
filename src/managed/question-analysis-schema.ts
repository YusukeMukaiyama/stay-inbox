import { z } from 'zod'
import { validChoiceEvidence } from './choice-evidence'
import { NOTIFICATION_BODY_MAX_CHARS } from './notification-structure'
const Probability = z.number().finite().min(0).max(1)
const Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const QUESTION_REASONS_VERSION = 'question-reasons-20261026-v1' as const
export const HOST_COVERAGE_VERSION = 'host-coverage-20261026-v2' as const
const ReasonChoice = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['uncertain', 'context', 'covered', 'faq_missing', 'host_action']),
    confidence: Probability,
    probabilities: z.record(z.enum(['uncertain', 'context', 'covered', 'faq_missing', 'host_action']), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
const HostChoice = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['uncertain', 'context', 'answered', 'unanswered']),
    confidence: Probability,
    probabilities: z.record(z.enum(['uncertain', 'context', 'answered', 'unanswered']), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
export const QuestionReasonsSchema = z
  .object({
    version: z.literal(QUESTION_REASONS_VERSION),
    contextKey: Key,
    partCount: z.number().int().min(1).max(NOTIFICATION_BODY_MAX_CHARS),
    answers: z.record(z.string(), ReasonChoice),
  })
  .strict()
  .refine(
    a =>
      Object.keys(a.answers).sort().join('|') ===
      Array.from({ length: a.partCount }, (_, i) => 'reason_' + i)
        .sort()
        .join('|'),
  )
const LegacyHostCoverageSchema = z
  .object({
    version: z.literal('host-coverage-20261026-v1'),
    contextKey: Key,
    partCount: z.number().int().min(1).max(16),
    answers: z.record(z.string(), HostChoice),
  })
  .strict()
  .refine(
    a =>
      Object.keys(a.answers).sort().join('|') ===
      Array.from({ length: a.partCount }, (_, i) => 'match_' + i)
        .sort()
        .join('|'),
  )
const RequestChoice = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['context', 'request']),
    confidence: Probability,
    probabilities: z.record(z.enum(['context', 'request']), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
const CoverageChoice = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['uncertain', 'unanswered', 'answered']),
    confidence: Probability,
    probabilities: z.record(z.enum(['uncertain', 'unanswered', 'answered']), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
const CurrentHostCoverageSchema = z
  .object({
    version: z.literal(HOST_COVERAGE_VERSION),
    contextKey: Key,
    partCount: z.number().int().min(1).max(NOTIFICATION_BODY_MAX_CHARS),
    answers: z.record(z.string(), z.union([RequestChoice, CoverageChoice])),
  })
  .strict()
  .refine(a => {
    const keys = Array.from({ length: a.partCount }, (_, i) => ['request_' + i, 'coverage_' + i]).flat()
    return (
      Object.keys(a.answers).sort().join('|') === keys.sort().join('|') &&
      keys.every(k => (k.startsWith('request_') ? RequestChoice : CoverageChoice).safeParse(a.answers[k]).success)
    )
  })
export const HostCoverageSchema = z.union([CurrentHostCoverageSchema, LegacyHostCoverageSchema])
export const HostMatchCacheSchema = z
  .array(
    z
      .object({
        inboxId: z.uuid(),
        sourceKey: Key,
        contextKey: Key,
        attempts: z.number().int().min(1).max(3),
        assessment: HostCoverageSchema.optional(),
        failureKind: z.string().max(60).optional(),
      })
      .strict(),
  )
  .max(5)
// Kept outside hostMatches so older Workers can still open host notices.
export const HostReplyRelationSchema = HostMatchCacheSchema.element
  .pick({
    inboxId: true,
    sourceKey: true,
    contextKey: true,
  })
  .extend({ related: z.boolean() })
export type QuestionReasons = z.infer<typeof QuestionReasonsSchema>
export type HostCoverage = z.infer<typeof HostCoverageSchema>
export const HostLearningCacheSchema = z
  .array(
    z
      .object({
        inboxId: z.uuid(),
        sourceKey: Key,
        contextKey: Key,
        attempts: z.number().int().min(1).max(3),
        state: z.enum(['processing', 'learned', 'deferred', 'failed']),
        startedAt: z.number().int().positive(),
        faqIds: z.array(z.string().regex(/^learned_[A-Za-z0-9_-]{43}$/)).max(4),
        reason: z.string().max(80),
        candidates: z
          .array(
            z
              .object({
                id: z.string().max(64),
                language: z.enum(['en', 'ja']),
                category: z.string().max(30),
                patterns: z.array(z.string().max(300)).max(12),
                template: z.string().max(2000),
                autoSendOk: z.literal(false),
              })
              .strict(),
          )
          .max(4)
          .optional(),
      })
      .strict(),
  )
  .max(5)

// Encrypted host-notice metadata only; no guest text or provider payload in audits.
export const HostFeedbackCacheSchema = z
  .array(
    z
      .object({
        inboxId: z.uuid(),
        contextKey: Key,
        attempts: z.number().int().min(1).max(3),
        startedAt: z.number().int().positive(),
        state: z.enum(['processing', 'complete', 'failed']),
        quality: z.enum(['aligned', 'different', 'uncertain', 'no_line']).optional(),
        issue: z
          .enum(['none', 'condition_loss', 'incorrect_fact', 'unanswered', 'unnecessary', 'uncertain'])
          .optional(),
      })
      .strict(),
  )
  .max(5)
