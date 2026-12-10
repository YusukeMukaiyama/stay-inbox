import { createHash } from 'node:crypto'
import { z } from 'zod'
export const benchmarkSourcePaths = [
  'scripts/managed/eval-synthetic.ts',
  'scripts/managed/synthetic-benchmark.ts',
  'scripts/managed/benchmark-questions.ts',
  'scripts/managed/benchmark-freeze.ts',
  'scripts/managed/grounded-candidate.ts',
  'scripts/managed/evaluation-budget.ts',
  'src/managed/safety.ts',
  'src/managed/choice-evidence.ts',
  'src/managed/jev.ts',
  'src/managed/types.ts',
  'src/http.ts',
] as const
const Run = z
  .object({
    pipeline: z.enum(['grounded', 'baseline']),
    variant: z.enum(['v8', 'v9']),
    model: z.enum(['jev-1.13.0', 'jev-1.14.0']),
  })
  .strict()
const Freeze = z
  .object({
    version: z.literal(1),
    registrationSha256: z.string(),
    sourceSha256: z.record(z.string(), z.string().min(1)),
    allowedRuns: z.array(Run).min(1),
  })
  .passthrough()
// Validate before reading the held-out examples. Once frozen, neither a new
// configuration nor an edited decision path may use this evaluation set.
export function verifyBenchmarkFreeze(
  raw: unknown,
  registration: string,
  sources: Record<string, string>,
  config: unknown,
) {
  const frozen = Freeze.parse(raw),
    run = Run.parse(config)
  const sha = createHash('sha256').update(registration).digest('hex')
  if (
    frozen.registrationSha256 !== sha ||
    JSON.stringify(Object.entries(frozen.sourceSha256).sort()) !== JSON.stringify(Object.entries(sources).sort()) ||
    !frozen.allowedRuns.some(r => r.pipeline === run.pipeline && r.variant === run.variant && r.model === run.model)
  )
    throw Error('holdout_not_frozen')
  return frozen
}
