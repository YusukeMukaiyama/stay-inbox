import { z } from 'zod'
import { parse } from 'jsonc-parser'
import { inspectOpsConfig } from './ops-config'
import { inspectReleaseConfig } from './release-config'

export const InfrastructureInput = z
  .object({
    profile: z.enum(['custom-domain', 'free-workers-dev']).default('custom-domain'),
    cloudflareAccount: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .refine(s => !/^0+$/.test(s)),
    googleProject: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    googleProjectNumber: z.string().regex(/^[1-9][0-9]{5,19}$/),
    origin: z
      .string()
      .url()
      .refine(s => {
        const u = new URL(s)
        return u.protocol === 'https:' && u.origin === s && /^[a-z0-9.-]+$/.test(u.hostname)
      }),
    googleClientId: z.string().default(''),
    databaseId: z
      .union([z.uuid(), z.literal('00000000-0000-0000-0000-000000000001')])
      .default('00000000-0000-0000-0000-000000000001'),
    rateNamespaceBase: z.number().int().min(10000).max(900000000).default(21000),
    privateUserHashes: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
      .max(100)
      .default([])
      .refine(v => new Set(v).size === v.length),
  })
  .strict()
interface Command {
  purpose: string
  argv: string[]
  requiresApproval: true
  env?: Record<string, string>
}
export function infrastructurePlan(input: unknown, appTemplate: string, opsTemplate: string) {
  const v = InfrastructureInput.parse(input),
    project = v.googleProject,
    origin = v.origin
  const app = parse(appTemplate),
    ops = parse(opsTemplate)
  const serviceAccount = `managed-gmail-push@${project}.iam.gserviceaccount.com`
  const topic = 'managed-gmail-staging',
    subscription = 'managed-gmail-push-staging'
  app.account_id = v.cloudflareAccount
  app.placement = { region: 'aws:ap-northeast-1' }
  app.routes = [{ pattern: new URL(origin).hostname, custom_domain: true }]
  if (v.profile === 'free-workers-dev') {
    app.workers_dev = true
    app.preview_urls = false
    delete app.routes
    delete app.limits
    delete ops.limits
    app.queues.consumers.forEach((q: { max_batch_size: number }) => {
      q.max_batch_size = 1
    })
  }
  app.d1_databases[0].database_id = v.databaseId
  app.ratelimits.forEach((r: { namespace_id: string }, i: number) => {
    r.namespace_id = String(v.rateNamespaceBase + i + 1)
  })
  Object.assign(app.vars, {
    APP_ORIGIN: origin,
    GOOGLE_CLIENT_ID: v.googleClientId,
    PUBSUB_TOPIC: `projects/${project}/topics/${topic}`,
    PUBSUB_AUDIENCE: `${origin}/webhooks/gmail`,
    PUBSUB_SERVICE_ACCOUNT: serviceAccount,
    PUBSUB_SUBSCRIPTION: `projects/${project}/subscriptions/${subscription}`,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(v.privateUserHashes),
    DELIVERY_MODE: 'draft_only',
    LINE_NOTIFICATIONS_ENABLED: 'false',
    GMAIL_ACCESS_MODE: 'readonly',
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    KEY_ROTATION_ENABLED: 'false',
  })
  // The free profile is bounded only by owner-started beta intake windows.
  if (v.profile === 'free-workers-dev') Object.assign(app.vars, { BETA_ENABLED: 'true', SEMANTIC_FAQ_ENABLED: 'true' })
  ops.account_id = v.cloudflareAccount
  ops.vars = { MONITOR_ENABLED: 'false', ROTATION_ENABLED: 'false' }
  const config = 'wrangler.managed.staging.jsonc'
  const commands: Command[] = []
  const add = (purpose: string, argv: string[], env?: Record<string, string>) =>
    commands.push({ purpose, argv, requiresApproval: true, ...(env ? { env } : {}) })
  add('Enable APIs in the selected operator project', [
    'gcloud',
    'services',
    'enable',
    'gmail.googleapis.com',
    'pubsub.googleapis.com',
    'iam.googleapis.com',
    '--project',
    project,
  ])
  add('Create the Pub/Sub service identity', [
    'gcloud',
    'beta',
    'services',
    'identity',
    'create',
    '--service=pubsub.googleapis.com',
    '--project',
    project,
  ])
  add('Create a dedicated push signer', [
    'gcloud',
    'iam',
    'service-accounts',
    'create',
    'managed-gmail-push',
    '--project',
    project,
  ])
  add('Create the dedicated Gmail topic with Tokyo message storage', [
    'gcloud',
    'pubsub',
    'topics',
    'create',
    topic,
    '--project',
    project,
    '--message-storage-policy-allowed-regions=asia-northeast1',
  ])
  add('Allow Gmail to publish only to this topic', [
    'gcloud',
    'pubsub',
    'topics',
    'add-iam-policy-binding',
    topic,
    '--project',
    project,
    '--member=serviceAccount:gmail-api-push@system.gserviceaccount.com',
    '--role=roles/pubsub.publisher',
  ])
  add('Allow the Pub/Sub service agent to mint a token only for this signer', [
    'gcloud',
    'iam',
    'service-accounts',
    'add-iam-policy-binding',
    serviceAccount,
    '--project',
    project,
    `--member=serviceAccount:service-${v.googleProjectNumber}@gcp-sa-pubsub.iam.gserviceaccount.com`,
    '--role=roles/iam.serviceAccountTokenCreator',
  ])
  add('Create authenticated push after the endpoint is deployed', [
    'gcloud',
    'pubsub',
    'subscriptions',
    'create',
    subscription,
    '--project',
    project,
    `--topic=${topic}`,
    `--push-endpoint=${origin}/webhooks/gmail`,
    `--push-auth-service-account=${serviceAccount}`,
    `--push-auth-token-audience=${origin}/webhooks/gmail`,
    '--ack-deadline=30',
    '--message-retention-duration=7d',
    '--min-retry-delay=10s',
    '--max-retry-delay=600s',
    '--expiration-period=never',
  ])
  const cfEnv = { CLOUDFLARE_ACCOUNT_ID: v.cloudflareAccount }
  add(
    'Create a separate staging D1, then regenerate this plan with its returned ID',
    [
      'npx',
      'wrangler',
      'd1',
      'create',
      'managed-mail-staging',
      '--config',
      config,
      '--location=apac',
      '--update-config=false',
    ],
    cfEnv,
  )
  for (const queue of ['managed-gmail-staging', 'managed-gmail-staging-dlq'])
    add(
      'Create an isolated queue',
      [
        'npx',
        'wrangler',
        'queues',
        'create',
        queue,
        '--config',
        config,
        ...(v.profile === 'free-workers-dev' ? ['--message-retention-period-secs=86400'] : []),
      ],
      cfEnv,
    )
  const preflight = inspectReleaseConfig(
    JSON.stringify(app),
    v.profile === 'free-workers-dev' ? 'staging-workers-dev' : 'staging',
  )
  const pubsubAlert = {
    displayName: 'Managed staging Pub/Sub delivery stalled',
    enabled: true,
    combiner: 'OR',
    notificationChannels: [],
    conditions: [
      {
        displayName: 'Oldest unacknowledged Gmail notification exceeds five minutes',
        conditionThreshold: {
          filter: `resource.type="pubsub_subscription" AND resource.labels.subscription_id="${subscription}" AND metric.type="pubsub.googleapis.com/subscription/oldest_unacked_message_age"`,
          comparison: 'COMPARISON_GT',
          thresholdValue: 300,
          duration: '300s',
          aggregations: [{ alignmentPeriod: '60s', perSeriesAligner: 'ALIGN_MAX' }],
          trigger: { count: 1 },
        },
      },
    ],
  }
  return {
    version: 1,
    executionSupported: false,
    deploymentAuthorized: false,
    externalVerified: false,
    configurationIssues: [...preflight.issues, ...inspectOpsConfig(JSON.stringify(ops), app.name).issues],
    appConfig: app,
    opsConfig: ops,
    commands,
    pubsubAlert,
    operatorSteps: [
      'Verify account/project ownership, project number, budget, and unused rate namespace IDs. Inspect existing resources before any create; never overwrite an unrelated resource.',
      'Create and verify the Google OAuth web client, Testing users, branding, exact callback, privacy and read-only consent scopes (openid email gmail.readonly). No client secret or API key belongs in this plan.',
      'Grant only the executing operator iam.serviceAccounts.actAs on the push signer; do not grant it to Gmail or tenants.',
      `Copy generated configs to the repository root, replace returned D1 ID, run preflight with --${v.profile === 'free-workers-dev' ? 'staging-workers-dev' : 'staging'} and dry-run. Apply D1 migrations and deploy the app only after explicit approval.`,
      'Create the authenticated push subscription only after HTTPS endpoint readiness. Inject secrets through approved secret management, never command arguments.',
      'Set notificationChannels in the Google alert and configure Cloudflare queue age/DLQ, Worker/Cron failures, an independent dead-man check, and billing alerts. Test real delivery before enabling monitoring.',
      'Deploy the operations Worker with a separately approved destination secret. Enable MONITOR_ENABLED only after notification authorization; keep both rotation gates and all send gates false.',
    ],
  }
}
