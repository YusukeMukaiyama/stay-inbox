import { env } from 'cloudflare:workers'
import { reset, runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { cfg, ids, seed, seedInbox, req } from './fixtures'
import { hash, open, seal } from '../src/managed/crypto'
import { rotateEncryptionBatch, keyInventory } from '../src/managed/key-rotation'
import { reserveSend } from '../src/managed/send-ledger'

const next = () => ({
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
})
beforeEach(async () => {
  await seed()
  await seedInbox()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})

it('re-encrypts every protected field without changing identities, revisions, or permanent send claims', async () => {
  await env.DB.prepare(
    'INSERT INTO oauth_states(state_hash,browser_hash,kind,tenant_id,user_id,session_hash,nonce,verifier_cipher,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
  )
    .bind(
      'state',
      'browser',
      'login',
      null,
      null,
      null,
      'nonce',
      await seal(cfg, 'oauth:state', 'verifier'),
      Date.now() + 60000,
    )
    .run()
  // A member invitation's address is protected like every other stored address.
  const invited = await hash('friend@example.test')
  await env.DB.prepare(
    'INSERT INTO member_invitations(tenant_id,email_hash,email_cipher,role,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
  )
    .bind(
      ids.tenant,
      invited,
      await seal(cfg, `member-invitation:${ids.tenant}:${invited}`, 'friend@example.test'),
      'reviewer',
      ids.user,
      Date.now() + 60000,
      Date.now(),
    )
    .run()
  const box = env.MAILBOX.getByName(ids.connection)
  await runInDurableObject(box, (_o, s) => reserveSend(s.storage, 'message', 'thread', 'attempt'))
  let complete = false,
    steps = 0
  while (!complete && steps++ < 40) complete = (await rotateEncryptionBatch(next(), 1)).sweepComplete
  expect(complete).toBe(true)
  const inventory = await keyInventory(next())
  expect(inventory.oldKeyFields).toBe(0)
  expect(inventory.fields).toBe(8)
  const withoutOld = { ...next(), TOKEN_KEYRING: JSON.stringify({ v2: JSON.parse(next().TOKEN_KEYRING).v2 }) }
  const invitation = await env.DB.prepare('SELECT email_cipher FROM member_invitations').first<{
    email_cipher: string
  }>()
  expect(await open(withoutOld, `member-invitation:${ids.tenant}:${invited}`, invitation!.email_cipher)).toBe(
    'friend@example.test',
  )
  const user = await env.DB.prepare('SELECT email_cipher FROM users WHERE id=?')
    .bind(ids.user)
    .first<{ email_cipher: string }>()
  expect(await open(withoutOld, `user:${ids.user}`, user!.email_cipher)).toBe('owner@example.test')
  const state = await env.DB.prepare('SELECT verifier_cipher FROM oauth_states').first<{ verifier_cipher: string }>()
  expect(await open(withoutOld, 'oauth:state', state!.verifier_cipher)).toBe('verifier')
  const facts = await env.DB.prepare('SELECT * FROM property_versions').first<{
    facts_cipher: string
    revision: number
  }>()
  expect(facts!.revision).toBe(1)
  expect(await open(withoutOld, `facts:${ids.tenant}:${ids.property}:1`, facts!.facts_cipher)).toEqual({
    wifi_ssid: 'Guest',
    wifi_password: 'private-password',
  })
  expect((await req('/api/inbox')).status).toBe(503) // v1-only process cannot read v2: retire old deployment first.
  await evictDurableObject(box)
  expect(await runInDurableObject(box, (_o, s) => reserveSend(s.storage, 'message', 'thread', 'again'))).toBe(false)
  expect(vi.mocked(fetch)).not.toHaveBeenCalled()
})
it.each(['SEND_ENABLED', 'AUTO_SEND_ENABLED', 'EXCEPTION_DRAFTS_ENABLED'] as const)(
  'refuses rotation while %s is enabled',
  async gate => {
    await expect(rotateEncryptionBatch({ ...next(), [gate]: 'true' })).rejects.toThrow('rotation_requires_send_stop')
    expect((await keyInventory(next())).oldKeyFields).toBe(6)
  },
)
it('is disabled by default and rejects an unavailable target key before writing', async () => {
  await expect(rotateEncryptionBatch({ ...next(), KEY_ROTATION_ENABLED: 'false' })).rejects.toThrow('rotation_disabled')
  await expect(rotateEncryptionBatch({ ...next(), ACTIVE_KEY_ID: 'absent' })).rejects.toThrow('key_unavailable')
  expect((await keyInventory(next())).oldKeyFields).toBe(6)
})
it('fails the entire batch without advancing its cursor if any ciphertext is corrupted', async () => {
  await env.DB.prepare("UPDATE users SET email_cipher='broken' WHERE id=?").bind(ids.viewer).run()
  const before = await env.DB.prepare('SELECT email_cipher FROM users WHERE id=?').bind(ids.user).first()
  await expect(rotateEncryptionBatch(next())).rejects.toThrow()
  expect(await env.DB.prepare('SELECT email_cipher FROM users WHERE id=?').bind(ids.user).first()).toEqual(before)
  expect(await env.DB.prepare("SELECT cursor FROM scheduler_state WHERE id='key_rotation'").first()).toBeNull()
})
it('restarts safely after a partial sweep and concurrent batches never overwrite newer ciphertext', async () => {
  await Promise.all([rotateEncryptionBatch(next(), 1), rotateEncryptionBatch(next(), 1)])
  for (let i = 0; i < 20; i++) await rotateEncryptionBatch(next(), 1)
  expect((await keyInventory(next())).oldKeyFields).toBe(0)
  expect(vi.mocked(fetch)).not.toHaveBeenCalled()
})
it('refuses an inventory with missing key IDs instead of reporting zero old keys', async () => {
  await env.DB.prepare("UPDATE users SET email_cipher='{}'").run()
  await expect(keyInventory(next())).rejects.toThrow('invalid_cipher')
})
it('preserves a token refreshed after scanning but before its compare-and-swap write', async () => {
  await env.DB.prepare("INSERT INTO scheduler_state VALUES('key_rotation',?)")
    .bind(JSON.stringify({ key: 'v2', table: 2, after: 0 }))
    .run()
  const fresh = await seal(next(), `token:${ids.tenant}:${ids.connection}`, {
    refresh_token: 'refreshed-during-maintenance',
  })
  const racing = new Proxy(env.DB, {
    get: (database, key) =>
      key === 'withSession'
        ? () => {
            const session = database.withSession('first-primary')
            return new Proxy(session, {
              get: (target, k) =>
                k === 'batch'
                  ? async (statements: D1PreparedStatement[]) => {
                      await env.DB.prepare('UPDATE connections SET token_cipher=? WHERE id=?')
                        .bind(fresh, ids.connection)
                        .run()
                      return target.batch(statements)
                    }
                  : typeof Reflect.get(target, k, target) === 'function'
                    ? Reflect.get(target, k, target).bind(target)
                    : Reflect.get(target, k, target),
            })
          }
        : typeof Reflect.get(database, key, database) === 'function'
          ? Reflect.get(database, key, database).bind(database)
          : Reflect.get(database, key, database),
  })
  await rotateEncryptionBatch({ ...next(), DB: racing })
  expect(await env.DB.prepare('SELECT token_cipher FROM connections WHERE id=?').bind(ids.connection).first()).toEqual({
    token_cipher: fresh,
  })
})
