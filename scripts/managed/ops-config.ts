import { parse, type ParseError } from 'jsonc-parser'
import { z } from 'zod'
export function inspectOpsConfig(source: string, appName = 'airbnb-auto-reply-managed-staging') {
  const errors: ParseError[] = []
  const raw = parse(source, errors)
  const config = z
    .object({
      main: z.literal('src/operations/index.ts'),
      name: z.literal('airbnb-auto-reply-operations-staging'),
      workers_dev: z.literal(false),
      preview_urls: z.literal(false),
      vars: z.object({ MONITOR_ENABLED: z.literal('false'), ROTATION_ENABLED: z.literal('false') }).strict(),
      services: z
        .array(
          z
            .object({ binding: z.literal('CONTROL'), service: z.literal(appName), entrypoint: z.literal('Operations') })
            .strict(),
        )
        .length(1),
      durable_objects: z
        .object({
          bindings: z
            .array(z.object({ name: z.literal('ALERTS'), class_name: z.literal('OpsMonitor') }).strict())
            .length(1),
        })
        .strict(),
      migrations: z
        .array(
          z
            .object({ tag: z.literal('ops-v1'), new_sqlite_classes: z.array(z.literal('OpsMonitor')).length(1) })
            .strict(),
        )
        .length(1),
      triggers: z.object({ crons: z.array(z.literal('*/5 * * * *')).length(1) }).strict(),
      compatibility_date: z.string(),
      compatibility_flags: z.array(z.string()).refine(v => v.includes('nodejs_compat')),
      observability: z.object({
        enabled: z.literal(true),
        logs: z.object({
          enabled: z.literal(true),
          invocation_logs: z.literal(false),
          head_sampling_rate: z.number().min(0).max(1),
        }),
        traces: z.object({ enabled: z.literal(false) }),
      }),
      limits: z.object({ cpu_ms: z.number().int().positive().max(1000) }).optional(),
      account_id: z.string().optional(),
      $schema: z.string().optional(),
    })
    .strict()
    .safeParse(raw)
  return {
    issues: errors.length || !config.success ? ['ops_config_invalid'] : [],
    externalVerified: false,
    deploymentAuthorized: false,
  }
}
