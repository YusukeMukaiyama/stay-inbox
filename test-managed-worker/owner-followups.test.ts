import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maintenance } from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { liveScopeKey } from '../src/managed/live-review'
import { rotateEncryptionBatch } from '../src/managed/key-rotation'
import { cfg, ids, seed, seedInbox, betaEnv, lineProviders, intakeScope, lineUser } from './fixtures'
import { hash, open, seal } from '../src/managed/crypto'
import type { ManagedEnv } from '../src/managed/types'

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
beforeEach(async () => {
  await seed('draft_only')
})
const sync = (config: ManagedEnv) =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, config).sync(ids.connection),
  )
const followups = () =>
  env.DB.prepare(
    'SELECT kind,sequence,state,attempts,payload_cipher IS NULL AS erased FROM line_followups ORDER BY created_at,sequence',
  )
    .all()
    .then(r => r.results)
const item = () =>
  env.DB.prepare('SELECT id FROM inbox')
    .first<{ id: string }>()
    .then(r => r!.id)
// Only used to represent reminders created by an earlier deployed version.
async function queuedLegacyReminder(live: ManagedEnv, attempts = 0) {
  const scope = await intakeScope(live),
    id = crypto.randomUUID()
  const route = { tenantId: ids.tenant, connectionId: ids.connection, userId: lineUser }
  await env.DB.prepare(
    `INSERT INTO line_followups(id,tenant_id,connection_id,inbox_id,kind,sequence,dedupe,scope_hash,route_hash,payload_cipher,state,attempts,created_at,expires_at,next_attempt_at) VALUES(?,?,?,?,'reminder',1,?,?,?,?,'pending',?,?,?,0)`,
  )
    .bind(
      id,
      ids.tenant,
      ids.connection,
      await item(),
      'legacy:' + id,
      await liveScopeKey(scope),
      await hash(JSON.stringify(route)),
      await seal(live, `line-followup:${ids.tenant}:${ids.connection}:${id}`, {
        to: route.userId,
        messages: [{ type: 'text', text: 'Synthetic old unanswered reminder' }],
      }),
      attempts,
      Date.now(),
      Date.now() + 3600000,
    )
    .run()
  return id
}
it('erases expired pending reminders in maintenance and re-encrypts them during key rotation', async () => {
  const live = await betaEnv({ maxMessages: 8, maxNotifications: 10 })
  await seedInbox()
  await queuedLegacyReminder(live, 1)
  const row = (await env.DB.prepare('SELECT * FROM line_followups').first<{
    id: string
    tenant_id: string
    connection_id: string
    payload_cipher: string
  }>())!
  const rotated = {
    ...cfg,
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    KEY_ROTATION_ENABLED: 'true',
    ACTIVE_KEY_ID: 'v2',
    TOKEN_KEYRING: JSON.stringify({
      v1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      v2: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
    }),
  }
  for (let i = 0; i < 40 && !(await rotateEncryptionBatch(rotated, 25)).sweepComplete; i++);
  const cipher = (await env.DB.prepare('SELECT payload_cipher FROM line_followups').first<{
    payload_cipher: string
  }>())!.payload_cipher
  expect(JSON.parse(cipher).kid).toBe('v2')
  expect(
    await open(
      { ...rotated, TOKEN_KEYRING: JSON.stringify({ v2: JSON.parse(rotated.TOKEN_KEYRING).v2 }) },
      `line-followup:${row.tenant_id}:${row.connection_id}:${row.id}`,
      cipher,
    ),
  ).toMatchObject({ messages: [{ type: 'text' }] })
  await env.DB.prepare('UPDATE line_followups SET expires_at=1').run()
  vi.unstubAllGlobals()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null)),
  )
  await maintenance({ ...cfg, JOBS: { send: async () => undefined } as unknown as Queue })
  expect(await followups()).toEqual([{ kind: 'reminder', sequence: 1, state: 'expired', attempts: 1, erased: 1 }])
})
it('keeps the intake mailbox that needs reconnecting in the hourly queue, and no other one', async () => {
  const live = await betaEnv(),
    sent: unknown[] = [],
    jobs = {
      send: async (body: unknown) => {
        sent.push(body)
      },
    } as unknown as Queue
  await env.DB.prepare("UPDATE connections SET status='reconnect_required',token_cipher=NULL WHERE id=?")
    .bind(ids.connection)
    .run()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null)),
  )
  await maintenance({ ...live, JOBS: jobs })
  expect(sent).toEqual([{ connectionId: ids.connection, kind: 'catchup' }])
  sent.length = 0
  await maintenance({ ...cfg, JOBS: jobs })
  expect(sent).toEqual([])
})
it.each(['gmail_reconnect', 'sync_stalled', 'quota_limit', 'reminder'])(
  'retains a historical %s retry without attempting a push or reserving quota',
  async kind => {
    const live = await betaEnv()
    await seedInbox()
    const id = await queuedLegacyReminder(live, 1)
    await env.DB.prepare(
      "UPDATE line_followups SET kind=?,inbox_id=CASE WHEN ?='reminder' THEN inbox_id ELSE NULL END,dedupe=CASE WHEN ?='quota_limit' THEN 'quota_limit' ELSE dedupe END WHERE id=?",
    )
      .bind(kind, kind, kind, id)
      .run()
    const p = lineProviders()
    expect(await sync(live)).toEqual({ ok: true })
    expect(p.line).toEqual([])
    expect(await followups()).toEqual([{ kind, sequence: 1, state: 'pending', attempts: 1, erased: 0 }])
    expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='line'").first()).toBeNull()
  },
)
