import { z } from 'zod'

export const LineLanguageFailure = z
  .object({
    stage: z.enum(['prepare', 'translate', 'review']),
    reason: z.enum([
      'source_invalid',
      'model_unavailable',
      'scope_changed',
      'input_limit',
      'quota_exhausted',
      'provider_error',
      'timeout',
      'incomplete_output',
      'invalid_output',
      'value_mismatch',
      'language_mismatch',
      'review_rejected',
    ]),
    calls: z.number().int().min(0).max(3),
  })
  .strict()

export const LineLanguageCache = z
  .object({
    version: z.literal('line-language-v1'),
    sourceKey: z.string(),
    status: z.enum(['ready', 'failed']),
    guestJa: z.string().max(8000),
    replyJa: z.string().max(4000),
  })
  .strict()
