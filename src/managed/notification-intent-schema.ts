import { z } from 'zod'
import { validChoiceEvidence } from './choice-evidence'

export const NOTIFICATION_INTENT_VERSION = 'notification-intent-20261026-v4' as const
const outcomes = ['uncertain', 'attention', 'no_request'] as const
const Probability = z.number().finite().min(0).max(1)
const Answer = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(outcomes),
    confidence: Probability,
    probabilities: z.record(z.enum(outcomes), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
const ActAnswer = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['uncertain', 'attention', 'travel_update', 'completion_update', 'self_resolved', 'social_update']),
    confidence: Probability,
    probabilities: z.record(
      z.enum(['uncertain', 'attention', 'travel_update', 'completion_update', 'self_resolved', 'social_update']),
      Probability,
    ),
  })
  .strict()
  .refine(validChoiceEvidence)
const ResolutionAnswer = z
  .object({
    type: z.literal('choice'),
    choice: z.enum(['uncertain', 'resolved', 'open_or_absent']),
    confidence: Probability,
    probabilities: z.record(z.enum(['uncertain', 'resolved', 'open_or_absent']), Probability),
  })
  .strict()
  .refine(validChoiceEvidence)
export const NotificationIntentSchema = z
  .object({
    version: z.literal(NOTIFICATION_INTENT_VERSION),
    model: z.literal('jev-1.13.0'),
    contextKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    answer: Answer,
    speechAct: ActAnswer,
    resolution: ResolutionAnswer,
  })
  .strict()
export type NotificationIntent = z.infer<typeof NotificationIntentSchema>

// A judgment made together with the host's previous message of the same conversation. The host text itself is
// never stored here, only its hash (part of the context key) and length.
export const NotificationIntentInContextSchema = NotificationIntentSchema.extend({
  hostContext: z
    .object({ sha256: z.string().regex(/^[A-Za-z0-9_-]{43}$/), chars: z.number().int().min(1).max(600) })
    .strict(),
}).strict()
export type NotificationIntentInContext = z.infer<typeof NotificationIntentInContextSchema>
