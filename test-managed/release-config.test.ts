import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { inspectReleaseConfig, notificationEmailBindings } from '../scripts/managed/release-config'

const local = readFileSync('wrangler.managed.jsonc', 'utf8')
// Owner-started intake windows with per-mailbox caps; the only bounded intake mode.
const betaVars = { BETA_ENABLED: 'true', SEMANTIC_FAQ_ENABLED: 'true' }
// Fictional public identifiers, deliberately independent of real operator credentials.
function staging() {
  const parsed = parse(local)
  parsed.name += '-staging'
  parsed.d1_databases[0].database_name = 'managed-mail-staging'
  parsed.queues.producers[0].queue = 'managed-gmail-staging'
  parsed.queues.consumers[0].queue = 'managed-gmail-staging'
  parsed.queues.consumers[0].dead_letter_queue = 'managed-gmail-staging-dlq'
  parsed.queues.consumers[1].queue = 'managed-gmail-staging-dlq'
  parsed.account_id = '1234567890abcdef1234567890abcdef'
  parsed.routes = [{ pattern: 'stay.pilot-host.net', custom_domain: true }]
  parsed.d1_databases[0].database_id = '12345678-1234-4234-8234-123456789abc'
  parsed.vars = {
    ...parsed.vars,
    PRIVATE_USER_HASHES: JSON.stringify(['A'.repeat(43)]),
    APP_ORIGIN: 'https://stay.pilot-host.net',
    GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
    PUBSUB_TOPIC: 'projects/managed-pilot/topics/gmail',
    PUBSUB_SUBSCRIPTION: 'projects/managed-pilot/subscriptions/gmail',
    PUBSUB_AUDIENCE: 'https://stay.pilot-host.net/webhooks/gmail',
    PUBSUB_SERVICE_ACCOUNT: 'gmail-push@managed-pilot.iam.gserviceaccount.com',
  }
  return parsed
}
describe('offline draft-only staging admission', () => {
  it('refuses releases that omit or disable OAuth query-string redaction', () => {
    for (const mode of ['staging', 'local'] as const) {
      const c = staging()
      for (const value of [undefined, false]) {
        c.observability.redact_query_string = value
        expect(inspectReleaseConfig(JSON.stringify(c), mode).issues).toContain('query_string_redaction_required')
      }
      c.observability.redact_query_string = true
      expect(inspectReleaseConfig(JSON.stringify(c), mode).issues).not.toContain('query_string_redaction_required')
    }
  })

  it('requires Tokyo placement for releases and rejects implicit or overseas placement', () => {
    const c = staging()
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
    for (const placement of [undefined, {}, { mode: 'smart' }, { region: 'aws:us-east-1' }]) {
      c.placement = placement
      expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('placement_must_target_tokyo')
    }
  })
  it('admits explicitly invited beta mailboxes while rejecting beta without semantic matching and channel secrets in config', () => {
    const c = staging()
    Object.assign(c.vars, betaVars, { LINE_NOTIFICATIONS_ENABLED: 'true' })
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
    c.vars.SEMANTIC_FAQ_ENABLED = 'false'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('beta_configuration_invalid')
    c.vars.SEMANTIC_FAQ_ENABLED = 'true'
    c.vars.LINE_CHANNEL_SECRET = 'CANARY_SECRET'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('secrets_in_config')
  })
  it('requires a beta intake for LINE notifications and refuses plaintext LINE tokens', () => {
    const c = staging()
    c.vars.LINE_NOTIFICATIONS_ENABLED = 'true'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('line_requires_beta')
    Object.assign(c.vars, betaVars)
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
    c.vars.LINE_CHANNEL_ACCESS_TOKEN = 'PRIVATE-CANARY'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('secrets_in_config')
  })
  it('refuses an empty or malformed private list', () => {
    const c = staging()
    Object.assign(c.vars, betaVars)
    for (const value of ['[]', '{broken', '["invalid"]', 'null']) {
      c.vars.PRIVATE_USER_HASHES = value
      expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('private_allowlist_required')
    }
  })
  it('admits a free workers.dev staging only through its explicit profile', () => {
    const c = staging()
    Object.assign(c.vars, betaVars)
    c.workers_dev = true
    c.preview_urls = false
    delete c.routes
    c.vars.APP_ORIGIN = 'https://airbnb-auto-reply-managed-staging.synthetic-account.workers.dev'
    c.vars.PUBSUB_AUDIENCE = c.vars.APP_ORIGIN + '/webhooks/gmail'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toEqual([])
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('workers_dev_forbidden')
    c.vars.APP_ORIGIN = 'https://another-worker.synthetic-account.workers.dev'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toContain(
      'workers_dev_origin_mismatch',
    )
  })
  it.each([
    // Send permission also invalidates the beta intake, the free profile's only bound.
    ['send permission', ['gmail_must_be_readonly', 'beta_configuration_invalid', 'workers_dev_requires_beta']],
    ['preview URL', ['workers_dev_pilot_route_invalid']],
    ['paid CPU override', ['free_cpu_override_forbidden']],
    ['custom route', ['workers_dev_pilot_route_invalid']],
  ])('rejects only the intended free-profile violation: %s', (violation, issues) => {
    const c = staging()
    c.workers_dev = true
    c.preview_urls = false
    delete c.routes
    Object.assign(c.vars, betaVars)
    c.vars.APP_ORIGIN = 'https://airbnb-auto-reply-managed-staging.synthetic-account.workers.dev'
    c.vars.PUBSUB_AUDIENCE = c.vars.APP_ORIGIN + '/webhooks/gmail'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toEqual([])
    if (violation === 'send permission') c.vars.GMAIL_ACCESS_MODE = 'send'
    if (violation === 'preview URL') c.preview_urls = true
    if (violation === 'paid CPU override') c.limits = { cpu_ms: 1000 }
    if (violation === 'custom route') c.routes = [{ pattern: 'stay.pilot-host.net', custom_domain: true }]
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toEqual(issues)
  })
  it('rejects a free profile without the beta intake caps', () => {
    const c = staging()
    c.workers_dev = true
    c.preview_urls = false
    delete c.routes
    c.vars.APP_ORIGIN = 'https://airbnb-auto-reply-managed-staging.synthetic-account.workers.dev'
    c.vars.PUBSUB_AUDIENCE = c.vars.APP_ORIGIN + '/webhooks/gmail'
    Object.assign(c.vars, betaVars)
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toEqual([])
    c.vars.BETA_ENABLED = 'false'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging-workers-dev').issues).toEqual(['workers_dev_requires_beta'])
  })
  it('accepts the local baseline but refuses to treat its placeholders as deployable', () => {
    expect(inspectReleaseConfig(local, 'local').issues).toEqual([])
    expect(inspectReleaseConfig(local, 'staging').issues).toEqual(
      expect.arrayContaining([
        'account_id_invalid',
        'origin_invalid',
        'database_id_invalid',
        'google_client_id_invalid',
      ]),
    )
  })
  it('validates a complete draft-only configuration without certifying external readiness', () => {
    expect(inspectReleaseConfig(JSON.stringify(staging()), 'staging')).toMatchObject({
      issues: [],
      externalVerified: false,
      deploymentAuthorized: false,
    })
  })
  it.each(['SEND_ENABLED', 'AUTO_SEND_ENABLED', 'EXCEPTION_DRAFTS_ENABLED'])('rejects an open %s gate', key => {
    const c = staging()
    c.vars[key] = 'true'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('send_gates_must_be_closed')
  })
  it.each([
    'http://stay.pilot-host.net',
    'https://stay.pilot-host.net/path',
    'https://user:password@stay.pilot-host.net',
    'https://localhost',
    'https://managed.example.invalid',
    'https://127.0.0.1',
  ])('rejects an unsafe origin %s', origin => {
    const c = staging()
    c.vars.APP_ORIGIN = origin
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('origin_invalid')
  })
  it('requires topic, subscription, and push signer in the same central Google project', () => {
    const c = staging()
    c.vars.PUBSUB_SERVICE_ACCOUNT = 'gmail-push@foreign-project.iam.gserviceaccount.com'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('pubsub_project_mismatch')
    c.vars.PUBSUB_SERVICE_ACCOUNT = 'gmail-push@managed-pilot.iam.gserviceaccount.com'
    c.vars.PUBSUB_SUBSCRIPTION = 'projects/foreign-project/subscriptions/gmail'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('pubsub_project_mismatch')
  })
  it('requires the exact push audience and custom-domain route', () => {
    const c = staging()
    c.vars.PUBSUB_AUDIENCE += '?token=private'
    c.routes[0].pattern = 'unrelated.net'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual(
      expect.arrayContaining(['push_audience_mismatch', 'route_origin_mismatch']),
    )
  })
  it('rejects remote local-development access, AI bindings, and published workers.dev endpoints', () => {
    const c = staging()
    c.d1_databases[0].remote = true
    c.ai = { binding: 'AI' }
    c.workers_dev = true
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual(
      expect.arrayContaining(['remote_development_forbidden', 'ai_binding_forbidden', 'workers_dev_forbidden']),
    )
  })
  it('requires a real DLQ consumer and isolated admission namespaces', () => {
    const c = staging()
    c.queues.consumers.pop()
    c.ratelimits[1].namespace_id = c.ratelimits[0].namespace_id
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual(
      expect.arrayContaining(['queue_topology_invalid', 'rate_bindings_invalid']),
    )
  })
  it('rejects unexpected bindings and names shared with the non-staging configuration', () => {
    const c = staging()
    c.r2_buckets = [{ binding: 'UNEXPECTED', bucket_name: 'production', remote: true }]
    c.d1_databases[0].database_name = 'managed-mail'
    c.queues.producers[0].queue = 'managed-gmail'
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual(
      expect.arrayContaining(['unexpected_config_fields', 'staging_resources_not_isolated']),
    )
  })
  it('never returns embedded secret values or parser excerpts', () => {
    const c = staging()
    c.vars.GOOGLE_CLIENT_SECRET = 'PRIVATE-CANARY'
    c.vars.TYPESAFE_API_KEY = 'PRIVATE-CANARY'
    const result = inspectReleaseConfig(JSON.stringify(c), 'staging')
    expect(result.issues).toContain('secrets_in_config')
    expect(JSON.stringify(result)).not.toContain('PRIVATE-CANARY')
    expect(inspectReleaseConfig('{"secret":"PRIVATE-CANARY", broken', 'staging').issues).toEqual([
      'config_parse_failed',
    ])
  })
})

it('only admits the fixed email binding with an explicit recipient allowlist', () => {
  const c = parse(local)
  c.send_email = [{ name: 'NOTIFICATION_EMAIL', allowed_destination_addresses: ['operator@example.test'] }]
  c.vars.NOTIFICATION_EMAIL_FROM = 'notify@verified.example.test'
  c.vars.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['operator@example.test'])
  expect(inspectReleaseConfig(JSON.stringify(c), 'local').issues).toEqual([])
  c.vars.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['guest@reply.airbnb.com'])
  expect(inspectReleaseConfig(JSON.stringify(c), 'local').issues).toContain('notification_email_allowlist_mismatch')
  delete c.send_email[0].allowed_destination_addresses
  expect(inspectReleaseConfig(JSON.stringify(c), 'local').issues).toContain('notification_email_binding_invalid')
})
it('verifies the exact deployed email allowlist without exposing address values in reports', () => {
  const binding = {
    type: 'send_email',
    name: 'NOTIFICATION_EMAIL',
    allowed_destination_addresses: ['a@example.test', 'b@example.test'],
  }
  const configured = notificationEmailBindings([binding])
  expect(
    notificationEmailBindings([{ ...binding, allowed_destination_addresses: ['b@example.test', 'a@example.test'] }]),
  ).toBe(configured)
  expect(
    notificationEmailBindings([{ ...binding, allowed_destination_addresses: ['guest@reply.airbnb.com'] }]),
  ).not.toBe(configured)
  expect(notificationEmailBindings([{ ...binding, destination_address: 'guest@reply.airbnb.com' }])).toBeNull()
  expect(notificationEmailBindings([{ ...binding, allowed_destination_addresses: undefined }])).toBeNull()
})

it('admits the AI binding only for the private, questions-only reference alpha', () => {
  const c = staging()
  Object.assign(c.vars, betaVars, {
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    REFERENCE_REPLIES_ENABLED: 'true',
    REFERENCE_REPLIES_LINE_ENABLED: 'true',
  })
  c.ai = { binding: 'AI' }
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
  for (const ai of [undefined, { binding: 'OTHER' }, { binding: 'AI', remote: true }]) {
    c.ai = ai
    expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('reference_ai_binding_required')
  }
  c.ai = { binding: 'AI' }
  c.vars.LINE_QUESTIONS_ONLY_ENABLED = 'false'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('reference_requires_questions_only_beta')
  c.vars.REFERENCE_REPLIES_ENABLED = 'false'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('reference_line_requires_generation')
  expect(inspectReleaseConfig(JSON.stringify(c), 'local').issues).toContain('ai_binding_forbidden')
})

it('requires an administrator report email to be in the configured verified destination allowlist', () => {
  const c = staging()
  c.vars.LINE_AUDIT_EMAIL = 'owner@example.test'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('line_audit_email_not_verified')
  c.send_email = [{ name: 'NOTIFICATION_EMAIL', allowed_destination_addresses: ['owner@example.test'] }]
  c.vars.NOTIFICATION_EMAIL_FROM = 'notify@example.test'
  c.vars.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['owner@example.test'])
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
  c.vars.LINE_AUDIT_EMAIL = 'unapproved@example.test'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('line_audit_email_not_verified')
})
it('admits only the daily 09:00 JST audit cron with an authenticated report email and bounded start', () => {
  const c = staging()
  Object.assign(c.vars, betaVars, {
    DAILY_AUDIT_ENABLED: 'true',
    DAILY_AUDIT_START_AT: '2026-10-29T15:25:25.000Z',
    LINE_AUDIT_EMAIL: 'owner@host.net',
  })
  c.ai = { binding: 'AI' }
  c.send_email = [{ name: 'NOTIFICATION_EMAIL', allowed_destination_addresses: ['owner@host.net'] }]
  c.vars.NOTIFICATION_EMAIL_FROM = 'notify@verified.host.net'
  c.vars.NOTIFICATION_EMAIL_RECIPIENTS = JSON.stringify(['owner@host.net'])
  c.triggers.crons = ['17 * * * *', '0 0 * * *']
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toEqual([])
  c.triggers.crons.push('* * * * *')
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('cron_invalid')
  c.triggers.crons.pop()
  c.vars.DAILY_AUDIT_START_AT = 'bad-date'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('daily_audit_configuration_invalid')
})
it('admits automatic intake continuation only as an explicit boolean on the beta', () => {
  const c = staging()
  Object.assign(c.vars, betaVars, { BETA_AUTO_EXTEND_ENABLED: 'true' })
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).not.toContain('beta_auto_extend_gate_invalid')
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).not.toContain('beta_auto_extend_requires_beta')
  c.vars.BETA_AUTO_EXTEND_ENABLED = 'yes'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('beta_auto_extend_gate_invalid')
  c.vars.BETA_AUTO_EXTEND_ENABLED = 'true'
  c.vars.BETA_ENABLED = 'false'
  expect(inspectReleaseConfig(JSON.stringify(c), 'staging').issues).toContain('beta_auto_extend_requires_beta')
})
