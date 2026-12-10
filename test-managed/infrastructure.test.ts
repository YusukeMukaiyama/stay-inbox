import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { infrastructurePlan } from '../scripts/managed/infrastructure'
import { inspectOpsConfig } from '../scripts/managed/ops-config'
const app = await readFile('wrangler.managed.staging.example.jsonc', 'utf8'),
  ops = await readFile('wrangler.managed.ops.jsonc', 'utf8')
const input = {
  privateUserHashes: ['A'.repeat(43)],
  cloudflareAccount: '1'.repeat(32),
  googleProject: 'synthetic-project',
  googleProjectNumber: '123456789012',
  origin: 'https://staging.synthetic-host.io',
  googleClientId: '123456789012-synthetic.apps.googleusercontent.com',
  databaseId: '11111111-1111-4111-8111-111111111111',
}
it('plans a free workers.dev read-only staging without weakening the private operations Worker', () => {
  const plan = infrastructurePlan(
    {
      ...input,
      profile: 'free-workers-dev',
      origin: 'https://airbnb-auto-reply-managed-staging.synthetic-account.workers.dev',
    },
    app,
    ops,
  )
  expect(plan.configurationIssues).toEqual([])
  expect(plan.appConfig.placement).toEqual({ region: 'aws:ap-northeast-1' })
  expect(plan.commands.find(c => c.argv.includes('topics') && c.argv.includes('create'))?.argv).toContain(
    '--message-storage-policy-allowed-regions=asia-northeast1',
  )
  expect(plan.appConfig).toMatchObject({
    workers_dev: true,
    preview_urls: false,
    vars: { GMAIL_ACCESS_MODE: 'readonly', SEND_ENABLED: 'false', AUTO_SEND_ENABLED: 'false' },
  })
  expect(plan.appConfig.routes).toBeUndefined()
  expect(plan.appConfig.limits).toBeUndefined()
  // The free profile is bounded only by owner-started beta intake windows.
  expect(plan.appConfig.vars).toMatchObject({ BETA_ENABLED: 'true', SEMANTIC_FAQ_ENABLED: 'true' })
  expect(plan.opsConfig.workers_dev).toBe(false)
  expect(plan.opsConfig.limits).toBeUndefined()
  const queues = plan.commands.filter(c => c.argv[2] === 'queues' && c.argv[3] === 'create')
  expect(queues).toHaveLength(2)
  for (const queue of queues) expect(queue.argv).toContain('--message-retention-period-secs=86400')
  expect(plan.commands.every(c => c.requiresApproval)).toBe(true)
})
it('generates internally consistent isolated configs with every send, generation, monitoring, and rotation gate closed', () => {
  const plan = infrastructurePlan(input, app, ops)
  expect(plan.configurationIssues).toEqual([])
  expect(plan.executionSupported).toBe(false)
  expect(plan.deploymentAuthorized).toBe(false)
  expect(plan.appConfig.vars).toMatchObject({
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    KEY_ROTATION_ENABLED: 'false',
  })
  expect(plan.opsConfig.vars).toEqual({ MONITOR_ENABLED: 'false', ROTATION_ENABLED: 'false' })
  expect(plan.opsConfig.services[0]).toMatchObject({ service: plan.appConfig.name, entrypoint: 'Operations' })
})
it('scopes publisher and token-creator grants to the exact topic and signer, without project-wide IAM changes', () => {
  const plan = infrastructurePlan(input, app, ops)
  const grants = plan.commands.filter(c => c.argv.includes('add-iam-policy-binding'))
  expect(grants).toHaveLength(2)
  expect(grants[0].argv).toContain('--member=serviceAccount:gmail-api-push@system.gserviceaccount.com')
  expect(grants[1].argv).toContain('managed-gmail-push@synthetic-project.iam.gserviceaccount.com')
  expect(grants[1].argv).toContain('--member=serviceAccount:service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com')
  expect(grants.some(c => c.argv.includes('projects'))).toBe(false)
})
it('makes push audience, endpoint, expected signer/subscription and retention match the Worker config', () => {
  const plan = infrastructurePlan(input, app, ops),
    push = plan.commands.find(c => c.argv.includes('--ack-deadline=30'))!
  expect(push.argv).toContain('--push-auth-token-audience=' + plan.appConfig.vars.PUBSUB_AUDIENCE)
  expect(push.argv).toContain('--push-endpoint=' + plan.appConfig.vars.PUBSUB_AUDIENCE)
  expect(push.argv).toContain('--push-auth-service-account=' + plan.appConfig.vars.PUBSUB_SERVICE_ACCOUNT)
  expect(push.argv).toContain('--message-retention-duration=7d')
  expect(plan.commands.every(c => c.requiresApproval)).toBe(true)
})
it('leaves placeholder configs blocked and rejects secret fields, shell fragments, and ambiguous origins', async () => {
  const example = JSON.parse(await readFile('infra.managed.example.json', 'utf8'))
  expect(infrastructurePlan(example, app, ops).configurationIssues).toEqual(
    expect.arrayContaining(['origin_invalid', 'database_id_invalid', 'google_client_id_invalid']),
  )
  for (const bad of [
    { ...input, TYPESAFE_API_KEY: 'secret' },
    { ...input, googleProject: 'project;send' },
    { ...input, origin: 'https://host.io/path' },
    { ...input, origin: 'https://user:password@host.io' },
  ])
    expect(() => infrastructurePlan(bad, app, ops)).toThrow()
})
it('rejects public routes, live monitor/rotation gates, a wrong service target, or secrets in the initial operations config', () => {
  for (const change of [
    { routes: [{ pattern: 'public.example.com', custom_domain: true }] },
    { vars: { MONITOR_ENABLED: 'true', ROTATION_ENABLED: 'false' } },
    { vars: { MONITOR_ENABLED: 'false', ROTATION_ENABLED: 'true' } },
    { vars: { MONITOR_ENABLED: 'false', ROTATION_ENABLED: 'false', OPS_ALERT_URL: 'https://secret.example.com' } },
    { services: [{ binding: 'CONTROL', service: 'other-tenant-worker', entrypoint: 'Operations' }] },
  ])
    expect(inspectOpsConfig(JSON.stringify({ ...JSON.parse(ops), ...change })).issues).toEqual(['ops_config_invalid'])
})
