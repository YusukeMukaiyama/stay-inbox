import { parse, type ParseError } from 'jsonc-parser'
import { z } from 'zod'
import { betaEnabled } from '../../src/managed/beta-mailbox'
import type { ManagedEnv } from '../../src/managed/types'

const Config = z
  .object({
    name: z.string(),
    main: z.string(),
    compatibility_date: z.string(),
    compatibility_flags: z.array(z.string()),
    account_id: z.string().optional(),
    workers_dev: z.boolean(),
    routes: z.array(z.object({ pattern: z.string(), custom_domain: z.boolean() })).optional(),
    vars: z.record(z.string(), z.unknown()),
    d1_databases: z.array(
      z.object({
        binding: z.string(),
        database_name: z.string(),
        database_id: z.string(),
        migrations_dir: z.string(),
        remote: z.boolean().optional(),
      }),
    ),
    durable_objects: z.object({
      bindings: z.array(z.object({ name: z.string(), class_name: z.string(), script_name: z.string().optional() })),
    }),
    migrations: z.array(z.object({ tag: z.string(), new_sqlite_classes: z.array(z.string()).optional() })),
    queues: z.object({
      producers: z.array(z.object({ binding: z.string(), queue: z.string() })),
      consumers: z.array(
        z.object({ queue: z.string(), dead_letter_queue: z.string().optional(), max_retries: z.number() }),
      ),
    }),
    ratelimits: z.array(
      z.object({
        name: z.string(),
        namespace_id: z.string(),
        simple: z.object({ limit: z.number(), period: z.number() }),
      }),
    ),
    triggers: z.object({ crons: z.array(z.string()) }),
  })
  .passthrough()
export interface ConfigReport {
  issues: string[]
  externalVerified: false
  deploymentAuthorized: false
}

// Canonical provider settings for the one allowed email binding. Never return addresses in reports.
export function notificationEmailBindings(bindings: readonly unknown[]): string | null {
  const selected = bindings.filter(b => typeof b === 'object' && b !== null && 'type' in b && b.type === 'send_email')
  const parsed = z
    .array(
      z
        .object({
          type: z.literal('send_email'),
          name: z.literal('NOTIFICATION_EMAIL'),
          allowed_destination_addresses: z.array(z.email()).min(1).max(200),
          destination_address: z.null().optional(),
          allowed_sender_addresses: z.array(z.string()).max(0).nullable().optional(),
        })
        .passthrough(),
    )
    .max(1)
    .safeParse(selected)
  if (!parsed.success) return null
  return JSON.stringify(
    parsed.data.map(b => ({ name: b.name, destinations: [...b.allowed_destination_addresses].sort() })),
  )
}

// An offline check of this MVP's draft-only pilot, not a general Wrangler validator or deployment tool.
export function inspectReleaseConfig(source: string, mode: 'local' | 'staging' | 'staging-workers-dev'): ConfigReport {
  const issues: string[] = []
  const report = (): ConfigReport => ({
    issues: [...new Set(issues)],
    externalVerified: false,
    deploymentAuthorized: false,
  })
  const parseErrors: ParseError[] = []
  const raw: unknown = parse(source, parseErrors, { allowTrailingComma: true, disallowComments: false })
  if (parseErrors.length) {
    issues.push('config_parse_failed')
    return report()
  }
  const parsed = Config.safeParse(raw)
  if (!parsed.success) {
    issues.push('config_shape_invalid')
    return report()
  }
  const c = parsed.data,
    v = c.vars
  const allowedFields = new Set([
    '$schema',
    'name',
    'main',
    'compatibility_date',
    'compatibility_flags',
    'account_id',
    'workers_dev',
    'preview_urls',
    'routes',
    'vars',
    'd1_databases',
    'durable_objects',
    'migrations',
    'queues',
    'ratelimits',
    'triggers',
    'observability',
    'limits',
    'env',
    'ai',
    'send_email',
    'placement',
  ])
  if (Object.keys(c).some(k => !allowedFields.has(k))) issues.push('unexpected_config_fields')
  // OAuth callback query strings include one-time codes and state. Require
  // platform-level redaction in addition to the application's sanitized logs.
  if (!z.object({ redact_query_string: z.literal(true) }).safeParse(c.observability).success)
    issues.push('query_string_redaction_required')
  // Keep the primary-bound application near the Tokyo database. Placement is a
  // latency preference on Cloudflare, not a data-residency guarantee.
  if (
    (mode !== 'local' || c.placement !== undefined) &&
    !z
      .object({ region: z.literal('aws:ap-northeast-1') })
      .strict()
      .safeParse(c.placement).success
  )
    issues.push('placement_must_target_tokyo')
  if (c.send_email !== undefined) {
    const email = z
      .array(
        z
          .object({
            name: z.literal('NOTIFICATION_EMAIL'),
            allowed_destination_addresses: z.array(z.email()).min(1).max(200),
          })
          .strict(),
      )
      .length(1)
      .safeParse(c.send_email)
    if (!email.success) issues.push('notification_email_binding_invalid')
    if (v.NOTIFICATION_EMAIL_FROM || v.NOTIFICATION_EMAIL_RECIPIENTS) {
      try {
        z.email().parse(v.NOTIFICATION_EMAIL_FROM)
        const recipients = z
          .array(z.email())
          .min(1)
          .max(200)
          .parse(JSON.parse(String(v.NOTIFICATION_EMAIL_RECIPIENTS)))
        if (!email.success || recipients.some(r => !email.data[0].allowed_destination_addresses.includes(r)))
          issues.push('notification_email_allowlist_mismatch')
      } catch {
        issues.push('notification_email_vars_invalid')
      }
    }
  } else if (v.NOTIFICATION_EMAIL_FROM || v.NOTIFICATION_EMAIL_RECIPIENTS)
    issues.push('notification_email_binding_required')
  if (
    [
      'GOOGLE_CLIENT_SECRET',
      'TOKEN_KEYRING',
      'TYPESAFE_API_KEY',
      'CLOUDFLARE_API_TOKEN',
      'LINE_CHANNEL_ACCESS_TOKEN',
      'LINE_NOTIFICATION_ROUTE',
      'LINE_CHANNEL_SECRET',
    ].some(k => Object.hasOwn(v, k) || Object.hasOwn(c, k))
  )
    issues.push('secrets_in_config')
  if (v.LINE_AUDIT_EMAIL) {
    try {
      z.email().parse(v.LINE_AUDIT_EMAIL)
      if (
        !JSON.parse(String(v.NOTIFICATION_EMAIL_RECIPIENTS)).includes(v.LINE_AUDIT_EMAIL) ||
        !Array.isArray(c.send_email)
      )
        throw Error()
    } catch {
      issues.push('line_audit_email_not_verified')
    }
  }
  if (c.env) issues.push('nested_environment_forbidden') // require a standalone, unambiguous config
  if (!c.name.startsWith('airbnb-auto-reply-managed') || (mode !== 'local' && !c.name.endsWith('-staging')))
    issues.push('worker_name_invalid')
  if (c.main !== 'src/managed/index.ts' || !c.compatibility_flags.includes('nodejs_compat'))
    issues.push('worker_entry_invalid')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.compatibility_date)) issues.push('compatibility_date_invalid')
  const freePilot = mode === 'staging-workers-dev'
  if (freePilot) {
    if (c.workers_dev !== true || c.preview_urls !== false || c.routes?.length)
      issues.push('workers_dev_pilot_route_invalid')
    if (c.limits !== undefined) issues.push('free_cpu_override_forbidden')
  } else if (c.workers_dev !== false || c.preview_urls === true) issues.push('workers_dev_forbidden')
  const referenceFlags = ['LINE_QUESTIONS_ONLY_ENABLED', 'REFERENCE_REPLIES_ENABLED', 'REFERENCE_REPLIES_LINE_ENABLED']
  for (const name of referenceFlags)
    if (v[name] !== undefined && !['true', 'false'].includes(String(v[name]))) issues.push('reference_gate_invalid')
  const references = v.REFERENCE_REPLIES_ENABLED === 'true'
  // Automatic intake continuation is an operator choice for the reviewed beta only.
  if (v.BETA_AUTO_EXTEND_ENABLED !== undefined && !['true', 'false'].includes(String(v.BETA_AUTO_EXTEND_ENABLED)))
    issues.push('beta_auto_extend_gate_invalid')
  if (v.BETA_AUTO_EXTEND_ENABLED === 'true' && v.BETA_ENABLED !== 'true') issues.push('beta_auto_extend_requires_beta')
  const dailyAudit = v.DAILY_AUDIT_ENABLED === 'true'
  if (v.DAILY_AUDIT_ENABLED !== undefined && !['true', 'false'].includes(String(v.DAILY_AUDIT_ENABLED)))
    issues.push('daily_audit_gate_invalid')
  if (dailyAudit && (!v.LINE_AUDIT_EMAIL || !Number.isFinite(Date.parse(String(v.DAILY_AUDIT_START_AT)))))
    issues.push('daily_audit_configuration_invalid')
  if (
    references &&
    (v.LINE_QUESTIONS_ONLY_ENABLED !== 'true' || v.BETA_ENABLED !== 'true' || v.SEMANTIC_FAQ_ENABLED !== 'true')
  )
    issues.push('reference_requires_questions_only_beta')
  if (v.REFERENCE_REPLIES_LINE_ENABLED === 'true' && !references) issues.push('reference_line_requires_generation')
  // AI is admitted only for the reviewed private alpha. Local tests remain entirely offline.
  const aiValid = z
    .object({ binding: z.literal('AI') })
    .strict()
    .safeParse(c.ai).success
  if (c.ai !== undefined && (mode === 'local' || !(references || dailyAudit) || !aiValid))
    issues.push('ai_binding_forbidden')
  if (mode !== 'local' && (references || dailyAudit) && !aiValid) issues.push('reference_ai_binding_required')
  if (['SEND_ENABLED', 'AUTO_SEND_ENABLED', 'EXCEPTION_DRAFTS_ENABLED'].some(k => v[k] !== 'false'))
    issues.push('send_gates_must_be_closed')
  if (v.GMAIL_ACCESS_MODE !== 'readonly') issues.push('gmail_must_be_readonly')
  if (v.OPERATOR_USER_HASHES) {
    try {
      z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
        .min(1)
        .max(10)
        .parse(JSON.parse(String(v.OPERATOR_USER_HASHES)))
    } catch {
      issues.push('operator_allowlist_invalid')
    }
  }
  if (v.ACCESS_MODE !== 'private') issues.push('private_access_required')
  if (v.DELIVERY_MODE !== 'draft_only') issues.push('delivery_must_be_draft_only')
  let beta = false
  try {
    beta = betaEnabled(v as ManagedEnv)
  } catch {
    issues.push('beta_configuration_invalid')
  }
  if (beta && v.SEMANTIC_FAQ_ENABLED !== 'true') issues.push('beta_semantic_faq_required')
  if (v.LINE_NOTIFICATIONS_ENABLED !== undefined && !['true', 'false'].includes(String(v.LINE_NOTIFICATIONS_ENABLED)))
    issues.push('line_notification_gate_invalid')
  // LINE recipients and caps exist only for an owner-started beta intake.
  if (v.LINE_NOTIFICATIONS_ENABLED === 'true' && !beta) issues.push('line_requires_beta')
  if (mode !== 'local') {
    let hashesValid = false
    try {
      const hashes = z
        .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
        .max(100)
        .refine(h => new Set(h).size === h.length)
        .parse(JSON.parse(String(v.PRIVATE_USER_HASHES)))
      hashesValid = hashes.length > 0
    } catch {
      /* a malformed list is never an allowlist */
    }
    if (!hashesValid) issues.push('private_allowlist_required')
  }
  // The free profile has no other bound on reads, AI calls or LINE than the beta intake caps.
  if (freePilot && !beta) issues.push('workers_dev_requires_beta')
  if (v.KEY_ROTATION_ENABLED !== 'false') issues.push('key_rotation_must_be_disabled')
  if (v.JEV_MODEL !== 'jev-1.13.0' || v.JEV_EVALUATION_ID !== '' || v.JEV_EVALUATED_LANGUAGES !== '')
    issues.push('unevaluated_release_invalid')
  if (typeof v.ACTIVE_KEY_ID !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(v.ACTIVE_KEY_ID))
    issues.push('active_key_id_invalid')
  if (
    c.d1_databases.length !== 1 ||
    c.d1_databases[0].binding !== 'DB' ||
    c.d1_databases[0].migrations_dir !== 'migrations/managed'
  )
    issues.push('database_binding_invalid')
  if (c.d1_databases.some(d => d.remote === true)) issues.push('remote_development_forbidden')
  if (
    c.durable_objects.bindings.length !== 1 ||
    c.durable_objects.bindings[0].name !== 'MAILBOX' ||
    c.durable_objects.bindings[0].class_name !== 'MailboxCoordinator' ||
    c.durable_objects.bindings[0].script_name ||
    !c.migrations.some(m => m.new_sqlite_classes?.includes('MailboxCoordinator'))
  )
    issues.push('mailbox_binding_invalid')
  const producer = c.queues.producers[0],
    consumer = c.queues.consumers.find(q => q.queue === producer?.queue)
  const dlq = c.queues.consumers.find(q => q.queue === consumer?.dead_letter_queue)
  // The runtime identifies exhausted deliveries by this suffix.
  if (
    c.queues.producers.length !== 1 ||
    producer?.binding !== 'JOBS' ||
    c.queues.consumers.length !== 2 ||
    !consumer ||
    !dlq ||
    !dlq.queue.endsWith('-dlq') ||
    producer.queue.endsWith('-dlq') ||
    dlq.dead_letter_queue ||
    c.queues.consumers.some(q => q.max_retries < 0 || q.max_retries > 3)
  )
    issues.push('queue_topology_invalid')
  const requiredRates = { AUTH_INGRESS: 20, PUSH_INGRESS: 6000, INGRESS_GLOBAL: 12000 }
  if (
    c.ratelimits.length !== 3 ||
    new Set(c.ratelimits.map(r => r.namespace_id)).size !== 3 ||
    Object.entries(requiredRates).some(
      ([name, limit]) =>
        !c.ratelimits.some(
          r =>
            r.name === name &&
            /^\d+$/.test(r.namespace_id) &&
            r.simple.period === 60 &&
            r.simple.limit > 0 &&
            r.simple.limit <= limit,
        ),
    )
  )
    issues.push('rate_bindings_invalid')
  const expectedCrons = dailyAudit ? ['0 0 * * *', '17 * * * *'] : ['17 * * * *']
  if (JSON.stringify([...c.triggers.crons].sort()) !== JSON.stringify(expectedCrons)) issues.push('cron_invalid')
  if (mode === 'local') return report()
  if (
    c.d1_databases.some(d => !d.database_name.endsWith('-staging')) ||
    !producer?.queue.endsWith('-staging') ||
    !dlq?.queue.endsWith('-staging-dlq')
  )
    issues.push('staging_resources_not_isolated')
  if (!/^[a-f0-9]{32}$/.test(c.account_id ?? '') || /^0+$/.test(c.account_id ?? '')) issues.push('account_id_invalid')
  if (
    !c.d1_databases[0] ||
    !z.uuid().safeParse(c.d1_databases[0].database_id).success ||
    c.d1_databases[0].database_id.startsWith('00000000-')
  )
    issues.push('database_id_invalid')
  let origin: URL | undefined
  try {
    origin = new URL(String(v.APP_ORIGIN))
    if (
      origin.protocol !== 'https:' ||
      origin.origin !== v.APP_ORIGIN ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(origin.hostname) ||
      /(?:^|\.)(localhost|invalid|test|example|example\.com|example\.net|example\.org)$/.test(origin.hostname)
    )
      throw new Error()
  } catch {
    origin = undefined
    issues.push('origin_invalid')
  }
  if (freePilot) {
    const labels = origin?.hostname.split('.') ?? []
    if (
      !origin ||
      origin.port ||
      labels.length !== 4 ||
      labels[0] !== c.name ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(labels[1]) ||
      labels.slice(2).join('.') !== 'workers.dev'
    )
      issues.push('workers_dev_origin_mismatch')
  } else if (
    !origin ||
    c.routes?.length !== 1 ||
    c.routes[0].custom_domain !== true ||
    c.routes[0].pattern !== origin.hostname
  )
    issues.push('route_origin_mismatch')
  if (!origin || v.PUBSUB_AUDIENCE !== `${origin.origin}/webhooks/gmail`) issues.push('push_audience_mismatch')
  if (
    typeof v.GOOGLE_CLIENT_ID !== 'string' ||
    !/^\d+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(v.GOOGLE_CLIENT_ID)
  )
    issues.push('google_client_id_invalid')
  const topic = String(v.PUBSUB_TOPIC).match(
    /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/topics\/[a-zA-Z][a-zA-Z0-9._~-]{2,254}$/,
  )
  const subscription = String(v.PUBSUB_SUBSCRIPTION).match(
    /^projects\/([^/]+)\/subscriptions\/[a-zA-Z][a-zA-Z0-9._~-]{2,254}$/,
  )
  const signer = String(v.PUBSUB_SERVICE_ACCOUNT).match(
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]@([a-z0-9-]+)\.iam\.gserviceaccount\.com$/,
  )
  if (!topic || !subscription || !signer) issues.push('pubsub_identifiers_invalid')
  else if (topic[1] !== subscription[1] || topic[1] !== signer[1]) issues.push('pubsub_project_mismatch')
  return report()
}
