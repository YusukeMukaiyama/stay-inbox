import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { hash } from '../src/managed/crypto'
import { cfg, ids, seed, seedInbox, mockProviders } from './fixtures'
import type { ManagedEnv } from '../src/managed/types'
import { MailboxCoordinator } from '../src/managed/mailbox'

beforeEach(async () => {
  await seed('manual')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
const request = (path = '/api/me', method = 'GET', body?: unknown) =>
  new Request(cfg.APP_ORIGIN + path, {
    method,
    headers: {
      cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
      origin: cfg.APP_ORIGIN,
      'x-csrf-token': 'csrf-owner',
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
async function privateEnv(allowed = ['owner@example.test', 'host@example.test']): Promise<ManagedEnv> {
  return {
    ...cfg,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(await Promise.all(allowed.map(hash))),
    DELIVERY_MODE: 'draft_only',
  }
}

it('denies an existing session immediately after its identity is removed from the private allowlist', async () => {
  const local = await privateEnv()
  expect((await worker.fetch(request(), local)).status).toBe(200)
  const changed = await privateEnv(['host@example.test'])
  const response = await worker.fetch(request(), changed)
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: 'private_access_denied' })
  expect(fetch).not.toHaveBeenCalled()
})
it('fails closed with a missing, malformed or unknown private access configuration', async () => {
  for (const change of [
    { ACCESS_MODE: undefined, PRIVATE_USER_HASHES: undefined },
    { PRIVATE_USER_HASHES: '[]' },
    { PRIVATE_USER_HASHES: '["not-a-hash"]' },
    { PRIVATE_USER_HASHES: '{broken' },
    { ACCESS_MODE: 'unknown' },
  ]) {
    const response = await worker.fetch(request(), { ...(await privateEnv()), ...change })
    expect(response.status).toBe(503)
  }
  expect(fetch).not.toHaveBeenCalled()
})
it('rechecks the allowlist at the coordinator boundary even if a session remains valid', async () => {
  const auth = await seedInbox().then(() => ({
    tenantId: ids.tenant,
    userId: ids.user,
    role: 'owner' as const,
    sessionHash: '',
    csrf: 'csrf-owner',
  }))
  const session = await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id=?')
    .bind(ids.user)
    .first<{ token_hash: string }>()
  auth.sessionHash = session!.token_hash
  const local = await privateEnv(['host@example.test'])
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), async (_obj, state) => {
    const privateBox = new MailboxCoordinator(state, local)
    return privateBox.saveDraft(auth, ids.item, 'must not save')
  })
  expect(result).toEqual({ ok: false, status: 403, code: 'private_access_denied' })
  expect(fetch).not.toHaveBeenCalled()
})
it('keeps manual, automatic, OAuth and mailbox transport writes stopped even with all legacy send flags open', async () => {
  const local = await privateEnv()
  await seedInbox('auto_ready')
  const response = await worker.fetch(
    request('/api/inbox/' + ids.item + '/approve', 'POST', { confirm: true, body: 'must not send' }),
    local,
  )
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: 'send_release_closed' })
  const me = (await (await worker.fetch(request(), local)).json()) as { sendEnabled: boolean; autoReleased: boolean }
  expect(me).toMatchObject({ sendEnabled: false, autoReleased: false })
  expect(fetch).not.toHaveBeenCalled()
  const session = await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id=?')
    .bind(ids.user)
    .first<{ token_hash: string }>()
  const direct = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).approve(
      { tenantId: ids.tenant, userId: ids.user, role: 'owner', sessionHash: session!.token_hash, csrf: 'csrf-owner' },
      ids.item,
    ),
  )
  expect(direct).toEqual({ ok: false, status: 409, code: 'send_release_closed' })
  expect(fetch).not.toHaveBeenCalled()
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
      state.storage.list({ prefix: 'send:' }),
    ),
  ).toEqual(new Map())
})
it('does not fetch a connected mailbox removed from the private allowlist', async () => {
  const local = await privateEnv(['owner@example.test']),
    send = vi.fn()
  const providers = mockProviders({ historyMessage: true })
  await worker.queue(
    {
      queue: 'private-jobs',
      messages: [{ id: 'job', body: { connectionId: ids.connection }, ack: vi.fn(), retry: send }],
    } as unknown as MessageBatch<unknown>,
    local,
  )
  expect(providers.requests).toEqual([])
  expect(send).toHaveBeenCalled()
})
